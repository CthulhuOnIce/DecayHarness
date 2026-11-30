import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MockBackend, type MockScript, mockResolveConflicts } from "../src/backends/mock";
import type { MergeJob, MergeStatus, RunStatus } from "../src/core/types";
import { Engine } from "../src/engine/engine";
import { PipelineRepo } from "../src/engine/pipelines";
import { Store } from "../src/engine/store";
import { git } from "../src/engine/workspace";
import { createApp } from "../src/server/app";

const cleanups: (() => void | Promise<void>)[] = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
});

const ID = ["-c", "user.name=t", "-c", "user.email=t@t"];

/** A repo with main and three branches: a, b (both edit line 2 of shared.txt) and c (a new file). */
async function setup(script?: MockScript) {
  const root = mkdtempSync(join(tmpdir(), "gauntlet-merge-"));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  const repo = join(root, "app");
  await Bun.$`mkdir -p ${repo}`.quiet();
  const g = async (...args: string[]) => {
    const r = await git(repo, args);
    if (r.code !== 0) throw new Error(`git ${args.join(" ")}: ${r.err}`);
    return r.out.trim();
  };
  await g("init", "-q", "-b", "main");
  writeFileSync(join(repo, "shared.txt"), "line 1\nline 2\nline 3\n");
  await g("add", ".");
  await g(...ID, "commit", "-q", "-m", "init");
  for (const [branch, file, content] of [
    ["feat-a", "shared.txt", "line 1\nline 2 from A\nline 3\n"],
    ["feat-b", "shared.txt", "line 1\nline 2 from B\nline 3\n"],
    ["feat-c", "c.txt", "new file from C\n"],
  ] as const) {
    await g("checkout", "-q", "-b", branch, "main");
    writeFileSync(join(repo, file), content);
    await g("add", ".");
    await g(...ID, "commit", "-q", "-m", `${branch} change`);
  }
  await g("checkout", "-q", "main");
  const pipelines = new PipelineRepo(join(root, "pipelines"));
  pipelines.write("p", "name: p\nstages:\n  dev: { type: agent, prompt: p, on: { submitted: done } }\n  done: { type: end }\n");
  const prompts: string[] = [];
  const backend = new MockBackend({
    script: async (t) => {
      prompts.push(t.text);
      if (script) return script(t);
      if (t.text.startsWith("# Gauntlet · merge conflict")) return mockResolveConflicts(t);
      await t.hooks.tool(t.runId, "gauntlet_submit", { summary: "ok" });
    },
  });
  const engine = new Engine({ store: new Store(), backend, pipelines, dataDir: join(root, "data"), defaultRepo: repo });
  await engine.start();
  cleanups.push(() => engine.stop());
  return { engine, repo, root, g, prompts };
}

async function until(engine: Engine, id: string, ...status: MergeStatus[]): Promise<MergeJob> {
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    const m = engine.merges.get(id)!.merge;
    if (status.includes(m.status)) return m;
    await Bun.sleep(10);
  }
  throw new Error(`merge stuck in ${engine.merges.get(id)!.merge.status}: ${JSON.stringify(engine.merges.get(id)!.events.slice(-2))}`);
}

async function runUntil(engine: Engine, id: string, ...status: RunStatus[]) {
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    if (status.includes(engine.store.getRun(id)!.status)) return;
    await Bun.sleep(10);
  }
  throw new Error("run stuck");
}

describe("worktree location", () => {
  test("run worktrees live next to the repository", async () => {
    const { engine, root } = await setup();
    const run = await engine.createRun({ pipelineId: "p", title: "Add the thing", issue: "i" });
    expect(run.workspace).toBe(join(root, "app.worktrees", `add-the-thing-${run.id.slice(-6)}`));
    expect(existsSync(run.workspace)).toBe(true);
    await runUntil(engine, run.id, "succeeded");
  });
});

