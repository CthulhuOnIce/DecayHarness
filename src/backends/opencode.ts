/**
 * OpenCode 2.x backend: drives sessions on the shared OpenCode service
 * through @opencode/client and follows its event stream.
 *
 * - One OpenCode session per agent stage (or per visit for `context: fresh`).
 * - Per-session permission rules enforce read-only reviewers.
 * - DecayHarness's MCP endpoint is registered for each run's article folder so
 *   agents get decay_submit / decay_verdict / decay_check / decay_log.
 * - Sub-agent sessions (parentID) are attributed to their parent's stage.
 */
import { OpenCode, type OpenCodeClient, type OpenCodeEvent } from "@opencode/client";
import { Service } from "@opencode/client/service";
import type { ModelOption, SessionState } from "../core/types";
import { type McpControl, type ToolState, ToolAttachments } from "./tools";
import type { AgentBackend, BackendHooks, SessionSpec, ToolCheck, TurnResult } from "./types";

export interface OpencodeOptions {
  /** Base URL of the OpenCode service. Discovered from the local registration file when omitted. */
  url?: string;
  username?: string;
  password?: string;
  /** Start the local service (`opencode serve --service`) if none is running. */
  ensure?: boolean;
  /** Seconds between status polls while a turn runs (backstop for missed events). */
  pollSeconds?: number;
}

interface Waiter {
  sessionId: string;
  since: number;
  lastText: string;
  resolve: (r: TurnResult) => void;
}

const MCP_SERVER = "decay";
const MAX_TOOL_OUTPUT = 4000;
/** decay_ask waits on a person and lookups on slow archives: never time the connection out on them. */
const TOOL_EXECUTION_MS = 3_600_000;

export class OpencodeBackend implements AgentBackend {
  readonly name = "opencode";
  private client!: OpenCodeClient;
  private hooks!: BackendHooks;
  private abort = new AbortController();
  private waiters = new Map<string, Waiter>();
  private tools = new Map<string, { name: string; input?: unknown }>();
  /** Usage updates seen per session (one per model request). */
  private requests = new Map<string, number>();
  private owners = new Map<string, { runId: string; stage: string }>();
  private tooling = new ToolAttachments(this.mcpControl());
  baseUrl = "";

  constructor(private opts: OpencodeOptions = {}) {}

  private mcpControl(): McpControl {
    return {
      add: async (directory, url) => {
        await this.client.mcp.add({
          server: MCP_SERVER,
          location: { directory },
          config: { type: "remote", url, oauth: false, timeout: { execution: TOOL_EXECUTION_MS } },
        });
        // Adding may already connect it; a failed connect shows in its status.
        await this.client.mcp.connect({ server: MCP_SERVER, location: { directory } } as never).catch(() => {});
      },
      remove: async (directory) => {
        await this.client.mcp.remove({ server: MCP_SERVER, location: { directory } });
      },
      status: async (directory) => {
        const list = await this.client.mcp.list({ location: { directory } });
        const s = list.data.find((x) => x.name === MCP_SERVER);
        const st = s?.status as { status: ToolState; error?: string } | undefined;
        return { resolved: String(list.location?.directory ?? directory), state: st?.status ?? "missing", error: st?.error };
      },
    };
  }

  async connect(hooks: BackendHooks): Promise<void> {
    this.hooks = hooks;
    let url = this.opts.url;
    let auth = this.opts.password ? { username: this.opts.username ?? "opencode", password: this.opts.password } : undefined;
    if (!url) {
      const found = (await Service.discover()) ?? (this.opts.ensure ? await Service.ensure() : undefined);
      if (!found) throw new Error("no running OpenCode service found (start OpenCode, pass --opencode-url, or use --ensure-opencode)");
      url = found.url;
      auth = found.auth ? { username: found.auth.username, password: found.auth.password } : auth;
    }
    this.baseUrl = url;
    const headers: Record<string, string> = {};
    if (auth) headers.Authorization = `Basic ${btoa(`${auth.username}:${auth.password}`)}`;
    this.client = OpenCode.make({ baseUrl: url, headers });
    await this.client.server.info(); // fail fast on a bad URL or password
    void this.followEvents();
  }

