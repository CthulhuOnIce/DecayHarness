// DecayHarness's own harness against fake model providers: the OpenAI-style chat API and the Claude API.
import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { NativeBackend } from "../src/backends/native";
import { RouterBackend } from "../src/backends/router";
import { SettingsStore } from "../src/engine/settings";
import { setup, tempDir, until } from "./helpers";

const PIPE = `name: Native
stages:
  write: { type: agent, role: worker, title: Writer, prompt: Write the article., on: { submitted: review } }
  review: { type: agent, role: reviewer, title: Fact-checker, prompt: Check it., on: { pass: done, fail: write } }
  done: { type: end }
`;
const BUNDLE = readFileSync(join(import.meta.dir, "fixtures/palace-theater.json"), "utf8");

type Body = Record<string, any>;

/** A fake model server; `answer` sees each request body and returns the events to stream. */
function fakeServer(answer: (body: Body, path: string, headers: Headers) => string[] | Response) {
  const bodies: { path: string; body: Body; headers: Headers }[] = [];
  const server = Bun.serve({
    port: 0,
    async fetch(req) {
      const path = new URL(req.url).pathname;
      const body = req.method === "POST" ? ((await req.json()) as Body) : {};
      bodies.push({ path, body, headers: req.headers });
      const out = answer(body, path, req.headers);
      if (out instanceof Response) return out;
      return new Response(out.join(""), { headers: { "content-type": "text/event-stream" } });
    },
  });
  return { url: `http://127.0.0.1:${server.port}`, bodies, stop: () => server.stop(true) };
}

async function nativeEngine(provider: Record<string, unknown>, model: string) {
  const dataDir = tempDir();
  const settings = new SettingsStore();
  settings.update({ providers: [provider], defaultModel: model });
  const native = new NativeBackend({ dataDir, providers: () => settings.get().providers ?? [] });
  const env = await setup(PIPE, new RouterBackend(native, null), { settings });
  return { ...env, native, dataDir };
}

