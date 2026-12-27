import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { OpencodeBackend, parseModel } from "../src/backends/opencode";
import type { RunStatus } from "../src/core/types";
import { Engine } from "../src/engine/engine";
import { PipelineRepo } from "../src/engine/pipelines";
import { Store } from "../src/engine/store";
import { createApp } from "../src/server/app";
import { fakeOpencode, type FakeOptions } from "./fake-opencode";

const cleanups: (() => void | Promise<void>)[] = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
});

const PIPELINE = `name: OC
opencode: { model: anthropic/claude-sonnet-5-5 }
stages:
  dev:
    type: agent
    prompt: Build it.
    on: { submitted: review }
  review:
    type: agent
    role: reviewer
    permissions: read_only
    prompt: Break it.
    max_visits: 3
    on: { pass: done, fail: dev }
  done: { type: end }
`;

async function setup(fake: FakeOptions = {}, password?: string) {
  const oc = fakeOpencode({ ...fake, password });
  cleanups.push(() => oc.stop());
  const root = mkdtempSync(join(tmpdir(), "gauntlet-oc-"));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  const repo = join(root, "repo");
  await Bun.$`mkdir -p ${repo} && cd ${repo} && git init -q -b main && git -c user.name=t -c user.email=t@t commit -q --allow-empty -m init`.quiet();
  const pipelines = new PipelineRepo(join(root, "pipelines"));
  pipelines.write("oc", PIPELINE);
  const store = new Store();
  let port = 0;
  const engine = new Engine({
    store,
    backend: new OpencodeBackend({ url: oc.url, password, pollSeconds: 1 }),
    pipelines,
    dataDir: join(root, "data"),
    articlesDir: join(root, "articles"),
    mcpBaseUrl: () => `http://127.0.0.1:${port}`,
  });
  await engine.start();
  const app = createApp(engine, { version: "test" });
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: (req, srv) => app.fetch(req, { server: srv }) });
  port = server.port!;
  cleanups.push(async () => {
    await engine.stop();
    server.stop(true);
  });
  return { oc, engine, store, base: `http://127.0.0.1:${port}` };
}

async function until(engine: Engine, id: string, ...status: RunStatus[]) {
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    const run = engine.store.getRun(id)!;
    if (status.includes(run.status)) return run;
    await Bun.sleep(10);
  }
  throw new Error(`stuck in ${engine.store.getRun(id)!.status}: ${JSON.stringify(engine.store.log(id).slice(-3))}`);
}