  async close(): Promise<void> {
    this.abort.abort();
    for (const dir of this.tooling.folders()) await this.detachTools(dir).catch(() => {});
  }

  async createSession(spec: SessionSpec): Promise<string> {
    const info = await this.client.session.create({
      title: spec.title,
      location: { directory: spec.directory },
      agent: spec.agent ?? null,
      model: withVariant(parseModel(spec.model), spec.variant),
      permissions: spec.permissions.length ? spec.permissions : null,
      metadata: { decayharness: { runId: spec.runId, stage: spec.stage } },
    });
    this.owners.set(info.id, { runId: spec.runId, stage: spec.stage });
    return info.id;
  }

  async turn(sessionId: string, text: string, signal: AbortSignal): Promise<TurnResult> {
    const done = new Promise<TurnResult>((resolve) => {
      this.waiters.set(sessionId, { sessionId, since: Date.now(), lastText: "", resolve });
    });
    const finish = (r: TurnResult) => {
      const w = this.waiters.get(sessionId);
      if (w) {
        this.waiters.delete(sessionId);
        w.resolve({ ...r, lastText: r.lastText || w.lastText });
      }
    };
    try {
      await this.client.session.prompt({ sessionID: sessionId, text });
    } catch (err) {
      finish({ ok: false, error: `prompt failed: ${(err as Error).message}`, lastText: "" });
      return done;
    }
    const onAbort = () => {
      void this.interrupt(sessionId).catch(() => {});
      finish({ ok: false, error: "interrupted", lastText: "" });
    };
    signal.addEventListener("abort", onAbort, { once: true });
    const poll = setInterval(() => void this.pollStatus(sessionId, finish), (this.opts.pollSeconds ?? 20) * 1000);
    try {
      return await done;
    } finally {
      clearInterval(poll);
      signal.removeEventListener("abort", onAbort);
    }
  }

  /** Backstop for a dropped event stream: check whether the session finished. */
  private async pollStatus(sessionId: string, finish: (r: TurnResult) => void) {
    const w = this.waiters.get(sessionId);
    if (!w) return;
    try {
      const info = await this.client.session.get({ sessionID: sessionId });
      const idleAt = info.time.idle ?? 0;
      const busyAt = info.time.busy ?? 0;
      if (idleAt > w.since && idleAt >= busyAt) {
        finish(info.outcome === "failed" ? { ok: false, error: "execution failed", lastText: "" } : { ok: true, lastText: "" });
      }
    } catch {}
  }

  async listModels(): Promise<{ models: ModelOption[]; opencodeDefault: string | null }> {
    const [list, providers, def] = await Promise.all([
      this.client.model.list({ types: ["chat"] }),
      this.client.provider.list().catch(() => ({ data: [] as { id: string; name: string }[] })),
      this.client.model.default().catch(() => ({ data: null })),
    ]);
    const names = new Map(providers.data.map((p) => [String(p.id), p.name]));
    const models = list.data.map((m): ModelOption => {
      // Prefer the base (untiered) price; tiers kick in above a context size.
      const cost = m.cost.find((c) => !c.tier) ?? m.cost[0];
      return {
        ref: `${m.providerID}/${m.id}`,
        providerID: String(m.providerID),
        providerName: names.get(String(m.providerID)) ?? String(m.providerID),
        id: m.id,
        name: m.name || m.id,
        family: m.family,
        costIn: cost?.input,
        costOut: cost?.output,
        costCacheRead: cost?.cache?.read,
        context: m.limit?.context,
        output: m.limit?.output,
        variants: (m.variants ?? []).map((v) => v.id),
        enabled: m.enabled !== false && m.status !== "deprecated",
        status: m.status,
        released: m.time?.released,
        tools: m.capabilities?.tools !== false,
      };
    });
    const d = def.data;
    return { models, opencodeDefault: d ? `${d.providerID}/${d.id}` : null };
  }

