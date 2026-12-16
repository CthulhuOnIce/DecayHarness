import { describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { MockBackend, type MockScript } from "../src/backends/mock";
import type { ServerEvent } from "../src/core/types";
import { createApp } from "../src/server/app";
import { setup, until } from "./helpers";

/** A writer and a reviewer that fails it until `pass` is set; two failures exhaust it into a failure end. */
const REVIEWED = `name: Reviewed
stages:
  dev: { type: agent, prompt: Write it., on: { submitted: rev } }
  rev: { type: agent, role: reviewer, prompt: Review it., max_visits: 2, on: { fail: dev, pass: ok, exhausted: escalate } }
  ok: { type: end }
  escalate: { type: end, status: failure }
`;

function reviewerScript(state: { pass: boolean }): MockScript {
  return async (t) => {
    const reviewer = t.text.includes("decay_verdict");
    await t.hooks.tool(t.runId, reviewer ? "decay_verdict" : "decay_submit", reviewer ? { verdict: state.pass ? "pass" : "fail", summary: "r", findings: state.pass ? [] : ["bad"] } : { summary: "s" });
  };
}

/** The writer errors until `ok` is set. */
const FLAKY = `name: Flaky
opencode: { model: mock/smart-2 }
stages:
  dev: { type: agent, prompt: Write it., context: persistent, on: { submitted: done, error: sad } }
  done: { type: end }
  sad: { type: end, status: failure }
`;

function flakyScript(state: { ok: boolean }): MockScript {
  return async (t) => {
    if (!state.ok) return { ok: false, error: "rate limited", lastText: "" };
    await t.hooks.tool(t.runId, "decay_submit", { summary: "s" });
  };
}

describe("failed and cancelled runs", () => {
  test("a retry picks up at the stage that sent the run to its failure end, with fresh visit limits", async () => {
    const state = { pass: false };
    const { engine, store } = await setup(REVIEWED, new MockBackend({ script: reviewerScript(state) }));
    const run = await engine.createRun({ pipelineId: "p", title: "Old Mill", issue: "i" });
    const failed = await until(engine, run.id, "failed");
    expect(failed.stage).toBe("escalate");
    const folder = failed.workspace;
    const revisions = store.revisions(run.id).length;

    state.pass = true;
    const retried = await engine.retry(run.id);
    expect(retried.status).toBe("running");
    expect(retried.stage).toBe("rev");
    expect(retried.error).toBeNull();
    const done = await until(engine, run.id, "succeeded");
    expect(done.workspace).toBe(folder); // same article folder, same history
    expect(store.revisions(run.id).length).toBeGreaterThanOrEqual(revisions); // its revisions are kept
    expect(done.meta?.retries).toBe(1);
    expect(store.log(run.id).some((e) => e.body.startsWith("Retrying from **rev**"))).toBe(true);
  });

  test("a retry from the start begins at the first stage", async () => {
    const state = { pass: false };
    const { engine } = await setup(REVIEWED, new MockBackend({ script: reviewerScript(state) }));
    const run = await engine.createRun({ pipelineId: "p", title: "t", issue: "i" });
    await until(engine, run.id, "failed");
    state.pass = true;
    expect((await engine.retry(run.id, { fromStart: true })).stage).toBe("dev");
    await until(engine, run.id, "succeeded");
  });

  test("retry on another model: the agents start fresh sessions on it", async () => {
    const state = { ok: false };
    const { engine, store } = await setup(FLAKY, new MockBackend({ script: flakyScript(state) }));
    const run = await engine.createRun({ pipelineId: "p", title: "t", issue: "i" });
    expect((await until(engine, run.id, "failed")).stage).toBe("sad");
    expect(store.sessions(run.id).map((s) => s.model)).toEqual(["mock/smart-2"]);

    state.ok = true;
    const retried = await engine.retry(run.id, { model: "mock/fast-1" });
    expect(retried.pipelineYaml).toContain("mock/fast-1");
    expect(retried.meta?.overrides?.model).toBe("mock/fast-1");
    expect(retried.stage).toBe("dev");
    await until(engine, run.id, "succeeded");
    // The persistent writer's old session was on the old model: a new one was made.
    expect(store.sessions(run.id).map((s) => s.model)).toEqual(["mock/smart-2", "mock/fast-1"]);
    expect(store.log(run.id).some((e) => e.body.startsWith("Model: mock/fast-1."))).toBe(true);
  });

  test("an unknown model is refused before anything changes", async () => {
    const { engine } = await setup(FLAKY, new MockBackend({ script: flakyScript({ ok: false }) }));
    const run = await engine.createRun({ pipelineId: "p", title: "t", issue: "i" });
    await until(engine, run.id, "failed");
    await expect(engine.retry(run.id, { model: "mock/nope" })).rejects.toThrow(/isn't available/);
    expect(engine.store.getRun(run.id)!.status).toBe("failed");
    expect(engine.store.getRun(run.id)!.pipelineYaml).not.toContain("mock/nope");
  });

  test("switching every stage's model, then back to the pipeline's", async () => {
    const yaml = `name: Own
stages:
  dev: { type: agent, prompt: p, model: mock/smart-2, variant: high, on: { submitted: done, error: sad } }
  done: { type: end }
  sad: { type: end, status: failure }
`;
    const { engine } = await setup(yaml, new MockBackend({ script: flakyScript({ ok: false }) }));
    const run = await engine.createRun({ pipelineId: "p", title: "t", issue: "i" });
    await until(engine, run.id, "failed");

    const only = await engine.switchModel(run.id, { model: "mock/fast-1" });
    expect(only.pipelineYaml).toContain("model: mock/smart-2"); // the stage keeps its own
    const all = await engine.switchModel(run.id, { model: "mock/fast-1", allStages: true });
    expect(all.pipelineYaml).not.toContain("mock/smart-2");
    expect(all.meta?.overrides).toMatchObject({ model: "mock/fast-1", allStages: true });
    const back = await engine.switchModel(run.id, { model: null });
    expect(back.pipelineYaml).toContain("model: mock/smart-2");
    expect(back.pipelineYaml).toContain("variant: high");
    expect(back.pipelineYaml).not.toContain("mock/fast-1");
    expect(back.meta?.overrides).toBeUndefined();
  });

  test("a succeeded run can't switch models or be retried", async () => {
    const { engine } = await setup(FLAKY, new MockBackend({ script: flakyScript({ ok: true }) }));
    const run = await engine.createRun({ pipelineId: "p", title: "t", issue: "i" });
    await until(engine, run.id, "succeeded");
    await expect(engine.switchModel(run.id, { model: "mock/fast-1" })).rejects.toThrow(/re-run it/);
    await expect(engine.retry(run.id)).rejects.toThrow(/only failed or cancelled/);
  });

  test("a run cancelled before it started goes back in the queue", async () => {
    const { engine } = await setup(FLAKY, new MockBackend({ script: flakyScript({ ok: true }) }));
    const run = await engine.createRun({ pipelineId: "p", title: "t", issue: "i", deferred: true });
    await engine.cancel(run.id);
    const again = await engine.retry(run.id);
    expect(again.status).toBe("running");
    await until(engine, run.id, "succeeded");
  });

  test("with every slot taken, a retry waits for one, keeping its folder", async () => {
    const state = { ok: false };
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const script: MockScript = async (t) => {
      if (t.text.includes("Blocker")) await gate;
      return flakyScript(state)(t);
    };
    const { engine } = await setup(FLAKY, new MockBackend({ script }));
    engine.updateSettings({ maxConcurrent: 1 });
    const run = await engine.createRun({ pipelineId: "p", title: "t", issue: "i" });
    const failed = await until(engine, run.id, "failed");
    state.ok = true;
    const blocker = await engine.createRun({ pipelineId: "p", title: "Blocker", issue: "Blocker" });
    expect(blocker.status).toBe("running");

    const waiting = await engine.retry(run.id, { model: "mock/fast-1" });
    expect(waiting.status).toBe("queued");
    expect(waiting.meta?.autoStart).toBe(true);
    expect(engine.pipelineStatus(waiting)).toBe("current");
    // While it waits, its title can change but its pipeline can't.
    await expect(engine.updateQueuedRun(run.id, { pipelineId: "other" })).rejects.toThrow(/keeps its pipeline/);
    await engine.updateQueuedRun(run.id, { title: "Renamed" });

    release();
    const done = await until(engine, run.id, "succeeded");
    expect(done.workspace).toBe(failed.workspace);
    expect(done.title).toBe("Renamed");
  });

  test("a re-run is a fresh run that takes the old one's place in its batch", async () => {
    const state = { ok: false };
    const { engine, store } = await setup(FLAKY, new MockBackend({ script: flakyScript(state) }));
    const { batch, runs } = await engine.createBatch({ name: "B", pipelineId: "p", items: [{ title: "One" }, { title: "Two" }], start: true });
    for (const r of runs) await until(engine, r.id, "failed");
    state.ok = true;
    const fresh = await engine.rerun(runs[0]!.id, { model: "mock/fast-1" });
    expect(fresh.id).not.toBe(runs[0]!.id);
    expect(fresh.batchId).toBe(batch.id);
    expect(fresh.pipelineYaml).toContain("mock/fast-1");
    expect(store.getRun(runs[0]!.id)!.batchId).toBeNull();
    await until(engine, fresh.id, "succeeded");

    const { retried } = await engine.retryBatch(batch.id);
    expect(retried.map((r) => r.id)).toEqual([runs[1]!.id]);
    await until(engine, runs[1]!.id, "succeeded");
  });

  test("delete many: working runs are skipped, folders go only when asked", async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const script: MockScript = async (t) => {
      if (t.text.includes("Slow")) await gate;
      return flakyScript({ ok: false })(t);
    };
    const { engine, store } = await setup(FLAKY, new MockBackend({ script }));
    const events: ServerEvent[] = [];
    engine.bus.subscribe((e) => events.push(e));
    const a = await engine.createRun({ pipelineId: "p", title: "A", issue: "i" });
    const b = await engine.createRun({ pipelineId: "p", title: "B", issue: "i" });
    const slow = await engine.createRun({ pipelineId: "p", title: "Slow", issue: "Slow" });
    const fa = await until(engine, a.id, "failed");
    const fb = await until(engine, b.id, "failed");

    const res = await engine.bulk([a.id, b.id, slow.id, "nope"], "delete", { files: true });
    expect(res.deleted).toEqual([a.id, b.id]);
    expect(res.errors.map((e) => e.id)).toEqual([slow.id, "nope"]);
    expect(store.getRun(a.id)).toBeUndefined();
    expect(existsSync(fa.workspace)).toBe(false);
    expect(existsSync(fb.workspace)).toBe(false);
    expect(events.filter((e) => e.type === "run-deleted").map((e) => (e as { id: string }).id)).toEqual([a.id, b.id]);
    release();
    await until(engine, slow.id, "failed");
    const kept = await engine.deleteRuns([slow.id]);
    expect(kept.foldersKept).toHaveLength(1);
    expect(existsSync(kept.foldersKept[0]!)).toBe(true);
  });

  test("collect gathers runs into a new batch", async () => {
    const { engine, store } = await setup(FLAKY, new MockBackend({ script: flakyScript({ ok: false }) }));
    const { batch, runs } = await engine.createBatch({ name: "B", pipelineId: "p", items: [{ title: "One" }], start: true });
    const solo = await engine.createRun({ pipelineId: "p", title: "Solo", issue: "i" });
    await until(engine, runs[0]!.id, "failed");
    await until(engine, solo.id, "failed");
    const res = await engine.bulk([runs[0]!.id, solo.id], "collect", { name: "To fix" });
    expect(res.batch!.name).toBe("To fix");
    expect(store.runsInBatch(res.batch!.id).map((r) => r.title)).toEqual(["One", "Solo"]);
    expect(store.runsInBatch(batch.id)).toHaveLength(0);
    expect(store.log(runs[0]!.id).at(-1)!.body).toBe('Collected into the batch "To fix" (from "B").');
  });

  test("the bulk endpoint retries on another model and reports what it couldn't do", async () => {
    const state = { ok: false };
    const { engine } = await setup(FLAKY, new MockBackend({ script: flakyScript(state) }));
    const app = createApp(engine, { version: "test", trustAll: true });
    const a = await engine.createRun({ pipelineId: "p", title: "A", issue: "i" });
    await until(engine, a.id, "failed");
    state.ok = true;
    const b = await engine.createRun({ pipelineId: "p", title: "B", issue: "i" });
    await until(engine, b.id, "succeeded");

    const res = await app.request("http://127.0.0.1/api/runs/bulk", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ ids: [a.id, b.id], action: "retry", model: "mock/fast-1" }),
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { done: { id: string }[]; errors: { id: string; title: string; error: string }[] };
    expect(body.done.map((r) => r.id)).toEqual([a.id]);
    expect(body.errors).toEqual([{ id: b.id, title: "B", error: "only failed or cancelled runs can be retried (this one is succeeded)" }]);
    await until(engine, a.id, "succeeded");

    const bad = await app.request("http://127.0.0.1/api/runs/bulk", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ ids: [a.id], action: "explode" }) });
    expect(bad.status).toBeGreaterThanOrEqual(400);
  });
});
