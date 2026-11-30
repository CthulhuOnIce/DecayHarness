import { afterEach, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MockBackend, type MockScript } from "../src/backends/mock";
import type { RunStatus } from "../src/core/types";
import { Engine } from "../src/engine/engine";
import { PipelineRepo } from "../src/engine/pipelines";
import { Store } from "../src/engine/store";
import { git } from "../src/engine/workspace";

const cleanups: (() => void | Promise<void>)[] = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
});

const ID = ["-c", "user.name=t", "-c", "user.email=t@t"];
const MERGE_YAML = readFileSync(join(import.meta.dir, "../pipelines/merge.yaml"), "utf8");
const WORK = `name: work
stages:
  dev: { type: agent, prompt: p, on: { submitted: done } }
  done: { type: end }
`;

/** Repo with main + branches feat-a/feat-b (both edit line 2 of shared.txt) and feat-c (new file). */
async function setup(script?: MockScript) {
  const root = mkdtempSync(join(tmpdir(), "gauntlet-mergerun-"));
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
  pipelines.write("merge", MERGE_YAML);
  pipelines.write("work", WORK);
  const engine = new Engine({ store: new Store(), backend: new MockBackend(script ? { script } : {}), pipelines, dataDir: join(root, "data"), defaultRepo: repo });
  await engine.start();
  cleanups.push(() => engine.stop());
  return { engine, repo, root, g };
}

async function until(engine: Engine, id: string, ...status: RunStatus[]) {
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    const r = engine.store.getRun(id)!;
    if (status.includes(r.status)) return r;
    await Bun.sleep(10);
  }
  throw new Error(`run stuck in ${engine.store.getRun(id)!.status}: ${engine.store.log(id).slice(-2).map((e) => e.body).join(" | ")}`);
}

