import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MockBackend, type MockScript } from "../src/backends/mock";
import type { SessionSpec } from "../src/backends/types";
import type { Run, RunStatus } from "../src/core/types";
import { Engine } from "../src/engine/engine";
import { PipelineRepo } from "../src/engine/pipelines";
import { Store } from "../src/engine/store";
import { existsSync, readFileSync } from "node:fs";

const cleanups: (() => void | Promise<void>)[] = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
});

async function setup(yaml: string, backend = new MockBackend()) {
  const root = mkdtempSync(join(tmpdir(), "gauntlet-test-"));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  const repo = join(root, "repo");
  await Bun.$`mkdir -p ${repo} && cd ${repo} && git init -q -b main && git -c user.name=t -c user.email=t@t commit -q --allow-empty -m init`.quiet();
  const pipelines = new PipelineRepo(join(root, "pipelines"));
  pipelines.write("p", yaml);
  const store = new Store();
  const engine = new Engine({ store, backend, pipelines, dataDir: join(root, "data"), articlesDir: join(root, "articles") });
  await engine.start();
  cleanups.push(() => engine.stop());
  return { engine, store, repo, root };
}

async function until(engine: Engine, id: string, ...status: RunStatus[]): Promise<Run> {
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    const run = engine.store.getRun(id)!;
    if (status.includes(run.status)) return run;
    await Bun.sleep(5);
  }
  throw new Error(`run ${id} stuck in ${engine.store.getRun(id)!.status}`);
}

const FULL = `name: Full
stages:
  dev:
    type: agent
    prompt: Build it.
    on: { submitted: tests }
  tests:
    type: command
    run: "exit 0"
    on: { pass: spec, fail: dev }
  spec:
    type: agent
    role: reviewer
    permissions: read_only
    prompt: Review against the spec.
    on: { pass: quality, fail: dev }
  quality:
    type: agent
    role: reviewer
    context: fresh
    prompt: Review quality.
    on: { pass: gate, fail: dev }
  gate:
    type: gate
    on: { pass: done, fail: dev }
  done:
    type: end
`;

