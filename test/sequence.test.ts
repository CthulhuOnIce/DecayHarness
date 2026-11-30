import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MockBackend, type MockScript, defaultScript } from "../src/backends/mock";
import type { SequenceStatus } from "../src/core/types";
import { Engine } from "../src/engine/engine";
import { PipelineRepo } from "../src/engine/pipelines";
import { Store } from "../src/engine/store";
import { git } from "../src/engine/workspace";

const cleanups: (() => void | Promise<void>)[] = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
});

const MERGE_YAML = readFileSync(join(import.meta.dir, "../pipelines/merge.yaml"), "utf8");
const WORK = `name: work
stages:
  dev: { type: agent, prompt: p, on: { submitted: done } }
  done: { type: end }
`;
const BROKEN_MERGE = `name: broken merge
stages:
  merge: { type: agent, prompt: Pretend to merge., on: { submitted: done } }
  done: { type: end }
`;

/** What each work run saw in its worktree when it started. */
type Seen = Record<string, string[]>;

async function setup(opts: { fail?: (title: string, attempt: number) => boolean } = {}) {
  const root = mkdtempSync(join(tmpdir(), "gauntlet-seq-"));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  const repo = join(root, "app");
  await Bun.$`mkdir -p ${repo} && cd ${repo} && git init -q -b main && printf 'start\n' > shared.txt && git add . && git -c user.name=t -c user.email=t@t commit -q -m init`.quiet();
  const pipelines = new PipelineRepo(join(root, "pipelines"));
  pipelines.write("merge", MERGE_YAML);
  pipelines.write("merge-broken", BROKEN_MERGE);
  pipelines.write("work", WORK);
  const seen: Seen = {};
  const attempts: Record<string, number> = {};
  const fallback = defaultScript(0);
  const script: MockScript = async (t) => {
    // Merge runs (merger, check, reviewer) use the stock mock behaviour.
    if (t.text.includes("gauntlet:merge-task") || !t.text.includes("# Gauntlet · work")) {
      if (t.text.includes("Pretend to merge")) return void (await t.hooks.tool(t.runId, "gauntlet_submit", { summary: "merged (not really)" }));
      return fallback(t);
    }
    const title = /\*\*(.+?)\*\*/.exec(t.text.split("## The issue")[1] ?? "")?.[1] ?? t.runId;
    attempts[title] = (attempts[title] ?? 0) + 1;
    seen[title] = [...new Bun.Glob("*.txt").scanSync(t.directory)].sort();
    if (opts.fail?.(title, attempts[title]!)) throw new Error(`${title} blew up`);
    const slug = title.toLowerCase().replace(/[^a-z0-9]+/g, "-");
    writeFileSync(join(t.directory, `${slug}.txt`), `${title}\n`);
    writeFileSync(join(t.directory, "shared.txt"), readFileSync(join(t.directory, "shared.txt"), "utf8") + `${title} was here\n`);
    await t.hooks.tool(t.runId, "gauntlet_submit", { summary: `did ${title}` });
  };
  const engine = new Engine({ store: new Store(), backend: new MockBackend({ script }), pipelines, dataDir: join(root, "data"), defaultRepo: repo });
  await engine.start();
  cleanups.push(() => engine.stop());
  const g = async (...args: string[]) => (await git(repo, args)).out.trim();
  return { engine, repo, seen, attempts, g };
}

async function until(engine: Engine, id: string, ...status: SequenceStatus[]) {
  const deadline = Date.now() + 20_000;
  while (Date.now() < deadline) {
    const s = engine.sequences.get(id)!.sequence;
    if (status.includes(s.status)) return engine.sequences.get(id)!;
    await Bun.sleep(20);
  }
  const d = engine.sequences.get(id)!;
  throw new Error(`sequence stuck in ${d.sequence.status}: ${JSON.stringify(d.sequence.phases)} runs=${d.runs.map((r) => `${r.title}:${r.status}`).join(",")}`);
}