describe("merges", () => {
  test("clean merges, then apply fast-forwards the checked-out target", async () => {
    const { engine, repo, g, root } = await setup();
    const job = await engine.createMerge({ target: "main", branches: [{ branch: "feat-a" }, { branch: "feat-c" }] });
    expect(job.workspace.startsWith(join(root, "app.worktrees"))).toBe(true);
    const done = await until(engine, job.id, "done");
    expect(done.items.map((i) => i.status)).toEqual(["merged", "merged"]);
    // The user's checkout is untouched until apply.
    expect(readFileSync(join(repo, "shared.txt"), "utf8")).toBe("line 1\nline 2\nline 3\n");
    const applied = await engine.merges.apply(job.id);
    expect(applied.status).toBe("applied");
    expect(readFileSync(join(repo, "shared.txt"), "utf8")).toContain("from A");
    expect(existsSync(join(repo, "c.txt"))).toBe(true);
    expect(await g("rev-parse", "main")).toBe(await g("rev-parse", done.branch));
  });

  test("a conflict waits for a human; continue verifies the resolution", async () => {
    const { engine, prompts } = await setup();
    const job = await engine.createMerge({ target: "main", branches: [{ branch: "feat-a" }, { branch: "feat-b" }, { branch: "feat-c" }] });
    const waiting = await until(engine, job.id, "conflict");
    expect(waiting.items.map((i) => i.status)).toEqual(["merged", "conflict", "pending"]);
    expect(waiting.items[1]!.conflicts).toEqual(["shared.txt"]);
    expect(prompts).toHaveLength(0); // no agent unless asked

    await expect(engine.merges.continueManual(job.id)).rejects.toThrow(/still unresolved: shared.txt/);
    writeFileSync(join(waiting.workspace, "shared.txt"), "line 1\nline 2 from A and B\nline 3\n");
    await engine.merges.continueManual(job.id);
    const done = await until(engine, job.id, "done");
    expect(done.items.map((i) => [i.status, i.resolvedBy])).toEqual([
      ["merged", null],
      ["merged", "human"],
      ["merged", null],
    ]);
    expect(readFileSync(join(done.workspace, "shared.txt"), "utf8")).toBe("line 1\nline 2 from A and B\nline 3\n");
  });

  test("the merge agent resolves conflicts with both runs' context", async () => {
    const { engine, repo } = await setup();
    // Runs that produced the branches, so the agent can be told what each was for.
    const store = engine.store;
    for (const [id, branch, title, issue] of [
      ["run_a", "feat-a", "Add A", "Line 2 must mention A."],
      ["run_b", "feat-b", "Add B", "Line 2 must mention B."],
    ] as const) {
      const now = Date.now();
      store.insertRun({ id, pipelineId: "p", pipelineName: "p", pipelineYaml: "", title, issue, status: "succeeded", stage: "done", steps: 1, costUsd: 0, repo, workspace: "", branch, baseCommit: null, error: null, created: now, updated: now, kind: "run", sequenceId: null, phase: null, baseRef: null, meta: null });
      store.appendLog({ runId: id, kind: "submission", stage: "dev", visit: 1, author: "Developer", outcome: "submitted", body: `Implemented ${title}.`, data: null });
    }
    const job = await engine.createMerge({ target: "main", branches: [{ branch: "feat-a" }, { branch: "feat-b" }], autoResolve: true, model: "mock/fast-1" });
    const done = await until(engine, job.id, "done");
    expect(done.items.map((i) => [i.status, i.resolvedBy])).toEqual([
      ["merged", null],
      ["merged", "agent"],
    ]);
    expect(readFileSync(join(done.workspace, "shared.txt"), "utf8")).toBe("line 1\nline 2 from A\nline 2 from B\nline 3\n");
    const events = engine.merges.get(job.id)!.events;
    const prompt = events.find((e) => e.kind === "prompt")!.body;
    expect(prompt).toContain('### `feat-a` · run "Add A"');
    expect(prompt).toContain("**Issue:** Line 2 must mention B.");
    expect(prompt).toContain("**Developer submitted:** Implemented Add B.");
    expect(prompt).toContain("- `shared.txt` (both modified)");
    expect(prompt).toContain("<<<<<<< HEAD");
    expect(events.some((e) => e.title === "Resolved and merged feat-b" && e.body.includes("kept both changes"))).toBe(true);
    expect(done.costUsd).toBeGreaterThan(0);
    expect(done.sessionId).toBeTruthy();
  });

  test("if the agent can't resolve it, the merge waits; skip moves on", async () => {
    let turns = 0;
    const { engine } = await setup(async () => {
      turns++; // does nothing
    });
    const job = await engine.createMerge({ target: "main", branches: [{ branch: "feat-a" }, { branch: "feat-b" }, { branch: "feat-c" }] });
    await until(engine, job.id, "conflict");
    engine.merges.resolveWithAgent(job.id);
    await Bun.sleep(50);
    const back = await until(engine, job.id, "conflict");
    expect(turns).toBe(3);
    expect(back.items[1]!.status).toBe("conflict");
    expect(engine.merges.get(job.id)!.events.some((e) => e.body.includes("still have conflicts"))).toBe(true);
    await engine.merges.skip(job.id);
    const done = await until(engine, job.id, "done");
    expect(done.items.map((i) => i.status)).toEqual(["merged", "skipped", "merged"]);
  });

  test("apply refuses when the target moved or its checkout is dirty", async () => {
    const { engine, repo, g } = await setup();
    const j1 = await engine.createMerge({ target: "main", branches: [{ branch: "feat-c" }] });
    await until(engine, j1.id, "done");
    writeFileSync(join(repo, "shared.txt"), "local edit\n");
    await expect(engine.merges.apply(j1.id)).rejects.toThrow(/uncommitted changes/);
    await g("checkout", "--", "shared.txt");
    writeFileSync(join(repo, "other.txt"), "x");
    await g("add", "other.txt");
    await g(...ID, "commit", "-q", "-m", "main moved");
    await expect(engine.merges.apply(j1.id)).rejects.toThrow(/has moved since this merge started/);

    // A target that isn't checked out is moved with update-ref.
    await g("branch", "release", "main");
    const j2 = await engine.createMerge({ target: "release", branches: [{ branch: "feat-c" }] });
    await until(engine, j2.id, "done");
    await engine.merges.apply(j2.id);
    expect(await g("rev-parse", "release")).toBe(await g("rev-parse", j2.branch));
  });

  test("validation, cancel, delete, and the HTTP API", async () => {
    const { engine, root } = await setup();
    await expect(engine.createMerge({ target: "nope", branches: [{ branch: "feat-a" }] })).rejects.toThrow(/target branch "nope" does not exist/);
    await expect(engine.createMerge({ target: "main", branches: [{ branch: "ghost" }] })).rejects.toThrow(/branch "ghost" does not exist/);

    const app = createApp(engine, { version: "t", trustAll: true });
    const json = { "content-type": "application/json" };
    const cand = (await (await app.request("/api/merges/candidates")).json()) as { current: string; branches: string[] };
    expect(cand.current).toBe("main");
    expect(cand.branches).toEqual(expect.arrayContaining(["feat-a", "feat-b", "feat-c", "main"]));

    const res = await app.request("/api/merges", { method: "POST", headers: json, body: JSON.stringify({ target: "main", branches: [{ branch: "feat-a" }, { branch: "feat-b" }] }) });
    expect(res.status).toBe(201);
    const job = (await res.json()) as MergeJob;
    await until(engine, job.id, "conflict");
    const cancelled = (await (await app.request(`/api/merges/${job.id}/cancel`, { method: "POST", headers: json, body: "{}" })).json()) as MergeJob;
    expect(cancelled.status).toBe("cancelled");
    expect((await git(cancelled.workspace, ["rev-parse", "-q", "--verify", "MERGE_HEAD"])).code).not.toBe(0);
    const del = await app.request(`/api/merges/${job.id}?branch=1`, { method: "DELETE" });
    expect(del.status).toBe(200);
    expect(existsSync(cancelled.workspace)).toBe(false);
    expect((await git(join(root, "app"), ["rev-parse", "-q", "--verify", `refs/heads/${job.branch}`])).code).not.toBe(0);
  });
});