describe("engine", () => {
  test("adversarial loop runs to the gate and succeeds when approved", async () => {
    const specs: SessionSpec[] = [];
    const backend = new MockBackend();
    const orig = backend.createSession.bind(backend);
    backend.createSession = async (s) => (specs.push(s), orig(s));
    const { engine, store } = await setup(FULL, backend);

    const run = await engine.createRun({ pipelineId: "p", title: "Add widgets", issue: "We need widgets." });
    expect(run.workspace).toMatch(/add-widgets-\w{6}$/);
    expect(existsSync(join(run.workspace, "bundle.json"))).toBe(true);
    await until(engine, run.id, "waiting");

    const ask = store.openAsks(run.id, "gate")[0]!;
    engine.decideGate(ask.id, true, "Ship it");
    const done = await until(engine, run.id, "succeeded");
    expect(done.stage).toBe("done");

    const d = store.detail(run.id)!;
    const path = d.visits.map((v) => `${v.stage}:${v.outcome}`);
    // Each reviewer fails its first look, which sends the work back to dev.
    expect(path).toEqual([
      "dev:submitted",
      "tests:pass",
      "spec:fail",
      "dev:submitted",
      "tests:pass",
      "spec:pass",
      "quality:fail",
      "dev:submitted",
      "tests:pass",
      "spec:pass",
      "quality:pass",
      "gate:pass",
    ]);
    const kinds = d.log.filter((e) => e.kind !== "transition" && e.kind !== "revision" && e.kind !== "system").map((e) => `${e.kind}:${e.outcome ?? ""}`);
    expect(kinds.slice(0, 4)).toEqual(["issue:", "submission:submitted", "command:pass", "verdict:fail"]);
    expect(kinds.at(-1)).toBe("gate:pass");
    expect(d.sessions.some((s) => s.parentId)).toBe(true); // the mock's sub-agent
    expect(done.costUsd).toBeGreaterThan(0);
  });

  test("persistent vs fresh sessions and permission presets", async () => {
    const specs: SessionSpec[] = [];
    // Reviewers always pass, so the path is linear.
    const script: MockScript = async (t) => {
      const reviewer = t.text.includes("decay_verdict");
      await t.hooks.tool(t.runId, reviewer ? "decay_verdict" : "decay_submit", reviewer ? { verdict: "pass", summary: "ok" } : { summary: "done" });
      return { lastText: "ok" };
    };
    const backend = new MockBackend({ script });
    const orig = backend.createSession.bind(backend);
    backend.createSession = async (s) => (specs.push(s), orig(s));
    const yaml = FULL.replace("type: gate", "type: gate\n    max_visits: 1");
    const { engine, store } = await setup(yaml, backend);
    const run = await engine.createRun({ pipelineId: "p", title: "t", issue: "i" });
    await until(engine, run.id, "waiting");
    engine.decideGate(store.openAsks(run.id, "gate")[0]!.id, false, "One more pass please");
    await until(engine, run.id, "failed"); // second gate visit is exhausted with no route
    const stages = specs.map((s) => s.stage);
    expect(stages.filter((s) => s === "dev")).toHaveLength(1); // persistent across both rounds
    expect(stages.filter((s) => s === "spec")).toHaveLength(1);
    expect(stages.filter((s) => s === "quality")).toHaveLength(2); // fresh each visit
    expect(specs.find((s) => s.stage === "spec")!.permissions.map((p) => p.action)).toEqual(["edit", "shell", "external_directory"]);
    expect(specs.find((s) => s.stage === "dev")!.permissions).toEqual([]);
    const failed = store.getRun(run.id)!;
    expect(failed.error).toContain('produced "exhausted"');
    // The human's gate comment is shown to dev on its second round.
    const devPrompts = store.activity(run.id, { stage: "dev" }).filter((a) => a.kind === "prompt");
    expect(devPrompts[1]!.body).toContain("One more pass please");
    expect(devPrompts[1]!.body).toContain("# Round 2");
  });

  test("worker submissions become revisions of the article", async () => {
    const { engine, store } = await setup(FULL);
    const run = await engine.createRun({ pipelineId: "p", title: "Revise me", issue: "i" });
    await until(engine, run.id, "waiting");
    const revs = store.revisions(run.id);
    // Three dev rounds; the mock adds a source in round 2, so rounds 2 and 3 differ only if the bundle changed.
    expect(revs.length).toBeGreaterThanOrEqual(2);
    expect(revs[0]!.stage).toBe("dev");
    expect(revs[0]!.words).toBeGreaterThan(250);
    const entries = store.log(run.id).filter((e) => e.kind === "revision");
    expect(entries[0]!.body).toContain("Revision 1:");
    expect(entries[1]!.body).toContain('Sources added (1): "City clears vacant buildings"');
    const latest = store.revision(run.id)!;
    expect(latest.bundle).toBe(readFileSync(join(store.getRun(run.id)!.workspace, "bundle.json"), "utf8"));
    expect(latest.images).toContain("## Image 1");
  });

  test("failing command routes back to the worker with the output on the log", async () => {
    let attempt = 0;
    const yaml = FULL.replace('run: "exit 0"', 'run: "echo boom-$DECAY_VISIT; test $DECAY_VISIT -gt 1"');
    const script: MockScript = async (t) => {
      attempt++;
      const reviewer = t.text.includes("decay_verdict");
      await t.hooks.tool(t.runId, reviewer ? "decay_verdict" : "decay_submit", reviewer ? { verdict: "pass", summary: "ok" } : { summary: `try ${attempt}` });
    };
    const { engine, store } = await setup(yaml, new MockBackend({ script }));
    const run = await engine.createRun({ pipelineId: "p", title: "t", issue: "i" });
    await until(engine, run.id, "waiting");
    const cmds = store.log(run.id).filter((e) => e.kind === "command");
    expect(cmds.map((c) => c.outcome)).toEqual(["fail", "pass"]);
    expect(cmds[0]!.body).toContain("boom-1");
    const devPrompts = store.activity(run.id, { stage: "dev" }).filter((a) => a.kind === "prompt");
    expect(devPrompts[1]!.body).toContain("boom-1");
  });

  test("max_visits routes to exhausted", async () => {
    const yaml = `name: cap
stages:
  dev: { type: agent, prompt: p, on: { submitted: rev } }
  rev: { type: agent, role: reviewer, prompt: p, max_visits: 2, on: { fail: dev, pass: ok, exhausted: escalate } }
  ok: { type: end }
  escalate: { type: end, status: failure }
`;
    const script: MockScript = async (t) => {
      const reviewer = t.text.includes("decay_verdict");
      await t.hooks.tool(t.runId, reviewer ? "decay_verdict" : "decay_submit", reviewer ? { verdict: "fail", summary: "no", findings: ["bad"] } : { summary: "s" });
    };
    const { engine, store } = await setup(yaml, new MockBackend({ script }));
    const run = await engine.createRun({ pipelineId: "p", title: "t", issue: "i" });
    const done = await until(engine, run.id, "failed");
    expect(done.stage).toBe("escalate");
    const verdicts = store.log(run.id).filter((e) => e.kind === "verdict");
    expect(verdicts).toHaveLength(2);
    expect(verdicts[0]!.data!.findings).toEqual([{ severity: "major", issue: "bad" }]);
  });

  test("no step limit unless the pipeline sets one: a long run isn't cut short", async () => {
    const yaml = `name: long
stages:
  a: { type: command, run: "true", max_visits: 40, on: { pass: b, fail: b, exhausted: ok } }
  b: { type: command, run: "true", on: { pass: a, fail: a } }
  ok: { type: end }
`;
    const { engine } = await setup(yaml);
    const run = await engine.createRun({ pipelineId: "p", title: "t", issue: "i" });
    const done = await until(engine, run.id, "succeeded", "failed");
    expect(done.error ?? null).toBeNull();
    expect(done.status).toBe("succeeded");
    expect(done.steps).toBeGreaterThan(60);
  }, 60000);

  test("a step limit the pipeline sets still stops it, and says Retry carries on", async () => {
    const yaml = `name: short
limits: { max_steps: 5 }
stages:
  a: { type: command, run: "true", on: { pass: b, fail: b } }
  b: { type: command, run: "true", on: { pass: a, fail: a } }
`;
    const { engine } = await setup(yaml);
    const run = await engine.createRun({ pipelineId: "p", title: "t", issue: "i" });
    const done = await until(engine, run.id, "failed");
    expect(done.error).toBe("this pipeline's step limit (5, set in limits.max_steps) was reached; Retry carries on from here");
  });

  test("agent that never calls its tool is nudged, then errors", async () => {
    const yaml = `name: lazy
stages:
  dev: { type: agent, prompt: p, nudges: 2, on: { submitted: done, error: sad } }
  done: { type: end }
  sad: { type: end, status: failure }
`;
    const texts: string[] = [];
    const script: MockScript = async (t) => {
      texts.push(t.text);
      return { lastText: "I think I'm done" };
    };
    const { engine, store } = await setup(yaml, new MockBackend({ script }));
    const run = await engine.createRun({ pipelineId: "p", title: "t", issue: "i" });
    const done = await until(engine, run.id, "failed");
    expect(done.stage).toBe("sad");
    expect(texts).toHaveLength(3);
    expect(texts[1]).toContain("reminder 1 of 2");
    expect(store.log(run.id).some((e) => e.body.includes("Went idle 3 times"))).toBe(true);
  });

  test("tools validate role and verdicts", async () => {
    const yaml = `name: v
stages:
  rev: { type: agent, role: reviewer, prompt: p, verdicts: [pass, fail, needs_docs], on: { pass: done, fail: done, needs_docs: done } }
  done: { type: end }
`;
    const replies: string[] = [];
    const script: MockScript = async (t) => {
      replies.push(await t.hooks.tool(t.runId, "decay_submit", { summary: "x" }));
      replies.push(await t.hooks.tool(t.runId, "decay_verdict", { verdict: "maybe", summary: "x" }));
      replies.push(await t.hooks.tool(t.runId, "decay_verdict", { verdict: "NEEDS_DOCS", summary: "docs missing" }));
      replies.push(await t.hooks.tool(t.runId, "decay_verdict", { verdict: "pass", summary: "again" }));
    };
    const { engine, store } = await setup(yaml, new MockBackend({ script }));
    const run = await engine.createRun({ pipelineId: "p", title: "t", issue: "i" });
    await until(engine, run.id, "succeeded");
    expect(replies[0]).toContain("finish with decay_verdict");
    expect(replies[1]).toContain("must be one of: pass, fail, needs_docs");
    expect(replies[2]).toContain('"needs_docs" recorded');
    expect(replies[3]).toContain("Already recorded");
    expect(store.detail(run.id)!.visits[0]!.outcome).toBe("needs_docs");
  });

  test("hard pause interrupts the stage; resume re-runs it in the same session", async () => {
    let calls = 0;
    const sessions: string[] = [];
    const script: MockScript = async (t) => {
      calls++;
      sessions.push(t.sessionId);
      if (calls === 1) await Bun.sleep(5_000); // interrupted by the pause
      await t.hooks.tool(t.runId, "decay_submit", { summary: "done" });
    };
    const yaml = `name: p
stages:
  dev: { type: agent, prompt: p, on: { submitted: done } }
  done: { type: end }
`;
    const { engine, store } = await setup(yaml, new MockBackend({ script }));
    const run = await engine.createRun({ pipelineId: "p", title: "t", issue: "i" });
    await Bun.sleep(50);
    engine.pause(run.id, true);
    await until(engine, run.id, "paused");
    await Bun.sleep(20);
    expect(store.detail(run.id)!.visits).toHaveLength(0);
    engine.resume(run.id);
    await until(engine, run.id, "succeeded");
    expect(sessions).toHaveLength(2);
    expect(sessions[0]).toBe(sessions[1]!);
    expect(store.detail(run.id)!.visits.map((v) => v.n)).toEqual([1]);
  });

  test("human can force an outcome and cancel", async () => {
    const script: MockScript = async () => {
      await Bun.sleep(5_000);
    };
    const yaml = `name: p
stages:
  dev: { type: agent, prompt: p, on: { submitted: wait } }
  wait: { type: command, run: "sleep 5", on: { pass: done, fail: done } }
  done: { type: end }
`;
    const { engine, store } = await setup(yaml, new MockBackend({ script }));
    const run = await engine.createRun({ pipelineId: "p", title: "t", issue: "i" });
    await Bun.sleep(50);
    engine.force(run.id, "submitted", "Good enough, moving on");
    await Bun.sleep(150);
    expect(store.getRun(run.id)!.stage).toBe("wait");
    engine.force(run.id, "fail", "Skip the slow command");
    await until(engine, run.id, "succeeded");
    expect(store.log(run.id).filter((e) => e.kind === "comment").map((e) => e.outcome)).toEqual(["submitted", "fail"]);

    const run2 = await engine.createRun({ pipelineId: "p", title: "t2", issue: "i" });
    await Bun.sleep(30);
    const c = await engine.cancel(run2.id);
    expect(c.status).toBe("cancelled");
  });

  test("restart pauses runs that were in flight", async () => {
    const { engine, store, root } = await setup(FULL, new MockBackend({ script: () => Bun.sleep(5000) }));
    const run = await engine.createRun({ pipelineId: "p", title: "t", issue: "i" });
    await Bun.sleep(30);
    // Simulate a crash: a second engine opens the same store.
    const engine2 = new Engine({ store, backend: new MockBackend(), pipelines: new PipelineRepo(join(root, "pipelines")), dataDir: join(root, "data") });
    await engine2.start();
    expect(store.getRun(run.id)!.status).toBe("paused");
    expect(store.log(run.id).at(-1)!.body).toContain("DecayHarness restarted");
    await engine2.stop();
  });

  test("invalid pipelines are refused", async () => {
    const { engine } = await setup(FULL);
    writeFileSync(join(engine.pipelines.dir, "bad.yaml"), "name: x\nstages:\n  a: { type: agent }\n");
    await expect(engine.createRun({ pipelineId: "bad", title: "t", issue: "i" })).rejects.toThrow(/pipeline has errors: missing required field "prompt" \(line 3\)/);
  });
});

