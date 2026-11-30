/**
 * A small stand-in for the OpenCode 2.x service that speaks the same HTTP/SSE
 * wire format as @opencode/client 2.3.x. Its "agents" really call Gauntlet's
 * MCP endpoint over HTTP, so tests exercise the full path:
 * engine -> OpencodeBackend -> @opencode/client -> HTTP -> fake agent -> MCP -> engine.
 */

type Json = Record<string, any>;

export interface FakeSession {
  id: string;
  parentID?: string;
  title?: string;
  agent?: string | null;
  model?: Json | null;
  permissions?: Json[] | null;
  metadata?: Json | null;
  directory: string;
  prompts: string[];
  time: { created: number; updated: number; busy?: number; idle?: number };
}

export interface FakeOptions {
  /** Decide what the agent does with a prompt. Default: submit / verdict pass. */
  behave?: (s: FakeSession, text: string, api: AgentApi) => Promise<void>;
  password?: string;
}

export interface AgentApi {
  say(text: string): void;
  tool(name: string, args: Json): Promise<string>;
  askPermission(action: string, resources: string[]): Promise<string>;
  subagent(title: string): void;
  usage(cost: number): void;
}

const model = (providerID: string, id: string, name: string, input: number, output: number, extra: Json = {}) => ({
  id,
  modelID: id,
  providerID,
  name,
  capabilities: { tools: true, input: ["text"], output: ["text"] },
  variants: [],
  time: { released: 1_790_000_000_000 },
  cost: [{ input, output, cache: { read: input / 10, write: input } }],
  status: "active",
  enabled: true,
  limit: { context: 128_000, output: 8_000 },
  ...extra,
});

export const FAKE_MODELS = [
  model("deepseek", "deepseek-v4.1-flash-1017", "DeepSeek V4.1 Flash (1017)", 0.07, 0.28),
  model("anthropic", "claude-sonnet-5-5", "Claude Sonnet 5.5", 3, 15, {
    variants: [{ id: "high" }, { id: "low" }],
    cost: [
      { tier: { type: "context", size: 200_000 }, input: 6, output: 22.5, cache: { read: 0.6, write: 7.5 } },
      { input: 3, output: 15, cache: { read: 0.3, write: 3.75 } },
    ],
  }),
  model("deepseek", "deepseek-old", "DeepSeek Old", 0.5, 1, { status: "deprecated" }),
];