  async interrupt(sessionId: string): Promise<void> {
    await this.client.session.interrupt({ sessionID: sessionId });
  }

  attachTools(directory: string, mcpUrl: string) {
    return this.tooling.attach(directory, mcpUrl);
  }

  detachTools(directory: string) {
    return this.tooling.detach(directory);
  }

  ensureTools(directory: string, mcpUrl: string): Promise<ToolCheck> {
    return this.tooling.ensure(directory, mcpUrl);
  }

  async replyPermission(sessionId: string, requestId: string, reply: "allow" | "deny"): Promise<void> {
    await this.client.permission.reply({ sessionID: sessionId, requestID: requestId, decision: reply === "allow" ? "once" : "reject" });
  }

  // -------------------------------------------------------------------------
  // events
  // -------------------------------------------------------------------------

  private async followEvents() {
    let backoff = 500;
    while (!this.abort.signal.aborted) {
      try {
        for await (const ev of this.client.event.subscribe({ signal: this.abort.signal })) {
          backoff = 500;
          this.onEvent(ev);
        }
      } catch (err) {
        if (this.abort.signal.aborted) return;
        console.warn(`opencode event stream dropped (${(err as Error).message}); reconnecting`);
      }
      await Bun.sleep(backoff);
      backoff = Math.min(backoff * 2, 15_000);
      // Events were missed while disconnected; let pollers catch finished turns.
      for (const w of this.waiters.values()) void this.pollStatus(w.sessionId, (r) => {
        this.waiters.delete(w.sessionId);
        w.resolve({ ...r, lastText: r.lastText || w.lastText });
      });
    }
  }

  private owner(sessionId: string) {
    return this.owners.get(sessionId) ?? this.hooks.owner?.(sessionId);
  }