describe("deferred runs", () => {
  test("a queued run has no worktree until it starts, then branches from the base as it is then", async () => {
    const { engine, g } = await setup();
    const run = await engine.createRun({ pipelineId: "work", title: "Later", issue: "i", deferred: true, baseRef: "main" });
    expect(run.status).toBe("queued");
    expect(run.workspace).toBe("");
    expect(run.branch).toBeNull();
    expect(() => engine.resume(run.id)).toThrow(/hasn't started/);
    // main moves on after the run was queued
    await g("merge", "--no-ff", "--no-edit", "-q", "feat-c");
    const head = await g("rev-parse", "main");
    const started = await engine.startRun(run.id);
    expect(started.status).toBe("running");
    expect(started.baseCommit).toBe(head);
    expect(existsSync(join(started.workspace, "c.txt"))).toBe(true);
    await until(engine, run.id, "succeeded");
    await expect(engine.startRun(run.id)).rejects.toThrow(/not queued/);
  });
});

describe("merge runs", () => {
  test("merge in the repository, resolve conflicts, verify, record a rollback point", async () => {
    const { engine, repo, g } = await setup();
    const before = await g("rev-parse", "main");
    const run = await engine.createMergeRun({ target: "main", branches: [{ branch: "feat-a" }, { branch: "feat-b" }, { branch: "feat-c" }] });
    expect(run.kind).toBe("merge");
    expect(run.issue).toContain("1. `feat-a`");
    const done = await until(engine, run.id, "succeeded", "failed");
    expect(done.status).toBe("succeeded");
    expect(done.workspace).toBe(repo); // in the repository, not a worktree
    expect(done.meta!.merge).toMatchObject({ target: "main", rollback: before, merged: ["feat-a", "feat-b", "feat-c"], missing: [] });
    expect(readFileSync(join(repo, "shared.txt"), "utf8")).toBe("line 1\nline 2 from A\nline 2 from B\nline 3\n");
    expect(existsSync(join(repo, "c.txt"))).toBe(true);
    const log = engine.store.log(run.id).map((e) => e.body).join("\n");
    expect(log).toContain(`git reset --hard ${before.slice(0, 10)}`);
    expect(log).toContain("Verified: all 3 branches are merged into `main`.");
    // The merge pipeline's stages all ran: merger, check, reviewer.
    expect(engine.store.detail(run.id)!.visits.map((v) => `${v.stage}:${v.outcome}`)).toEqual(["merge:submitted", "check:pass", "review:fail", "merge:submitted", "check:pass", "review:pass"]);
  });

  test("wrong branch + uncommitted changes: asks, suggests stash and switch", async () => {
    const { engine, repo, g } = await setup();
    await g("checkout", "-q", "feat-c");
    writeFileSync(join(repo, "c.txt"), "local edit\n");
    const run = await engine.createMergeRun({ target: "main", branches: [{ branch: "feat-a" }] });
    await until(engine, run.id, "waiting");
    const ask = engine.store.openAsks(run.id, "workspace")[0]!;
    expect(ask.body).toContain("it is on **feat-c**, not `main`");
    expect(ask.body).toContain("uncommitted changes in 1 file (`c.txt`)");
    expect(ask.data).toMatchObject({ current: "feat-c", target: "main", suggested: "stash" });
    expect(engine.store.detail(run.id)!.visits).toHaveLength(0); // nothing ran yet

    // "check again" without fixing anything: still waiting, same question.
    engine.answerWorkspace(ask.id, "recheck");
    await Bun.sleep(100);
    expect(engine.store.getRun(run.id)!.status).toBe("waiting");
    const again = engine.store.openAsks(run.id, "workspace")[0]!;
    engine.answerWorkspace(again.id, "stash");
    const done = await until(engine, run.id, "succeeded", "failed");
    expect(done.status).toBe("succeeded");
    expect(await g("symbolic-ref", "--short", "HEAD")).toBe("main");
    expect(await g("stash", "list")).toContain("gauntlet: before merging into main");
  });

  test("cancel from the repository check, and an incomplete merge fails verification", async () => {
    const { engine, g } = await setup(async (t) => {
      // A merger that claims success without merging anything.
      await t.hooks.tool(t.runId, t.text.includes("gauntlet_verdict") ? "gauntlet_verdict" : "gauntlet_submit", t.text.includes("gauntlet_verdict") ? { verdict: "pass", summary: "ok" } : { summary: "done" });
    });
    await g("checkout", "-q", "feat-c");
    const r1 = await engine.createMergeRun({ target: "main", branches: [{ branch: "feat-a" }] });
    await until(engine, r1.id, "waiting");
    engine.answerWorkspace(engine.store.openAsks(r1.id, "workspace")[0]!.id, "cancel");
    expect((await until(engine, r1.id, "cancelled")).status).toBe("cancelled");

    await g("checkout", "-q", "main");
    const r2 = await engine.createMergeRun({ target: "main", branches: [{ branch: "feat-a" }, { branch: "feat-c" }] });
    const failed = await until(engine, r2.id, "failed", "succeeded");
    expect(failed.status).toBe("failed");
    expect(failed.error).toContain("not merged into main: feat-a, feat-c");
  });

  test("push upstream, and fall back to a new branch when the target is protected", async () => {
    const { engine, repo, root, g } = await setup();
    const remote = join(root, "remote.git");
    await Bun.$`git init -q --bare ${remote}`.quiet();
    await g("remote", "add", "origin", remote);
    await g("push", "-q", "origin", "main");

    const ok = await engine.createMergeRun({ target: "main", branches: [{ branch: "feat-c" }], push: "upstream" });
    const done = await until(engine, ok.id, "succeeded", "failed");
    expect(done.meta!.merge!.pushed).toMatchObject({ ok: true, remote: "origin", branch: "main", fallback: false });
    expect((await git(remote, ["rev-parse", "main"])).out.trim()).toBe(await g("rev-parse", "main"));

    // Now protect main on the remote, like a forge does.
    const hook = join(remote, "hooks", "pre-receive");
    writeFileSync(hook, '#!/bin/sh\nwhile read old new ref; do\n  [ "$ref" = "refs/heads/main" ] && { echo "main is a protected branch" >&2; exit 1; }\ndone\nexit 0\n');
    chmodSync(hook, 0o755);
    const prot = await engine.createMergeRun({ target: "main", branches: [{ branch: "feat-a" }], push: "upstream" });
    const done2 = await until(engine, prot.id, "succeeded", "failed");
    const pushed = done2.meta!.merge!.pushed!;
    expect(pushed).toMatchObject({ ok: true, remote: "origin", fallback: true });
    expect(pushed.branch).toMatch(/^gauntlet\/merged-main-/);
    expect(pushed.message).toContain("protected");
    expect((await git(remote, ["rev-parse", pushed.branch!])).out.trim()).toBe(await g("rev-parse", "main"));
    expect((await git(remote, ["rev-parse", "main"])).out.trim()).not.toBe(await g("rev-parse", "main"));
  });

  test("merge runs link their branches' runs, and those runs count as merged", async () => {
    const { engine, g } = await setup();
    const work = await engine.createRun({ pipelineId: "work", title: "Feature X", issue: "Add X", baseRef: "main" });
    await until(engine, work.id, "succeeded");
    const run = await engine.createMergeRun({ target: "main", branches: [{ branch: work.branch! }] });
    expect(run.meta!.merge!.branches).toEqual([{ branch: work.branch!, runId: work.id, title: "Feature X" }]);
    expect(run.issue).toContain('### `' + work.branch + '` · "Feature X"');
    expect(run.issue).toContain("**Issue:** Add X");
    await until(engine, run.id, "succeeded");
    expect(engine.mergedRuns().get(work.id)).toMatchObject({ mergeId: run.id, target: "main", applied: true, via: "run" });
    await expect(engine.createMergeRun({ target: "main", branches: [{ branch: "feat-a" }], pipelineId: "nope" })).rejects.toThrow(/no "nope" pipeline/);
    void g;
  });
});