describe("associating runs with branches", () => {
  test("runs match their repository however its path was spelled", async () => {
    const { engine, repo, root, g } = await setup();
    const { symlinkSync, mkdirSync, renameSync } = await import("node:fs");
    // The same repository reached three ways: a symlink, a subfolder, and the real path.
    const link = join(root, "app-link");
    symlinkSync(repo, link);
    mkdirSync(join(repo, "sub"), { recursive: true });
    const viaLink = await engine.createRun({ pipelineId: "p", title: "Via link", issue: "i", repo: link });
    const viaSub = await engine.createRun({ pipelineId: "p", title: "Via subfolder", issue: "i", repo: join(repo, "sub") });
    for (const r of [viaLink, viaSub]) await runUntil(engine, r.id, "succeeded");
    expect(viaLink.repo).toBe(link); // stored as typed, not as the default repo's path

    // Candidates for the default (real) path list both runs and only one repository.
    const cand = await engine.merges.candidates();
    expect(cand.runs.map((r) => r.title).sort()).toEqual(["Via link", "Via subfolder"]);
    expect(cand.repos).toHaveLength(1);

    // Merging by branch alone (no runId) still finds the runs.
    const job = await engine.createMerge({ target: "main", branches: [{ branch: viaLink.branch! }, { branch: viaSub.branch! }] });
    expect(job.items.map((i) => [i.runId, i.title])).toEqual([
      [viaLink.id, "Via link"],
      [viaSub.id, "Via subfolder"],
    ]);

    // A run whose stored repo path no longer exists is matched by its branch.
    renameSync(link, join(root, "gone"));
    const again = await engine.merges.candidates(repo);
    expect(again.runs.map((r) => r.title).sort()).toEqual(["Via link", "Via subfolder"]);
    void g;
  });

  test("a run's Merge button opens that run's repository", async () => {
    const { engine, root } = await setup();
    const other = join(root, "other");
    await Bun.$`mkdir -p ${other} && cd ${other} && git init -q -b trunk && git -c user.name=t -c user.email=t@t commit -q --allow-empty -m init`.quiet();
    const run = await engine.createRun({ pipelineId: "p", title: "Elsewhere", issue: "i", repo: other });
    await runUntil(engine, run.id, "succeeded");
    const cand = await engine.merges.candidates(undefined, run.id);
    expect(cand.repo).toBe(other);
    expect(cand.current).toBe("trunk");
    expect(cand.runs.map((r) => r.id)).toEqual([run.id]);
    // The most recently used repository comes first by default.
    expect((await engine.merges.candidates()).repo).toBe(other);
    expect((await engine.merges.candidates()).repos).toHaveLength(2);
  });
});

test("older merges get their runs linked on startup", async () => {
  const { engine } = await setup();
  const run = await engine.createRun({ pipelineId: "p", title: "Linked later", issue: "i" });
  await runUntil(engine, run.id, "succeeded");
  const job = await engine.createMerge({ target: "main", branches: [{ branch: run.branch! }] });
  await until(engine, job.id, "done");
  // Simulate a merge saved by an older version: no run on the item.
  const m = engine.store.getMerge(job.id)!;
  m.items[0]!.runId = null;
  m.items[0]!.title = m.items[0]!.branch;
  engine.store.saveMerge(m);
  expect(engine.merges.mergedRuns().has(run.id)).toBe(false);
  expect(await engine.merges.relinkRuns()).toBe(1);
  expect(engine.store.getMerge(job.id)!.items[0]).toMatchObject({ runId: run.id, title: "Linked later" });
  expect(engine.merges.mergedRuns().get(run.id)?.mergeId).toBe(job.id);
});