  private onEvent(ev: OpenCodeEvent) {
    const data = (ev as { data?: Record<string, any> }).data ?? {};
    // The tools' folder was shut down (its runtime-added servers with it), or their connection changed.
    if (ev.type === "location.shutdown" || (ev.type === "mcp.status.changed" && data.server === MCP_SERVER)) {
      const at = (ev as { location?: { directory?: string } }).location?.directory;
      const why = ev.type === "location.shutdown" ? "the agent service shut the folder's workspace down" : "the tools' connection changed";
      for (const dir of this.tooling.foldersAt(at)) this.hooks.toolsDropped?.({ directory: dir }, why);
      return;
    }
    const sid: string | undefined = data.sessionID;
    if (!sid) return;

    if (ev.type === "session.created") {
      const parent = data.parentID ? this.owner(data.parentID) : undefined;
      if (parent) {
        this.owners.set(sid, parent);
        this.hooks.session({ sessionId: sid, ...parent, parentId: data.parentID, title: data.title ?? data.agent ?? "sub-agent", state: "busy" });
      }
      return;
    }

    const own = this.owner(sid);
    if (!own) return;
    const base = { runId: own.runId, stage: own.stage, sessionId: sid };
    const waiter = this.waiters.get(sid);

    switch (ev.type) {
      case "session.text.delta":
        this.hooks.delta({ ...base, kind: "text", text: data.delta });
        break;
      case "session.reasoning.delta":
        this.hooks.delta({ ...base, kind: "reasoning", text: data.delta });
        break;
      case "session.text.ended":
        if (waiter && data.text?.trim()) waiter.lastText = data.text;
        if (data.text?.trim()) this.hooks.activity({ ...base, kind: "text", body: data.text });
        break;
      case "session.reasoning.ended":
        if (data.text?.trim()) this.hooks.activity({ ...base, kind: "reasoning", body: clip(data.text, MAX_TOOL_OUTPUT) });
        break;
      case "session.tool.input.started":
        this.tools.set(data.id, { name: data.name });
        break;
      case "session.tool.called": {
        const t = this.tools.get(data.id) ?? { name: "tool" };
        t.input = data.input;
        this.tools.set(data.id, t);
        break;
      }
      case "session.tool.success":
      case "session.tool.failed": {
        const t = this.tools.get(data.id) ?? { name: "tool" };
        this.tools.delete(data.id);
        // A decay_ tool the service no longer has: check and put them back.
        if (ev.type === "session.tool.failed" && /^decay[_.]/.test(t.name) && /not (found|available)|unknown tool|unavailable|no such tool|disconnected|not connected/i.test(String(data.error?.message ?? "")))
          this.hooks.toolsDropped?.({ runId: own.runId }, `a ${t.name} call failed: ${data.error?.message}`);
        const out = (data.content ?? [])
          .map((c: { type: string; text?: string }) => (c.type === "text" ? c.text : `[${c.type}]`))
          .join("\n");
        this.hooks.activity({
          ...base,
          kind: "tool",
          title: t.name,
          body: clip(ev.type === "session.tool.failed" ? `${data.error?.message ?? "failed"}\n${out}` : out, MAX_TOOL_OUTPUT),
          data: { input: (t.input ?? null) as Record<string, unknown> | null, failed: ev.type === "session.tool.failed" },
        });
        break;
      }
      case "session.usage.updated": {
        const tk = data.tokens ?? {};
        // OpenCode reports the session's running totals; each update follows a model request.
        const requests = (this.requests.get(sid) ?? 0) + 1;
        this.requests.set(sid, requests);
        const usage = { requests, input: tk.input ?? 0, output: (tk.output ?? 0) + (tk.reasoning ?? 0), cacheRead: tk.cache?.read ?? 0, cacheWrite: tk.cache?.write ?? 0 };
        this.hooks.session({ ...base, costUsd: Number(data.cost) || 0, tokens: usage.input + usage.output + usage.cacheRead + usage.cacheWrite, usage });
        break;
      }
      case "session.status": {
        const st = data.status?.type as string | undefined;
        const state: SessionState | undefined = st === "busy" ? "busy" : st === "idle" ? "idle" : st === "retry" ? "retry" : undefined;
        if (state) this.hooks.session({ ...base, state });
        if (st === "retry") this.hooks.activity({ ...base, kind: "status", title: "retry", body: data.status.message ?? "retrying" });
        break;
      }
      case "session.compaction.ended":
        this.hooks.activity({ ...base, kind: "status", title: "compaction", body: "Context compacted." });
        break;
      case "session.execution.failed":
        this.hooks.activity({ ...base, kind: "error", title: data.error?.type ?? "error", body: data.error?.message ?? "execution failed" });
        this.settle(sid, { ok: false, error: data.error?.message ?? "execution failed", lastText: "" });
        break;
      case "session.execution.interrupted":
        this.settle(sid, { ok: false, error: `interrupted (${data.reason})`, lastText: "" });
        break;
      case "session.execution.succeeded":
      case "session.idle":
        this.settle(sid, { ok: true, lastText: "" });
        if (!this.waiters.has(sid) && this.owners.get(sid) && ev.type === "session.idle") this.hooks.session({ ...base, state: "idle" });
        break;
      case "permission.asked":
        this.hooks.permission({ ...base, requestId: data.id, action: data.action, resources: data.resources ?? [] });
        break;
    }
  }

  private settle(sessionId: string, r: TurnResult) {
    const w = this.waiters.get(sessionId);
    if (!w) return;
    this.waiters.delete(sessionId);
    w.resolve({ ...r, lastText: r.lastText || w.lastText });
  }
}

export function parseModel(model?: string): { id: string; providerID: string } | null {
  if (!model) return null;
  const i = model.indexOf("/");
  if (i <= 0) throw new Error(`model "${model}" must look like provider/model`);
  return { providerID: model.slice(0, i), id: model.slice(i + 1) };
}

function withVariant<T extends object>(m: T | null, variant?: string): (T & { variant?: string }) | null {
  return m ? (variant ? { ...m, variant } : m) : null;
}

function clip(s: string, n: number) {
  return s.length > n ? s.slice(0, n) + `\n… (${s.length - n} more characters)` : s;
}
