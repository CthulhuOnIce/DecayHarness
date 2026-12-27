/**
 * DecayHarness's own agent harness: no OpenCode, no MCP, no shell. Each agent
 * stage is a conversation with a model provider (the Claude API, or any
 * OpenAI-style API: DeepSeek, OpenAI, OpenRouter, Ollama, LM Studio…), with only
 * DecayHarness's tools, called in-process. A turn ends as soon as the stage's
 * finish tool (or a question to the human) is recorded, without another request.
 * Conversations are saved, so a stage sent back picks up where it left off.
 */
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { ModelOption, ProviderConfig, TokenUsage } from "../../core/types";
import { TOOLS } from "../../server/mcp";
import type { AgentBackend, BackendHooks, SessionSpec, TurnResult } from "../types";
import { AnthropicProvider } from "./anthropic";
import { OpenAIProvider } from "./openai";
import type { Provider, StepUsage, ToolDef, ToolResult } from "./types";

export const NATIVE_SYSTEM =
  "You are an agent in DecayHarness, which researches and writes articles for Decaynet, a regional history wiki and time-machine map. " +
  "Your instructions, the subject and the article arrive in the messages. You work only through the tools you are given: read and change the article with " +
  "decay_read, decay_edit and decay_write; research with decay_lookup, decay_sources, decay_source, decay_fetch and the site tools. " +
  "Cite what you use. Finish your step by calling the finish tool your instructions name, once, and then stop.";

const FINISH: Record<string, string> = { worker: "submit", reviewer: "verdict", planner: "plan", researcher: "answer" };
const ALL_FINISH = new Set(["submit", "verdict", "plan", "answer", "brief"]);
const EDITING = new Set(["edit", "write"]);

interface Saved {
  spec: SessionSpec;
  history: unknown[];
  /** Results of the finishing tool calls of the last turn, sent at the start of the next. */
  pending: ToolResult[];
  usage: TokenUsage;
  costUsd: number;
}

export interface NativeOptions {
  dataDir: string;
  /** The configured providers, with their keys. */
  providers: () => ProviderConfig[];
  fetch?: typeof fetch;
}

export class NativeBackend implements AgentBackend {
  readonly name = "native";
  private hooks!: BackendHooks;
  private sessions = new Map<string, Saved>();
  private inflight = new Map<string, AbortController>();
  private dir: string;
  private n = 0;

  constructor(private opts: NativeOptions) {
    this.dir = join(opts.dataDir, "sessions");
    mkdirSync(this.dir, { recursive: true });
  }

  /** Does this backend run the model ref? */
  handles(model: string | undefined): boolean {
    const id = model?.split("/")[0];
    return !!id && this.opts.providers().some((p) => p.id === id);
  }

  private provider(model: string): { provider: Provider; id: string } {
    const slash = model.indexOf("/");
    const pid = model.slice(0, slash);
    const cfg = this.opts.providers().find((p) => p.id === pid);
    if (!cfg) throw new Error(`No provider "${pid}" in Settings › Models for ${model}.`);
    const provider = cfg.kind === "anthropic" ? new AnthropicProvider(cfg, this.opts.fetch) : new OpenAIProvider(cfg, this.opts.fetch ?? fetch);
    return { provider, id: model.slice(slash + 1) };
  }

  async connect(hooks: BackendHooks) {
    this.hooks = hooks;
  }

  async close() {
    for (const c of this.inflight.values()) c.abort();
  }