describe("OpenAI-style providers", () => {
  const sse = (delta: Record<string, unknown>, finish: string | null, usage?: Record<string, number>) => [
    `data: ${JSON.stringify({ choices: [{ index: 0, delta, finish_reason: null }] })}\n\n`,
    `data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: finish }] })}\n\n`,
    `data: ${JSON.stringify({ choices: [], usage: usage ?? { prompt_tokens: 1000, completion_tokens: 50, prompt_tokens_details: { cached_tokens: 600 } } })}\n\n`,
    "data: [DONE]\n\n",
  ];
  const call = (id: string, name: string, args: unknown) => sse({ tool_calls: [{ index: 0, id, type: "function", function: { name, arguments: JSON.stringify(args) } }] }, "tool_calls");

  test("a writer writes and submits, a fact-checker sends it back, and each turn ends at its finish tool", async () => {
    let reviews = 0;
    const fake = fakeServer((body, path) => {
      if (path.endsWith("/models")) return Response.json({ data: [{ id: "model-1" }] });
      const names = (body.tools as { function: { name: string } }[]).map((t) => t.function.name);
      const last = body.messages.at(-1);
      if (names.includes("decay_submit")) {
        // A new turn starts with the user's message; after a write, submit.
        if (last.role === "user") return call("w1", "decay_write", { file: "bundle.json", content: BUNDLE });
        return call("s1", "decay_submit", { summary: "Wrote the Palace." });
      }
      reviews++;
      return call(`v${reviews}`, "decay_verdict", reviews === 1 ? { verdict: "fail", summary: "Cite the opening.", findings: [{ severity: "major", issue: "opening uncited" }] } : { verdict: "pass", summary: "Good." });
    });
    try {
      const { engine, store } = await nativeEngine({ id: "fake", name: "Fake", kind: "openai", baseUrl: fake.url, prices: { "model-1": { in: 1, out: 2 } } }, "fake/model-1");
      const run = await engine.createRun({ pipelineId: "p", title: "Palace Theater", issue: "791 Broadway" });
      const done = await until(engine, run.id, "succeeded", "failed");
      expect(done.status).toBe("succeeded");
      expect(JSON.parse(readFileSync(join(done.workspace, "bundle.json"), "utf8")).pages.length).toBeGreaterThan(0);

      const chats = fake.bodies.filter((b) => b.path.endsWith("/chat/completions"));
      // Tools fit the stage: the fact-checker can't edit or submit, the writer can't give verdicts; no shell anywhere.
      const toolsOf = (b: Body) => (b.tools as { function: { name: string } }[]).map((t) => t.function.name);
      const writer = chats.find((c) => toolsOf(c.body).includes("decay_submit"))!.body;
      const reviewer = chats.find((c) => toolsOf(c.body).includes("decay_verdict"))!.body;
      expect(toolsOf(writer)).toContain("decay_edit");
      expect(toolsOf(writer)).not.toContain("decay_verdict");
      expect(toolsOf(reviewer)).not.toContain("decay_edit");
      expect(toolsOf(reviewer)).not.toContain("decay_write");
      expect(toolsOf(reviewer)).not.toContain("decay_submit");
      expect(toolsOf(writer).some((n) => /bash|shell/.test(n))).toBe(false);

      // Writer: write + submit, and again after the verdict; no extra request after a finish tool.
      const writerChats = chats.filter((c) => toolsOf(c.body).includes("decay_submit"));
      expect(writerChats).toHaveLength(4);
      // Its second turn starts with the result of its submit call, then the new message (with the findings).
      const second = writerChats[2]!.body.messages as { role: string; tool_call_id?: string; content?: string }[];
      const at = second.findLastIndex((m) => m.role === "tool");
      expect(second[at]!.tool_call_id).toBe("s1");
      expect(second[at + 1]!.role).toBe("user");
      expect(second[at + 1]!.content).toContain("opening uncited");

      // Usage per session: requests, cached input, cost from the configured prices.
      const sessions = store.sessions(run.id);
      const w = sessions.filter((s) => s.stage === "write");
      expect(w).toHaveLength(1);
      expect(w[0]!.usage).toEqual({ requests: 4, input: 1600, output: 200, cacheRead: 2400, cacheWrite: 0 });
      expect(w[0]!.costUsd).toBeCloseTo((1600 + 2400) * 1e-6 + 200 * 2e-6, 9);
      expect(store.getRun(run.id)!.costUsd).toBeGreaterThan(0);

      // The models list comes from the provider.
      const cat = await engine.models(true);
      expect(cat.models.map((m) => m.ref)).toEqual(["fake/model-1"]);
      expect(cat.models[0]!.backend).toBe("native");
    } finally {
      fake.stop();
    }
  });

  test("a cut-off tool call is answered with an error, not run; an unknown provider fails the stage with a message", async () => {
    let n = 0;
    const fake = fakeServer((body, path) => {
      if (path.endsWith("/models")) return Response.json({ data: [{ id: "m" }] });
      n++;
      if (n === 1) return [`data: ${JSON.stringify({ choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: "x", type: "function", function: { name: "decay_write", arguments: '{"file":"bundle.json","content":"{' } }] }, finish_reason: "length" }] })}\n\n`, "data: [DONE]\n\n"];
      const last = body.messages.at(-1);
      if (n === 2) {
        expect(last.role).toBe("tool");
        expect(last.content).toContain("cut off");
        return call("w", "decay_write", { file: "bundle.json", content: BUNDLE });
      }
      if (n === 3) return call("s", "decay_submit", { summary: "ok" });
      return call("v", "decay_verdict", { verdict: "pass", summary: "fine" });
    });
    try {
      const { engine } = await nativeEngine({ id: "fake", name: "Fake", kind: "openai", baseUrl: fake.url }, "fake/m");
      const run = await engine.createRun({ pipelineId: "p", title: "Palace Theater", issue: "" });
      expect((await until(engine, run.id, "succeeded", "failed")).status).toBe("succeeded");

      // A model nobody runs is refused before the run starts.
      engine.updateSettings({ defaultModel: "nobody/m" });
      expect(engine.createRun({ pipelineId: "p", title: "X", issue: "" })).rejects.toThrow('model "nobody/m" isn\'t available');
    } finally {
      fake.stop();
    }
  });
});

