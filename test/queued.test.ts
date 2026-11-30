import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MockBackend } from "../src/backends/mock";
import type { Run, RunStatus } from "../src/core/types";
import { Engine } from "../src/engine/engine";
import { PipelineRepo } from "../src/engine/pipelines";
import { Store } from "../src/engine/store";
import { createApp } from "../src/server/app";

const cleanups: (() => void | Promise<void>)[] = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
});

const A = (prompt = "Build it.") => `name: Alpha
vars: { spec: SPEC.md }
stages:
  dev:
    type: agent
    prompt: ${prompt}
    on: { submitted: done }
  done: { type: end }
`;
const B = `name: Beta
stages:
  plan:
    type: agent
    role: planner
    prompt: Plan it.
    on: { planned: dev }
  dev:
    type: agent
    prompt: Build it.
    on: { submitted: done }
  done: { type: end }
`;

async function setup() {
  const root = mkdtempSync(join(tmpdir(), "gauntlet-queued-"));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  const repo = join(root, "repo");
  await Bun.$`mkdir -p ${repo} && cd ${repo} && git init -q -b main && git -c user.name=t -c user.email=t@t commit -q --allow-empty -m init`.quiet();
  const pipelines = new PipelineRepo(join(root, "pipelines"));
  pipelines.write("a", A());
  pipelines.write("b", B);
  const engine = new Engine({ store: new Store(), backend: new MockBackend(), pipelines, dataDir: join(root, "data"), defaultRepo: repo });
  await engine.start();
  cleanups.push(() => engine.stop());
  return { engine, pipelines, repo };
}

async function until(engine: Engine, id: string, ...status: RunStatus[]): Promise<Run> {
  for (let i = 0; i < 3000; i++) {
    const run = engine.store.getRun(id)!;
    if (status.includes(run.status)) return run;
    await Bun.sleep(5);
  }
  throw new Error(`run ${id} stuck in ${engine.store.getRun(id)!.status}`);
}

test("a queued run picks up pipeline edits on refresh, keeping its own model and vars", async () => {
  const { engine, pipelines } = await setup();
  const run = await engine.createRun({ pipelineId: "a", title: "T", issue: "I", deferred: true, model: "mock/smart-2", variant: "high", vars: { spec: "API.md" } });
  expect(run.meta?.overrides).toMatchObject({ model: "mock/smart-2", variant: "high", vars: { spec: "API.md" } });
  expect(engine.pipelineStatus(run)).toBe("current");

  pipelines.write("a", A("Build it carefully."));
  expect(engine.pipelineStatus(engine.store.getRun(run.id)!)).toBe("changed");

  const next = await engine.updateQueuedRun(run.id, {});
  expect(next.pipelineYaml).toContain("Build it carefully.");
  expect(next.pipelineYaml).toContain("mock/smart-2"); // the run's model survives the refresh
  expect(next.pipelineYaml).toContain("API.md");
  expect(engine.pipelineStatus(next)).toBe("current");
  expect(engine.store.log(run.id).at(-1)!.body).toBe("Now uses the current version of **Alpha**.");
});

test("a queued run can switch pipeline and be edited, then runs the new pipeline", async () => {
  const { engine } = await setup();
  const run = await engine.createRun({ pipelineId: "a", title: "Old title", issue: "Old issue", deferred: true });
  const next = await engine.updateQueuedRun(run.id, { pipelineId: "b", title: "New title", issue: "New issue", model: "mock/fast-1" });
  expect([next.pipelineId, next.pipelineName, next.stage, next.title, next.issue]).toEqual(["b", "Beta", "plan", "New title", "New issue"]);
  expect(next.meta?.overrides?.model).toBe("mock/fast-1");
  const log = engine.store.log(run.id);
  expect(log[0]!.body).toBe("# New title\n\nNew issue"); // the PR's opening entry shows the edit
  expect(log.at(-1)!.body).toBe("Switched from **Alpha** to **Beta**. Model: mock/fast-1. Title and issue edited.");

  await engine.startRun(run.id);
  const done = await until(engine, run.id, "succeeded", "failed");
  expect(done.status).toBe("succeeded");
  expect(engine.store.visits(run.id).map((v) => v.stage)).toEqual(["plan", "dev"]);

  // Only queued runs can change.
  await expect(engine.updateQueuedRun(run.id, { title: "x" })).rejects.toThrow("only queued runs can be changed");
});

test("bad switches are refused; a deleted pipeline shows as missing", async () => {
  const { engine, pipelines } = await setup();
  const run = await engine.createRun({ pipelineId: "a", title: "T", issue: "I", deferred: true });
  await expect(engine.updateQueuedRun(run.id, { pipelineId: "nope" })).rejects.toThrow('there is no "nope" pipeline');
  await expect(engine.updateQueuedRun(run.id, { title: "  " })).rejects.toThrow("a run needs a title");
  pipelines.remove("a");
  expect(engine.pipelineStatus(engine.store.getRun(run.id)!)).toBe("missing");
});

test("runs queued before choices were recorded keep their model on refresh", async () => {
  const { engine } = await setup();
  const run = await engine.createRun({ pipelineId: "a", title: "T", issue: "I", deferred: true, model: "mock/smart-2" });
  const legacy = engine.store.updateRun(run.id, { meta: null }); // as stored by an older version
  expect(engine.pipelineStatus(legacy)).toBe("current");
  const next = await engine.updateQueuedRun(run.id, {});
  expect(next.pipelineYaml).toContain("mock/smart-2");
});

test("API: edit a queued run; refresh a sequence's queued runs", async () => {
  const { engine, pipelines } = await setup();
  const app = createApp(engine, { version: "t", trustAll: true });
  const req = (path: string, method = "GET", body?: unknown) =>
    app.request(`http://127.0.0.1/api${path}`, { method, headers: { "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });

  const s = await (await req("/sequences", "POST", { name: "S", target: "main", phases: ["One", "Two"] })).json();
  const r1 = await (await req(`/sequences/${s.id}/runs`, "POST", { phase: 1, pipelineId: "a", title: "R1", issue: "x" })).json();
  const r2 = await (await req(`/sequences/${s.id}/runs`, "POST", { phase: 1, pipelineId: "b", title: "R2", issue: "x" })).json();
  pipelines.write("a", A("Build it again."));

  const detail = await (await req(`/sequences/${s.id}`)).json();
  expect(detail.pipelineStatus).toEqual({ [r1.id]: "changed", [r2.id]: "current" });
  expect((await (await req(`/runs/${r1.id}`)).json()).pipelineStatus).toBe("changed");

  const res = await (await req(`/sequences/${s.id}/refresh`, "POST", {})).json();
  expect(res).toEqual({ updated: [r1.id], failed: [] });
  expect((await (await req(`/sequences/${s.id}`)).json()).pipelineStatus[r1.id]).toBe("current");

  const patched = await (await req(`/runs/${r2.id}`, "PATCH", { pipelineId: "a" })).json();
  expect(patched.pipelineName).toBe("Alpha");
  expect(patched.sequenceId).toBe(s.id); // still in its phase
  expect(patched.phase).toBe(1);
});