describe("opencode backend (fake service, real client + MCP over HTTP)", () => {
  test("runs a worker/reviewer loop end to end", async () => {
    let reviews = 0;
    const { oc, engine, store } = await setup(
      {
        behave: async (s, text, a) => {
          if (text.includes("decay_verdict")) {
            reviews++;
            a.say("Reviewing.");
            const verdict = reviews === 1 ? "fail" : "pass";
            const out = await a.tool("verdict", {
              verdict,
              summary: verdict === "fail" ? "Missing a test." : "Good now.",
              findings: verdict === "fail" ? [{ severity: "major", file: "a.ts", line: 3, issue: "no test" }] : [],
            });
            expect(out).toContain("recorded");
          } else {
            if (s.prompts.length === 1) a.subagent("explore: map the code");
            a.say("All done, submitting.");
            a.usage(0.25 * s.prompts.length);
            await a.tool("submit", { summary: `Round ${s.prompts.length}` });
          }
        },
      },
      "pw",
    );
    const run = await engine.createRun({ pipelineId: "oc", title: "Feature", issue: "Do the thing" });
    const done = await until(engine, run.id, "succeeded", "failed");
    expect(done.status).toBe("succeeded");

    // Sessions created with the right settings.
    const created = [...oc.sessions.values()].filter((s) => !s.parentID);
    expect(created).toHaveLength(2); // dev + review, both persistent
    const review = created.find((s) => s.metadata?.decayharness?.stage === "review")!;
    expect(review.permissions?.map((p) => `${p.action}:${p.effect}`)).toEqual(["edit:deny", "shell:deny", "external_directory:deny"]);
    expect(review.model).toEqual({ providerID: "anthropic", id: "claude-sonnet-5-5" });
    expect(review.directory).toBe(run.workspace);
    expect(review.prompts).toHaveLength(2);
    expect(review.prompts[1]).toContain("# Round 2");

    // PR log has the verdict findings and the agents' final messages.
    const log = store.log(run.id);
    const verdicts = log.filter((e) => e.kind === "verdict");
    expect(verdicts.map((v) => v.outcome)).toEqual(["fail", "pass"]);
    expect((verdicts[0]!.data!.findings as unknown[]).length).toBe(1);
    expect(log.find((e) => e.kind === "submission")!.body).toContain("All done, submitting.");

    // The dev's second prompt includes the reviewer's findings.
    const dev = created.find((s) => s.metadata?.decayharness?.stage === "dev")!;
    expect(dev.prompts[1]).toContain("no test");
    expect(dev.prompts[1]).toContain("`a.ts:3`");

    // Sub-agent attributed to the dev stage, cost rolled up, tools activity stored.
    const sessions = store.sessions(run.id);
    expect(sessions.find((s) => s.parentId)?.stage).toBe("dev");
    expect(store.getRun(run.id)!.costUsd).toBeCloseTo(0.5, 5);
    // Each usage update is a model request; the session keeps OpenCode's running totals.
    const devUsage = sessions.find((s) => s.stage === "dev" && !s.parentId)!.usage!;
    expect(devUsage).toEqual({ requests: 2, input: 1000, output: 200, cacheRead: 0, cacheWrite: 0 });
    expect(store.usageOf([run.id]).requests).toBe(2);
    const tools = store.activity(run.id).filter((a) => a.kind === "tool").map((a) => a.title);
    expect(tools).toContain("decay_submit");
    expect(tools).toContain("grep");

    // MCP registered for the run's directory, removed when the run finished.
    expect(oc.requests).toContain(`PUT /api/experimental/mcp/decay`);
    expect(oc.requests).toContain(`DELETE /api/experimental/mcp/decay`);
    expect(oc.mcp.size).toBe(0);
  });

  test("permission requests become asks a human answers", async () => {
    const { engine, store } = await setup({
      behave: async (_s, text, a) => {
        if (!text.includes("decay_verdict")) {
          const d = await a.askPermission("webfetch", ["https://example.com"]);
          a.say(`permission ${d}`);
          await a.tool("submit", { summary: `got ${d}` });
        } else await a.tool("verdict", { verdict: "pass", summary: "ok" });
      },
    });
    const run = await engine.createRun({ pipelineId: "oc", title: "t", issue: "i" });
    await until(engine, run.id, "waiting");
    const ask = store.openAsks(run.id, "permission")[0]!;
    expect(ask.title).toBe("webfetch https://example.com");
    await engine.answerPermission(ask.id, true);
    await until(engine, run.id, "succeeded");
    expect(store.log(run.id).find((e) => e.kind === "submission")!.body).toContain("got once");
  });

  test("an agent error becomes the error outcome", async () => {
    const { engine, store } = await setup({
      behave: async () => {
        throw new Error("provider exploded");
      },
    });
    const run = await engine.createRun({ pipelineId: "oc", title: "t", issue: "i" });
    const done = await until(engine, run.id, "failed");
    expect(done.error).toContain('produced "error"');
    expect(store.log(run.id).some((e) => e.body.includes("provider exploded"))).toBe(true);
  });

  test("HTTP API: create a run, read detail, stream events", async () => {
    const { base } = await setup();
    const events: string[] = [];
    const ctl = new AbortController();
    const sse = fetch(`${base}/api/events`, { signal: ctl.signal }).then(async (r) => {
      const reader = r.body!.getReader();
      const dec = new TextDecoder();
      try {
        for (;;) {
          const { value, done } = await reader.read();
          if (done) break;
          events.push(dec.decode(value));
        }
      } catch {}
    });
    const res = await fetch(`${base}/api/runs`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ pipelineId: "oc", title: "Via HTTP", issue: "x" }),
    });
    expect(res.status).toBe(201);
    const run = (await res.json()) as { id: string };
    let detail: any;
    for (let i = 0; i < 300; i++) {
      detail = await (await fetch(`${base}/api/runs/${run.id}`)).json();
      if (detail.run.status === "succeeded") break;
      await Bun.sleep(10);
    }
    expect(detail.run.status).toBe("succeeded");
    expect(detail.log.length).toBeGreaterThan(3);
    const article = (await (await fetch(`${base}/api/runs/${run.id}/article`)).json()) as { source: string; bundle: string; report: { stats: { pages: number } } };
    expect(article.source).toBe("folder");
    expect(article.report.stats.pages).toBe(1);
    ctl.abort();
    await sse;
    const joined = events.join("");
    expect(joined).toContain('"type":"log"');
    expect(joined).toContain('"type":"run"');

    // Mutations must be JSON.
    const form = await fetch(`${base}/api/runs/${run.id}/comment`, { method: "POST", body: "body=hi" });
    expect(form.status).toBe(415);
  });

  test("MCP endpoint speaks JSON-RPC", async () => {
    const { base, engine } = await setup({ behave: () => Bun.sleep(2000) });
    const run = await engine.createRun({ pipelineId: "oc", title: "t", issue: "i" });
    const rpc = async (body: unknown) =>
      fetch(`${base}/mcp/${run.id}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    const init = (await (await rpc({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18" } })).json()) as any;
    expect(init.result.protocolVersion).toBe("2025-06-18");
    expect(init.result.capabilities.tools).toBeDefined();
    expect((await rpc({ jsonrpc: "2.0", method: "notifications/initialized" })).status).toBe(202);
    const list = (await (await rpc({ jsonrpc: "2.0", id: 2, method: "tools/list" })).json()) as any;
    expect(list.result.tools.map((t: any) => t.name)).toEqual(["submit", "verdict", "plan", "answer", "brief", "ask", "log", "nearby", "sources", "source", "fetch", "lookup", "read", "edit", "write", "check", "vocabulary", "search", "page"]);
    const log = (await (await rpc({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "log", arguments: {} } })).json()) as any;
    expect(log.result.content[0].text).toContain("# t");
    const bad = (await (await rpc({ jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "rm", arguments: {} } })).json()) as any;
    expect(bad.error.code).toBe(-32602);
    expect((await fetch(`${base}/mcp/nope`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" })).status).toBe(404);
    await engine.cancel(run.id);
  });

  test("model strings", () => {
    expect(parseModel("openai/gpt-6.2")).toEqual({ providerID: "openai", id: "gpt-6.2" });
    expect(parseModel(undefined)).toBeNull();
    expect(() => parseModel("nomodel")).toThrow();
  });
});