export function fakeOpencode(opts: FakeOptions = {}) {
  const sessions = new Map<string, FakeSession>();
  const mcp = new Map<string, string>(); // directory -> url
  const clients = new Set<ReadableStreamDefaultController<Uint8Array>>();
  const permissionReplies = new Map<string, (d: string) => void>();
  const requests: string[] = [];
  let n = 0;
  let seq = 0;
  const enc = new TextEncoder();

  const emit = (type: string, data: Json) => {
    const ev = { id: `evt_${++seq}`, created: Date.now(), type, data };
    const frame = enc.encode(`data: ${JSON.stringify(ev)}\n\n`);
    for (const c of clients) {
      try {
        c.enqueue(frame);
      } catch {
        clients.delete(c);
      }
    }
  };

  const mcpCall = async (s: FakeSession, method: string, params: Json) => {
    const url = mcp.get(s.directory);
    if (!url) throw new Error(`no MCP server registered for ${s.directory}`);
    const res = await fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
      body: JSON.stringify({ jsonrpc: "2.0", id: ++seq, method, params }),
    });
    const body = (await res.json()) as Json;
    if (body.error) throw new Error(body.error.message);
    return body.result;
  };

  const run = async (s: FakeSession, text: string) => {
    s.time.busy = Date.now();
    emit("session.execution.started", { sessionID: s.id });
    emit("session.status", { sessionID: s.id, status: { type: "busy" } });
    const api: AgentApi = {
      say(t) {
        for (const w of t.split(/(?<= )/)) emit("session.text.delta", { sessionID: s.id, assistantMessageID: "m", ordinal: 0, delta: w });
        emit("session.text.ended", { sessionID: s.id, assistantMessageID: "m", ordinal: 0, text: t });
      },
      async tool(name, args) {
        const id = `call_${++seq}`;
        emit("session.tool.input.started", { sessionID: s.id, assistantMessageID: "m", id, name: `gauntlet_${name}` });
        emit("session.tool.called", { sessionID: s.id, assistantMessageID: "m", id, input: args, executed: true });
        await mcpCall(s, "initialize", { protocolVersion: "2026-07-28", capabilities: {}, clientInfo: { name: "fake", version: "0" } });
        const list = await mcpCall(s, "tools/list", {});
        if (!list.tools.some((t: Json) => t.name === name)) throw new Error(`tool ${name} not offered`);
        const result = await mcpCall(s, "tools/call", { name, arguments: args });
        const out = result.content[0].text as string;
        emit("session.tool.success", { sessionID: s.id, assistantMessageID: "m", id, content: [{ type: "text", text: out }], executed: true });
        return out;
      },
      askPermission(action, resources) {
        const id = `perm_${++seq}`;
        return new Promise<string>((resolve) => {
          permissionReplies.set(id, resolve);
          emit("permission.asked", { id, sessionID: s.id, action, resources });
        });
      },
      subagent(title) {
        const id = `ses_${++n}`;
        sessions.set(id, { id, parentID: s.id, title, directory: s.directory, prompts: [], time: { created: Date.now(), updated: Date.now() } });
        emit("session.created", { sessionID: id, parentID: s.id, title, projectID: "p", location: { directory: s.directory }, slug: id, version: "2.3.2" });
        emit("session.tool.input.started", { sessionID: id, assistantMessageID: "m2", id: "sub1", name: "grep" });
        emit("session.tool.success", { sessionID: id, assistantMessageID: "m2", id: "sub1", content: [{ type: "text", text: "2 matches" }], executed: true });
        emit("session.idle", { sessionID: id });
      },
      usage(cost) {
        emit("session.usage.updated", { sessionID: s.id, cost, tokens: { input: 1000, output: 200, reasoning: 0, cache: { read: 0, write: 0 } } });
      },
    };
    const behave =
      opts.behave ??
      (async (_s, t, a) => {
        a.say("Looking at it.");
        if (t.includes("gauntlet_verdict")) await a.tool("verdict", { verdict: "pass", summary: "Looks right." });
        else await a.tool("submit", { summary: "Implemented." });
      });
    try {
      await behave(s, text, api);
      s.time.idle = Date.now();
      emit("session.execution.succeeded", { sessionID: s.id });
    } catch (err) {
      s.time.idle = Date.now();
      emit("session.execution.failed", { sessionID: s.id, error: { type: "fake", message: (err as Error).message } });
    }
    emit("session.status", { sessionID: s.id, status: { type: "idle" } });
    emit("session.idle", { sessionID: s.id });
  };

  const info = (s: FakeSession) => ({
    id: s.id,
    parentID: s.parentID,
    projectID: "p",
    agent: s.agent ?? undefined,
    cost: 0,
    tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
    time: s.time,
    title: s.title,
    location: { directory: s.directory },
  });

  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    idleTimeout: 0,
    async fetch(req) {
      const url = new URL(req.url);
      const path = url.pathname;
      requests.push(`${req.method} ${path}`);
      if (opts.password) {
        const want = `Basic ${btoa(`opencode:${opts.password}`)}`;
        if (req.headers.get("authorization") !== want) return Response.json({ error: "unauthorized" }, { status: 401 });
      }
      if (path === "/api/info") return Response.json({ id: "fake", version: "2.3.2" });
      if (path === "/api/model") return Response.json({ location: { directory: "/" }, data: FAKE_MODELS });
      if (path === "/api/model/default") return Response.json({ location: { directory: "/" }, data: FAKE_MODELS[1] });
      if (path === "/api/provider")
        return Response.json({
          location: { directory: "/" },
          data: [
            { id: "deepseek", name: "DeepSeek", activation: "enabled", package: "x" },
            { id: "anthropic", name: "Anthropic", activation: "enabled", package: "x" },
          ],
        });
      if (path === "/api/event") {
        let ctl!: ReadableStreamDefaultController<Uint8Array>;
        const stream = new ReadableStream<Uint8Array>({
          start(c) {
            ctl = c;
            clients.add(c);
            c.enqueue(enc.encode(`data: ${JSON.stringify({ id: "e0", created: Date.now(), type: "server.connected", data: {} })}\n\n`));
          },
          cancel() {
            clients.delete(ctl);
          },
        });
        return new Response(stream, { headers: { "content-type": "text/event-stream" } });
      }
      if (path === "/api/session" && req.method === "POST") {
        const b = (await req.json()) as Json;
        const id = `ses_${++n}`;
        const s: FakeSession = {
          id,
          title: b.title,
          agent: b.agent,
          model: b.model,
          permissions: b.permissions,
          metadata: b.metadata,
          directory: b.location?.directory ?? "/",
          prompts: [],
          time: { created: Date.now(), updated: Date.now() },
        };
        sessions.set(id, s);
        emit("session.created", { sessionID: id, title: b.title, projectID: "p", location: { directory: s.directory }, slug: id, version: "2.3.2" });
        return Response.json({ data: info(s) });
      }
      let m = /^\/api\/session\/([^/]+)(\/.*)?$/.exec(path);
      if (m) {
        const s = sessions.get(decodeURIComponent(m[1]!));
        if (!s) return Response.json({ error: "not found" }, { status: 404 });
        const rest = m[2] ?? "";
        if (rest === "" && req.method === "GET") return Response.json({ data: info(s) });
        if (rest === "/prompt") {
          const b = (await req.json()) as Json;
          s.prompts.push(b.text);
          setTimeout(() => void run(s, b.text), 5);
          return Response.json({ data: { id: `msg_${++seq}`, sessionID: s.id, type: "user", time: { created: Date.now() } } });
        }
        if (rest === "/interrupt") {
          emit("session.execution.interrupted", { sessionID: s.id, reason: "user" });
          return Response.json({ interrupted: true });
        }
        const pm = /^\/permission\/([^/]+)\/reply$/.exec(rest);
        if (pm) {
          const b = (await req.json()) as Json;
          const id = decodeURIComponent(pm[1]!);
          permissionReplies.get(id)?.(b.decision);
          permissionReplies.delete(id);
          emit("permission.replied", { id, sessionID: s.id, decision: b.decision });
          return new Response(null, { status: 204 });
        }
      }
      m = /^\/api\/experimental\/mcp\/([^/]+)(\/connect)?$/.exec(path);
      if (m) {
        const dir = url.searchParams.get("location[directory]") ?? "";
        if (m[2]) return new Response(null, { status: 204 });
        if (req.method === "PUT") {
          const b = (await req.json()) as Json;
          mcp.set(dir, b.config.url);
        } else if (req.method === "DELETE") mcp.delete(dir);
        return new Response(null, { status: 204 });
      }
      return Response.json({ error: `fake opencode: no route ${req.method} ${path}` }, { status: 404 });
    },
  });

  return {
    url: `http://127.0.0.1:${server.port}`,
    sessions,
    mcp,
    requests,
    emit,
    stop: () => server.stop(true),
  };
}