describe("the Claude API", () => {
  /** The Messages API's streaming events for one reply. */
  function reply(blocks: ({ type: "text"; text: string } | { type: "tool_use"; id: string; name: string; input: unknown })[], stop: string, usage = { input_tokens: 200, output_tokens: 40, cache_read_input_tokens: 5000, cache_creation_input_tokens: 300 }) {
    const ev = (type: string, data: unknown) => `event: ${type}\ndata: ${JSON.stringify({ type, ...(data as object) })}\n\n`;
    const out = [ev("message_start", { message: { id: "msg_1", type: "message", role: "assistant", model: "claude-opus-5-6", content: [], stop_reason: null, stop_sequence: null, usage: { ...usage, output_tokens: 1 } } })];
    blocks.forEach((b, i) => {
      if (b.type === "text") {
        out.push(ev("content_block_start", { index: i, content_block: { type: "text", text: "" } }));
        out.push(ev("content_block_delta", { index: i, delta: { type: "text_delta", text: b.text } }));
      } else {
        out.push(ev("content_block_start", { index: i, content_block: { type: "tool_use", id: b.id, name: b.name, input: {} } }));
        out.push(ev("content_block_delta", { index: i, delta: { type: "input_json_delta", partial_json: JSON.stringify(b.input) } }));
      }
      out.push(ev("content_block_stop", { index: i }));
    });
    out.push(ev("message_delta", { delta: { stop_reason: stop, stop_sequence: null }, usage }));
    out.push(ev("message_stop", {}));
    return out;
  }

  test("requests cache the stable prefix, think adaptively at the stage's effort, and keep the history append-only", async () => {
    let reviews = 0;
    const fake = fakeServer((body, path) => {
      if (path.endsWith("/models")) return Response.json({ data: [{ id: "claude-opus-5-6", type: "model", display_name: "Claude Opus 5.6", created_at: "2026-11-01T00:00:00Z", max_input_tokens: 1000000 }], has_more: false, first_id: "claude-opus-5-6", last_id: "claude-opus-5-6" });
      const names = (body.tools as { name: string }[]).map((t) => t.name);
      const last = body.messages.at(-1);
      if (names.includes("decay_submit")) {
        const fresh = last.content.some((c: { type: string }) => c.type === "text");
        if (fresh) return reply([{ type: "text", text: "Writing." }, { type: "tool_use", id: "tw", name: "decay_write", input: { file: "bundle.json", content: BUNDLE } }], "tool_use");
        return reply([{ type: "tool_use", id: "ts", name: "decay_submit", input: { summary: "Done." } }], "tool_use");
      }
      reviews++;
      return reply([{ type: "tool_use", id: `tv${reviews}`, name: "decay_verdict", input: { verdict: "pass", summary: "Good." } }], "tool_use");
    });
    try {
      const { engine, store } = await nativeEngine({ id: "claude", name: "Claude API", kind: "anthropic", baseUrl: fake.url, key: "sk-test" }, "claude/claude-opus-5-6");
      engine.updateSettings({ defaultVariant: "high" });
      const run = await engine.createRun({ pipelineId: "p", title: "Palace Theater", issue: "791 Broadway" });
      expect((await until(engine, run.id, "succeeded", "failed")).status).toBe("succeeded");

      const first = fake.bodies.find((x) => x.path.endsWith("/messages"))!;
      expect(first.headers.get("authorization")).toBe("Bearer sk-test");
      expect(first.headers.get("anthropic-beta")).toContain("context-management-2025-06-27");
      const b = first.body;
      expect(b.model).toBe("claude-opus-5-6");
      expect(b.system[0].cache_control).toEqual({ type: "ephemeral" });
      expect(b.tools.at(-1).cache_control).toEqual({ type: "ephemeral" });
      expect(b.tools[0]).toEqual({ type: "web_search_20260318", name: "web_search" });
      expect(b.thinking).toEqual({ type: "adaptive" });
      expect(b.output_config).toEqual({ effort: "high" });
      expect(b.context_management.edits[0].type).toBe("clear_tool_uses_20250919");
      expect(b.tools.find((t: { name: string }) => t.name === "decay_edit").eager_input_streaming).toBe(true);
      // A base URL other than Anthropic's own: no server-side fallback (its beta needs the first-party API).
      expect(b.fallbacks).toBeUndefined();
      // The first message's stable part is its own cached block.
      expect(b.messages[0].content[0].cache_control).toEqual({ type: "ephemeral" });
      expect(b.messages[0].content[1].text).toStartWith("# This article: Palace Theater");

      // Each request repeats the one before it exactly, then adds to it.
      const writer = fake.bodies.filter((x) => x.path.endsWith("/messages") && (x.body.tools as { name: string }[]).some((t) => t.name === "decay_submit"));
      const a = writer[0]!.body.messages;
      const next = writer[1]!.body.messages;
      expect(JSON.stringify(next.slice(0, a.length))).toBe(JSON.stringify(a));
      expect(next[a.length].role).toBe("assistant");
      expect(next[a.length + 1].content[0]).toMatchObject({ type: "tool_result", tool_use_id: "tw" });

      const w = store.sessions(run.id).find((s) => s.stage === "write")!;
      expect(w.usage).toEqual({ requests: 2, input: 400, output: 80, cacheRead: 10000, cacheWrite: 600 });
      // Opus 5.6: $4 in, $20 out per million; cached reads a tenth; cache writes 1.25×.
      expect(w.costUsd).toBeCloseTo((400 * 4 + 600 * 5 + 10000 * 0.4 + 80 * 20) / 1e6, 9);
    } finally {
      fake.stop();
    }
  });
});