  async createSession(spec: SessionSpec): Promise<string> {
    if (!spec.model) throw new Error("No model for this stage: choose one in Settings › Models (a default) or on the pipeline.");
    this.provider(spec.model); // fail now on an unknown provider
    const id = `native_${Date.now().toString(36)}${(++this.n).toString(36)}${Math.random().toString(36).slice(2, 6)}`;
    const s: Saved = { spec, history: [], pending: [], usage: { requests: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, costUsd: 0 };
    this.sessions.set(id, s);
    this.save(id, s);
    return id;
  }

  private path(id: string) {
    return join(this.dir, `${id.replace(/[^\w-]/g, "")}.json`);
  }

  private load(id: string): Saved | undefined {
    const known = this.sessions.get(id);
    if (known) return known;
    const p = this.path(id);
    if (!existsSync(p)) return undefined;
    const s = JSON.parse(readFileSync(p, "utf8")) as Saved;
    this.sessions.set(id, s);
    return s;
  }

  private save(id: string, s: Saved) {
    const p = this.path(id);
    writeFileSync(`${p}.tmp`, JSON.stringify(s));
    renameSync(`${p}.tmp`, p);
  }

  /** Forget a session's saved conversation (its run was deleted). */
  forgetSession(id: string) {
    this.sessions.delete(id);
    rmSync(this.path(id), { force: true });
  }

  /** The tools this stage gets: its own finish tool, research and reading; editing only where it may edit. */
  private toolsFor(spec: SessionSpec): ToolDef[] {
    const role = spec.role;
    const mayEdit = !spec.permissions.some((r) => r.action === "edit" && r.effect === "deny");
    return TOOLS.filter((t) => {
      if (ALL_FINISH.has(t.name)) return role === "briefing" ? t.name === "brief" : FINISH[role ?? ""] === t.name;
      if (EDITING.has(t.name)) return mayEdit;
      if (role === "briefing") return t.name === "read" || t.name === "log";
      return true;
    }).map((t) => ({ name: `decay_${t.name}`, description: t.description, schema: t.inputSchema as Record<string, unknown> }));
  }

  async turn(sessionId: string, text: string, signal: AbortSignal): Promise<TurnResult> {
    const s = this.load(sessionId);
    if (!s) return { ok: false, error: "This agent's conversation wasn't found (it may have been deleted); retry the stage from the start.", lastText: "" };
    const { runId, stage } = s.spec;
    let provider: Provider;
    let model: string;
    try {
      ({ provider, id: model } = this.provider(s.spec.model!));
    } catch (err) {
      return { ok: false, error: (err as Error).message, lastText: "" };
    }
    const ctl = new AbortController();
    this.inflight.set(sessionId, ctl);
    const both = AbortSignal.any([signal, ctl.signal]);
    const tools = this.toolsFor(s.spec);
    const base = { runId, stage, sessionId };
    s.history.push(...provider.userTurn(s.pending, text));
    s.pending = [];
    this.save(sessionId, s);
    let lastText = "";
    try {
      for (;;) {
        if (both.aborted) return { ok: false, error: "interrupted", lastText };
        let streamed = "";
        const step = await provider.step(s.history, {
          model,
          variant: s.spec.variant,
          system: NATIVE_SYSTEM,
          tools,
          signal: both,
          onText: (d) => {
            streamed += d;
            this.hooks.delta({ ...base, kind: "text", text: d });
          },
        });
        s.history.push(...step.append);
        this.account(sessionId, s, provider.cost(model, step.usage), step.usage);
        const said = (step.text || streamed).trim();
        if (said) {
          lastText = said;
          this.hooks.activity({ ...base, kind: "text", body: said });
        }
        if (step.stop === "refused") return this.done(sessionId, s, { ok: false, error: step.message ?? "The model declined.", lastText });
        if (step.stop === "pause") continue;
        if (step.stop === "length") {
          s.history.push(...provider.userTurn([], "Your reply was cut off at the length limit. Continue, in smaller pieces (edit parts of the article rather than writing it whole)."));
          continue;
        }
        if (step.stop === "end" || !step.calls.length) return this.done(sessionId, s, { ok: true, lastText });

        const results: ToolResult[] = [];
        for (const c of step.calls) {
          const short = c.name.replace(/^decay[_.]/, "");
          let content: string;
          let isError = false;
          if (c.invalid) {
            content = `Not run: ${c.invalid}. Call it again with the whole input.`;
            isError = true;
          } else if (!tools.some((t) => t.name === c.name)) {
            content = `There's no tool ${c.name} for this stage.`;
            isError = true;
          } else {
            try {
              content = await this.hooks.tool(runId, short, c.input);
            } catch (err) {
              content = (err as Error).message;
              isError = true;
            }
          }
          results.push({ id: c.id, name: c.name, content, isError });
          this.hooks.activity({ ...base, kind: "tool", title: c.name, body: content.length > 4000 ? `${content.slice(0, 4000)}…` : content, data: { input: c.input, failed: isError } });
        }
        // The stage is finished (or waiting on the human): end the turn now, keeping the results for the next one.
        if (this.hooks.turnOver?.(runId, stage)) {
          s.pending = results;
          return this.done(sessionId, s, { ok: true, lastText });
        }
        s.history.push(...provider.toolResults(results));
        this.save(sessionId, s);
      }
    } catch (err) {
      if (both.aborted) return this.done(sessionId, s, { ok: false, error: "interrupted", lastText });
      return this.done(sessionId, s, { ok: false, error: (err as Error).message, lastText });
    } finally {
      this.inflight.delete(sessionId);
    }
  }

  private account(sessionId: string, s: Saved, cost: number, u: StepUsage) {
    s.usage = {
      requests: s.usage.requests + 1,
      input: s.usage.input + u.input,
      output: s.usage.output + u.output,
      cacheRead: s.usage.cacheRead + u.cacheRead,
      cacheWrite: s.usage.cacheWrite + u.cacheWrite,
    };
    s.costUsd += cost;
    this.save(sessionId, s);
    this.hooks.session({
      sessionId,
      runId: s.spec.runId,
      stage: s.spec.stage,
      costUsd: s.costUsd,
      tokens: s.usage.input + s.usage.output + s.usage.cacheRead + s.usage.cacheWrite,
      usage: s.usage,
    });
  }

  private done(sessionId: string, s: Saved, r: TurnResult): TurnResult {
    this.save(sessionId, s);
    return r;
  }

  async interrupt(sessionId: string) {
    this.inflight.get(sessionId)?.abort();
  }

  async attachTools() {}
  async detachTools() {}
  async ensureTools() {
    return { repaired: false };
  }
  async replyPermission() {}

  async listModels(): Promise<{ models: ModelOption[]; opencodeDefault: string | null }> {
    const models: ModelOption[] = [];
    const errors: string[] = [];
    await Promise.all(
      this.opts.providers().map(async (cfg) => {
        try {
          const p = cfg.kind === "anthropic" ? new AnthropicProvider(cfg, this.opts.fetch) : new OpenAIProvider(cfg, this.opts.fetch ?? fetch);
          models.push(...(await p.listModels()).map((m) => ({ ...m, backend: "native" as const })));
        } catch (err) {
          errors.push(`${cfg.name}: ${(err as Error).message}`);
        }
      }),
    );
    if (!models.length && errors.length) throw new Error(errors.join("; "));
    return { models, opencodeDefault: null };
  }
}