describe("reset_on_exhausted", () => {
  const loop = (reset: boolean) => `name: Loop
stages:
  dev:
    type: agent
    prompt: Build it.
    on: { submitted: tests }
  tests:
    type: command
    run: "exit 1"
    max_visits: 2
    reset_on_exhausted: ${reset}
    on: { pass: done, fail: dev, exhausted: approve }
  approve:
    type: gate
    on: { pass: done, fail: dev }
  done: { type: end }
`;

  async function twoRounds(reset: boolean) {
    const { engine, store } = await setup(loop(reset));
    const run = await engine.createRun({ pipelineId: "p", title: "t", issue: "i" });
    await until(engine, run.id, "waiting");
    expect(store.visits(run.id).filter((v) => v.stage === "tests")).toHaveLength(2);
    // The human sends it back for another try.
    const first = store.openAsks(run.id, "gate")[0]!.id;
    engine.decideGate(first, false, "Try again");
    const second = () => store.openAsks(run.id, "gate").find((a) => a.id !== first);
    for (let i = 0; i < 2000 && !second(); i++) await Bun.sleep(5);
    expect(second()).toBeDefined();
    return { engine, store, run: engine.store.getRun(run.id)! };
  }

  test("without it, work sent back is exhausted on arrival", async () => {
    const { store, run } = await twoRounds(false);
    expect(store.visits(run.id).filter((v) => v.stage === "tests")).toHaveLength(2);
    expect(run.meta?.visitBase).toBeUndefined();
  });

  test("with it, the stage gets a fresh budget after it was exhausted", async () => {
    const { store, run } = await twoRounds(true);
    expect(store.visits(run.id).filter((v) => v.stage === "tests")).toHaveLength(4);
    expect(run.meta?.visitBase).toEqual({ tests: 4 });
    expect(store.log(run.id).filter((e) => e.outcome === "exhausted" && e.kind === "system").map((e) => e.body)[0]).toContain("count starts over");
  });
});