describe("sequences", () => {
  test("phase by phase: later phases start from the merged result of earlier ones", async () => {
    const { engine, repo, seen, g } = await setup();
    const seq = engine.sequences.create({ name: "Webhooks v2", target: "main", phases: ["Foundations", "Features"] });
    const a1 = await engine.sequences.addRun(seq.id, 0, { pipelineId: "work", title: "Retry logic", issue: "x" });
    const a2 = await engine.sequences.addRun(seq.id, 0, { pipelineId: "work", title: "Timeouts", issue: "x" });
    const b1 = await engine.sequences.addRun(seq.id, 1, { pipelineId: "work", title: "Dashboard", issue: "x" });
    for (const r of [a1, a2, b1]) {
      expect(r.status).toBe("queued");
      expect(r.workspace).toBe("");
    }

    await engine.sequences.start(seq.id);
    const d = await until(engine, seq.id, "done", "blocked");
    expect(d.sequence.status).toBe("done");
    expect(d.sequence.phases.map((p) => p.status)).toEqual(["merged", "merged"]);

    // Phase A's runs started from the original main and saw only shared.txt.
    expect(seen["Retry logic"]).toEqual(["shared.txt"]);
    expect(seen["Timeouts"]).toEqual(["shared.txt"]);
    // Phase B's worktree was created after phase A merged, so it already has A's work.
    expect(seen["Dashboard"]).toEqual(["retry-logic.txt", "shared.txt", "timeouts.txt"]);
    const runs = (id: string) => engine.store.getRun(id)!;
    const mergeA = runs(d.sequence.phases[0]!.mergeRunId!);
    expect(mergeA.kind).toBe("merge");
    expect(mergeA.meta!.merge!.merged!.sort()).toEqual([runs(a1.id).branch!, runs(a2.id).branch!].sort());
    expect((await git(repo, ["merge-base", "--is-ancestor", mergeA.meta!.merge!.merged![0]!, runs(b1.id).baseCommit!])).code).toBe(0);

    // main ends with everyone's work; the parallel edits to shared.txt were reconciled.
    for (const f of ["retry-logic.txt", "timeouts.txt", "dashboard.txt"]) expect(existsSync(join(repo, f))).toBe(true);
    const shared = readFileSync(join(repo, "shared.txt"), "utf8");
    for (const who of ["Retry logic", "Timeouts", "Dashboard"]) expect(shared).toContain(`${who} was here`);
    expect(shared).not.toMatch(/^<{7}|^>{7}/m);
    expect(await g("symbolic-ref", "--short", "HEAD")).toBe("main");
    // Every work run counts as merged.
    for (const r of [a1, a2, b1]) expect(engine.mergedRuns().get(r.id)?.applied).toBe(true);
  });

  test("a failed run blocks the phase; skip leaves it out, re-run replaces it", async () => {
    const { engine, attempts } = await setup({ fail: (title, n) => title === "Flaky" && n === 1 || title === "Doomed" });
    const seq = engine.sequences.create({ name: "s", target: "main", phases: ["One", "Two"] });
    await engine.sequences.addRun(seq.id, 0, { pipelineId: "work", title: "Fine", issue: "x" });
    const flaky = await engine.sequences.addRun(seq.id, 0, { pipelineId: "work", title: "Flaky", issue: "x" });
    const doomed = await engine.sequences.addRun(seq.id, 1, { pipelineId: "work", title: "Doomed", issue: "x" });
    await engine.sequences.addRun(seq.id, 1, { pipelineId: "work", title: "Solid", issue: "x" });
    await engine.sequences.start(seq.id);

    let d = await until(engine, seq.id, "blocked");
    expect(d.sequence.current).toBe(0);
    expect(d.sequence.phases[0]!.note).toContain('"Flaky" failed');
    const rerun = await engine.sequences.rerunRun(seq.id, flaky.id);
    expect(rerun.status).toBe("running");
    expect(rerun.phase).toBe(0);

    d = await until(engine, seq.id, "blocked", "done");
    expect(d.sequence.current).toBe(1); // phase one merged; now phase two is blocked on Doomed
    expect(d.sequence.phases[0]!.status).toBe("merged");
    expect(d.sequence.phases[1]!.note).toContain('"Doomed" failed');
    await engine.sequences.skipRun(seq.id, doomed.id);
    d = await until(engine, seq.id, "done", "blocked");
    expect(d.sequence.status).toBe("done");
    expect(attempts["Flaky"]).toBe(2);
    const mergeTwo = engine.store.getRun(d.sequence.phases[1]!.mergeRunId!)!;
    expect(mergeTwo.meta!.merge!.branches.map((b) => b.title)).toEqual(["Solid"]);
  });

  test("a failed merge blocks; fix the merge pipeline and retry", async () => {
    const { engine } = await setup();
    const seq = engine.sequences.create({ name: "s", target: "main", phases: ["Only"], mergePipelineId: "merge-broken" });
    await engine.sequences.addRun(seq.id, 0, { pipelineId: "work", title: "Thing", issue: "x" });
    await engine.sequences.start(seq.id);
    let d = await until(engine, seq.id, "blocked");
    expect(d.sequence.phases[0]!.note).toContain("The merge run failed");
    expect(d.sequence.phases[0]!.note).toContain("merge incomplete");
    engine.sequences.update(seq.id, { mergePipelineId: "merge" });
    await engine.sequences.retryMerge(seq.id);
    d = await until(engine, seq.id, "done", "blocked");
    expect(d.sequence.status).toBe("done");
    expect(d.runs.filter((r) => r.kind === "merge").map((r) => r.status)).toEqual(["succeeded", "failed"]); // newest first
  });

  test("guard rails: moving, adding, removing, pausing", async () => {
    const { engine } = await setup();
    const seq = engine.sequences.create({ name: "s", target: "main", phases: ["A", "B"] });
    const r = await engine.sequences.addRun(seq.id, 0, { pipelineId: "work", title: "Mover", issue: "x" });
    expect(engine.sequences.moveRun(seq.id, r.id, 1).phase).toBe(1);
    expect(() => engine.sequences.removePhase(seq.id, 1)).toThrow(/move or delete the phase's runs first/);
    engine.sequences.addPhase(seq.id, "C");
    expect(engine.sequences.removePhase(seq.id, 2).phases.map((p) => p.name)).toEqual(["A", "B"]);
    expect(() => engine.sequences.update(seq.id, { target: "other" })).not.toThrow();
    engine.sequences.update(seq.id, { target: "main" });
    expect(() => engine.sequences.pause(seq.id)).toThrow(/the sequence is draft/);
    await expect(engine.sequences.start("nope")).rejects.toThrow(/not found/);
  });
});
