import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MockBackend, type MockScript } from "../src/backends/mock";
import type { SessionSpec } from "../src/backends/types";
import type { MergeStatus, RunListItem, RunStatus } from "../src/core/types";
import { Engine } from "../src/engine/engine";
import { PipelineRepo } from "../src/engine/pipelines";
import { Store } from "../src/engine/store";

import { createApp } from "../src/server/app";

const cleanups: (() => void | Promise<void>)[] = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
});

async function setup(yaml: string, script?: MockScript) {
  const root = mkdtempSync(join(tmpdir(), "gauntlet-research-"));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  const repo = join(root, "app");
  await Bun.$`mkdir -p ${repo} && cd ${repo} && git init -q -b main && git -c user.name=t -c user.email=t@t commit -q --allow-empty -m init`.quiet();
  const pipelines = new PipelineRepo(join(root, "pipelines"));
  pipelines.write("p", yaml);
  const specs: SessionSpec[] = [];
  const backend = new MockBackend(script ? { script } : {});
  const create = backend.createSession.bind(backend);
  backend.createSession = async (s) => (specs.push(s), create(s));
  const engine = new Engine({ store: new Store(), backend, pipelines, dataDir: join(root, "data"), defaultRepo: repo });
  await engine.start();
  cleanups.push(() => engine.stop());
  return { engine, specs, repo };
}

async function until(engine: Engine, id: string, ...status: RunStatus[]) {
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    if (status.includes(engine.store.getRun(id)!.status)) return engine.store.getRun(id)!;
    await Bun.sleep(5);
  }
  throw new Error(`stuck in ${engine.store.getRun(id)!.status}`);
}

describe("researcher", () => {
  test("the example research pipeline posts a sourced answer to the conversation", async () => {
    const yaml = readFileSync(join(import.meta.dir, "../pipelines/research.yaml"), "utf8");
    const { engine, specs } = await setup(yaml);
    const run = await engine.createRun({ pipelineId: "p", title: "What is the request timeout?", issue: "What is the request timeout and where is it set?" });
    const done = await until(engine, run.id, "succeeded", "failed");
    expect(done.status).toBe("succeeded");
    // Read-only by default, like planners and reviewers.
    expect(specs[0]!.permissions.map((p) => p.action)).toEqual(["edit", "shell", "external_directory"]);
    const r = engine.store.log(run.id).find((e) => e.kind === "research")!;
    expect(r.outcome).toBe("answered");
    expect(r.body).toContain("**30 seconds.**");
    expect(r.body).toContain("**Sources**\n\n- src/config.ts:12");
    expect(r.data).toMatchObject({ confidence: "high", summary: "The timeout is 30 seconds, set in src/config.ts." });
    // The researcher was told how to finish.
    const prompt = engine.store.activity(run.id).find((a) => a.kind === "prompt")!.body;
    expect(prompt).toContain("You are a researcher. Do not change anything");
    expect(prompt).toContain("call the `gauntlet_answer` tool");
  });

  test("role checks, answer validation, and later stages see the research", async () => {
    const yaml = `name: r
stages:
  research: { type: agent, role: researcher, prompt: Which database?, on: { answered: dev } }
  dev: { type: agent, prompt: Build it., on: { submitted: done } }
  done: { type: end }
`;
    const replies: string[] = [];
    const devPrompts: string[] = [];
    const script: MockScript = async (t) => {
      if (t.stage === "research") {
        replies.push(await t.hooks.tool(t.runId, "gauntlet_submit", { summary: "x" }));
        replies.push(await t.hooks.tool(t.runId, "gauntlet_answer", { answer: "" }));
        replies.push(await t.hooks.tool(t.runId, "gauntlet_answer", { answer: "Use SQLite; it is already a dependency.", sources: "package.json\nsrc/db.ts", confidence: "MEDIUM" }));
      } else {
        devPrompts.push(t.text);
        replies.push(await t.hooks.tool(t.runId, "gauntlet_answer", { answer: "nope" }));
        await t.hooks.tool(t.runId, "gauntlet_submit", { summary: "ok" });
      }
    };
    const { engine } = await setup(yaml, script);
    const run = await engine.createRun({ pipelineId: "p", title: "t", issue: "i" });
    await until(engine, run.id, "succeeded");
    expect(replies[0]).toContain("finish with gauntlet_answer instead of gauntlet_submit");
    expect(replies[1]).toContain("A non-empty `answer`");
    expect(replies[2]).toContain("posted to the PR conversation");
    expect(replies[3]).toContain("finish with gauntlet_submit instead of gauntlet_answer");
    const r = engine.store.log(run.id).find((e) => e.kind === "research")!;
    expect(r.data).toMatchObject({ sources: ["package.json", "src/db.ts"], confidence: "medium" });
    expect(devPrompts[0]).toContain("Use SQLite; it is already a dependency.");
  });
});

describe("merged runs", () => {
  test("runs merged by an applied merge are marked, with their target", async () => {
    const yaml = `name: w
stages:
  dev: { type: agent, prompt: p, on: { submitted: done } }
  done: { type: end }
`;
    // Each run writes its own file so the merge is clean.
    const { engine } = await setup(yaml, async (t) => {
      writeFileSync(join(t.directory, `${t.runId}.txt`), "x");
      await t.hooks.tool(t.runId, "gauntlet_submit", { summary: "ok" });
    });
    const a = await engine.createRun({ pipelineId: "p", title: "A", issue: "i" });
    const b = await engine.createRun({ pipelineId: "p", title: "B", issue: "i" });
    const c = await engine.createRun({ pipelineId: "p", title: "C", issue: "i" });
    for (const r of [a, b, c]) await until(engine, r.id, "succeeded");

    const job = await engine.createMerge({ target: "main", branches: [{ branch: a.branch!, runId: a.id }, { branch: b.branch!, runId: b.id }] });
    const wait = async (...s: MergeStatus[]) => {
      for (let i = 0; i < 500 && !s.includes(engine.merges.get(job.id)!.merge.status); i++) await Bun.sleep(10);
    };
    await wait("done");
    let marks = engine.merges.mergedRuns();
    expect(marks.get(a.id)).toMatchObject({ target: "main", applied: false });
    await engine.merges.apply(job.id);
    marks = engine.merges.mergedRuns();
    expect(marks.get(a.id)).toMatchObject({ mergeId: job.id, target: "main", applied: true });
    expect(marks.get(b.id)?.applied).toBe(true);
    expect(marks.has(c.id)).toBe(false);

    const app = createApp(engine, { version: "t", trustAll: true });
    const list = (await (await app.request("/api/runs")).json()) as RunListItem[];
    expect(list.find((r) => r.id === a.id)!.merge).toMatchObject({ applied: true, target: "main" });
    expect(list.find((r) => r.id === c.id)!.merge).toBeUndefined();
    const detail = (await (await app.request(`/api/runs/${b.id}`)).json()) as { merge: unknown };
    expect(detail.merge).toMatchObject({ mergeId: job.id, applied: true });
  });
});
