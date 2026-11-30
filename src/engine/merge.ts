/**
 * Merging the branches of parallel runs, with an agent for conflicts.
 *
 * Not a pipeline stage: a merge job takes branches (usually from finished
 * runs), merges them one at a time into an integration branch in its own
 * worktree, and stops on a conflict. A human can then resolve it by hand,
 * skip the branch, or hand it to the merge agent: an OpenCode session that
 * gets both sides' run context (issue, plan, submissions) and the conflicts.
 * Gauntlet only commits once git reports no unmerged paths and no conflict
 * markers remain. "Apply" fast-forwards the target branch to the result.
 */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { AgentBackend, BackendHooks } from "../backends/types";
import type { MergeCandidates, MergeEvent, MergeItem, MergeJob, Run, RunMerge, ServerEvent } from "../core/types";
import type { Bus } from "./bus";
import type { SettingsStore } from "./settings";
import type { Store } from "./store";
import { git, isGitRepo, localBranches, removeWorktree, repoIdentity, slugify, truncateMiddle, worktreeName, worktreesRoot } from "./workspace";

const AGENT_ATTEMPTS = 3;
const MAX_CONFLICT_DIFF = 40_000;
const IDENTITY = ["-c", "user.name=Gauntlet", "-c", "user.email=gauntlet@localhost"];

export interface MergeDeps {
  store: Store;
  backend: AgentBackend;
  bus: Bus<ServerEvent>;
  settings: SettingsStore;
  defaultRepo?: string;
  /** Tell the engine a session belongs to this merge (routes its events here). */
  claimSession: (sessionId: string, mergeId: string) => void;
}

export interface CreateMerge {
  repo?: string;
  target: string;
  branches: { branch: string; runId?: string | null }[];
  autoResolve?: boolean;
  model?: string;
  variant?: string;
}

const MARKER = /^(<{7}|>{7})(\s|$)/m;

export class MergeManager {
  private active = new Map<string, AbortController>();
  private ids = new Set<string>();
  /** Latest reported cost per session (each reports its own running total). */
  private costs = new Map<string, Map<string, number>>();

  constructor(private d: MergeDeps) {
    for (const m of d.store.listMerges(1000)) this.ids.add(m.id);
  }

  owns(id: string): boolean {
    return this.ids.has(id);
  }

  list(): MergeJob[] {
    return this.d.store.listMerges();
  }

  /** Runs whose branch was merged by a finished merge job (applied ones win). */
  mergedRuns(): Map<string, RunMerge> {
    const out = new Map<string, RunMerge>();
    for (const m of this.d.store.listMerges(1000)) {
      if (m.status !== "applied" && m.status !== "done") continue;
      for (const i of m.items) {
        if (!i.runId || (i.status !== "merged" && i.status !== "up-to-date")) continue;
        const prev = out.get(i.runId);
        const next: RunMerge = { mergeId: m.id, target: m.target, applied: m.status === "applied", when: m.updated, via: "legacy" };
        if (!prev || (next.applied && !prev.applied) || (next.applied === prev.applied && next.when > prev.when)) out.set(i.runId, next);
      }
    }
    return out;
  }

  get(id: string): { merge: MergeJob; events: MergeEvent[] } | undefined {
    const merge = this.d.store.getMerge(id);
    return merge ? { merge, events: this.d.store.mergeEvents(id) } : undefined;
  }

  /**
   * Link merge items that were saved without their run (merges made before run
   * matching understood every spelling of a repository path).
   */
  async relinkRuns(): Promise<number> {
    let fixed = 0;
    const runs = this.d.store.listRuns(1000);
    for (const m of this.d.store.listMerges(1000)) {
      const missing = m.items.filter((i) => !i.runId);
      if (!missing.length || !existsSync(m.repo)) continue;
      const found = await this.runsIn(m.repo, missing.map((i) => i.branch), runs);
      let changed = false;
      for (const i of missing) {
        const run = found.find((r) => r.branch === i.branch);
        if (!run) continue;
        i.runId = run.id;
        if (i.title === i.branch) i.title = run.title;
        changed = true;
        fixed++;
      }
      if (changed) this.save(m);
    }
    return fixed;
  }

  /** After a restart: nothing is running any more, so anything mid-flight waits for a human. */
  recover() {
    for (const m of this.d.store.listMerges(1000)) {
      if (m.sessionId) this.d.claimSession(m.sessionId, m.id);
      if (m.status === "running" || m.status === "resolving") {
        const item = m.items.find((i) => i.status === "resolving" || i.status === "conflict");
        if (item) item.status = "conflict";
        m.status = item ? "conflict" : "running";
        this.save(m);
        this.event(m.id, "system", "Gauntlet restarted during this merge.", item ? "Resolve the conflict or start the agent again." : "Continuing.");
        if (!item) this.launch(m.id);
      }
    }
  }

  /**
   * Repositories Gauntlet knows (one path per actual repository, most recently
   * used first), and for the chosen one its branches and the runs that made them.
   * `runId` picks that run's repository.
   */
  async candidates(repoArg?: string, runId?: string): Promise<MergeCandidates> {
    const runs = this.d.store.listRuns(500); // newest first
    const ids = await this.identities([...runs.map((r) => r.repo), ...(this.d.defaultRepo ? [this.d.defaultRepo] : [])]);
    const byIdentity = new Map<string, string>(); // identity -> path to show
    const repos: string[] = [];
    for (const path of [...runs.map((r) => r.repo), ...(this.d.defaultRepo ? [this.d.defaultRepo] : [])]) {
      const id = ids.get(path) ?? `path:${path}`;
      if (byIdentity.has(id)) continue;
      byIdentity.set(id, path);
      repos.push(path);
    }
    const fromRun = runId ? this.d.store.getRun(runId)?.repo : undefined;
    const repo = repoArg || fromRun || repos[0] || process.cwd();
    if (!(await isGitRepo(repo))) return { repos, repo, current: null, branches: [], runs: [] };
    const current = (await git(repo, ["symbolic-ref", "--short", "-q", "HEAD"])).out.trim() || null;
    const branches = await localBranches(repo);
    const mine = await this.runsIn(repo, branches, runs, ids);
    return {
      repos,
      repo,
      current,
      branches,
      runs: mine.map((r) => ({ id: r.id, title: r.title, branch: r.branch!, status: r.status, updated: r.updated })),
    };
  }

  /** Runs that produced these branches of `repo` (matched by repository identity, then branch). */
  async associate(repo: string, branches: string[]): Promise<Run[]> {
    return this.runsIn(repo, branches, this.d.store.listRuns(1000));
  }

  /** Runs whose branch exists in `repo` and that belong to the same repository. */
  private async runsIn(repo: string, branches: string[], runs: Run[], known?: Map<string, string | null>): Promise<Run[]> {
    const target = await repoIdentity(repo);
    const ids = known ?? (await this.identities(runs.map((r) => r.repo)));
    const have = new Set(branches);
    const seen = new Set<string>();
    return runs.filter((r) => {
      // Merge runs work on the target branch itself; they aren't something to merge.
      if (r.kind === "merge" || !r.branch || !have.has(r.branch) || seen.has(r.branch)) return false;
      const id = ids.get(r.repo);
      // Same repository, or the run's repo path can't be read any more (moved,
      // renamed drive...) but its uniquely named branch is right here.
      const ok = id ? id === target : true;
      if (ok) seen.add(r.branch);
      return ok;
    });
  }

  private async identities(paths: string[]): Promise<Map<string, string | null>> {
    const out = new Map<string, string | null>();
    for (const p of new Set(paths)) out.set(p, await repoIdentity(p));
    return out;
  }

  async create(input: CreateMerge, newId: () => string): Promise<MergeJob> {
    const repo = input.repo || this.d.defaultRepo || process.cwd();
    if (!(await isGitRepo(repo))) throw new Error(`${repo} is not a git repository`);
    if (!input.branches.length) throw new Error("choose at least one branch to merge");
    const base = (await git(repo, ["rev-parse", "--verify", `refs/heads/${input.target}^{commit}`])).out.trim();
    if (!base) throw new Error(`target branch "${input.target}" does not exist`);
    const seen = new Set<string>();
    const items: MergeItem[] = [];
    const known = await this.runsIn(repo, input.branches.map((b) => b.branch), this.d.store.listRuns(500));
    for (const b of input.branches) {
      if (!b.branch || seen.has(b.branch)) continue;
      seen.add(b.branch);
      const ok = await git(repo, ["rev-parse", "--verify", "-q", `refs/heads/${b.branch}`]);
      if (ok.code !== 0) throw new Error(`branch "${b.branch}" does not exist`);
      if (b.branch === input.target) throw new Error("the target can't also be merged into itself");
      const run = (b.runId ? this.d.store.getRun(b.runId) : undefined) ?? known.find((r) => r.branch === b.branch);
      items.push({ branch: b.branch, runId: run?.id ?? null, title: run?.title ?? b.branch, status: "pending", conflicts: [], commit: null, resolvedBy: null, error: null });
    }
    const id = newId();
    const branch = `gauntlet/merge-${slugify(input.target, 20)}-${id.slice(-6)}`;
    const dir = join(worktreesRoot(repo), worktreeName(`merge-into-${input.target}`, id));
    const add = await git(repo, ["worktree", "add", "-b", branch, dir, base]);
    if (add.code !== 0) throw new Error(`could not create the merge worktree: ${add.err.trim()}`);
    const now = Date.now();
    const job: MergeJob = {
      id,
      repo,
      target: input.target,
      base,
      branch,
      workspace: dir,
      items,
      status: "running",
      autoResolve: !!input.autoResolve,
      model: input.model || undefined,
      variant: input.variant || undefined,
      sessionId: null,
      costUsd: 0,
      error: null,
      created: now,
      updated: now,
    };
    this.ids.add(id);
    this.save(job);
    this.event(id, "system", "Merge started", `Merging ${items.length} branch${items.length > 1 ? "es" : ""} into \`${branch}\` (from \`${input.target}\` at ${base.slice(0, 7)}).`);
    this.launch(id);
    return job;
  }

  // -------------------------------------------------------------------------
  // actions
  // -------------------------------------------------------------------------

  /** Hand the current conflict to the merge agent. */
  resolveWithAgent(id: string, opts: { model?: string; variant?: string } = {}) {
    const m = this.must(id);
    if (m.status !== "conflict") throw new Error(`nothing to resolve (merge is ${m.status})`);
    if (opts.model) {
      m.model = opts.model;
      m.variant = opts.variant;
      this.save(m);
    }
    this.launch(id, "agent");
    return this.must(id);
  }

  /** The human resolved it in the worktree: verify, commit, carry on. */
  async continueManual(id: string): Promise<MergeJob> {
    const m = this.must(id);
    if (m.status !== "conflict") throw new Error(`the merge is ${m.status}, not waiting on a conflict`);
    const item = this.current(m)!;
    const left = await this.remaining(m, item);
    if (left.length) throw new Error(`still unresolved: ${left.join(", ")}`);
    await this.commitResolution(m, item, "human");
    this.launch(id);
    return this.must(id);
  }

  async skip(id: string): Promise<MergeJob> {
    const m = this.must(id);
    if (m.status !== "conflict") throw new Error(`the merge is ${m.status}, not waiting on a conflict`);
    const item = this.current(m)!;
    await git(m.workspace, ["merge", "--abort"]);
    item.status = "skipped";
    this.save(m);
    this.event(id, "git", `Skipped ${item.branch}`, "Aborted this branch's merge; the others continue.");
    this.launch(id);
    return this.must(id);
  }

  async cancel(id: string): Promise<MergeJob> {
    const m = this.must(id);
    this.active.get(id)?.abort();
    if (m.sessionId) await this.d.backend.interrupt(m.sessionId).catch(() => {});
    if ((await git(m.workspace, ["rev-parse", "-q", "--verify", "MERGE_HEAD"])).code === 0) await git(m.workspace, ["merge", "--abort"]);
    const fresh = this.must(id);
    for (const i of fresh.items) if (i.status === "conflict" || i.status === "resolving") i.status = "skipped";
    fresh.status = "cancelled";
    this.save(fresh);
    this.event(id, "system", "Merge cancelled", `The worktree and \`${fresh.branch}\` are kept.`);
    return fresh;
  }

  /** Fast-forward the target branch to the integration branch. */
  async apply(id: string): Promise<MergeJob> {
    const m = this.must(id);
    if (m.status !== "done") throw new Error("finish the merge first");
    const result = (await git(m.repo, ["rev-parse", "--verify", `refs/heads/${m.branch}`])).out.trim();
    const target = (await git(m.repo, ["rev-parse", "--verify", `refs/heads/${m.target}`])).out.trim();
    if ((await git(m.repo, ["merge-base", "--is-ancestor", target, result])).code !== 0) {
      throw new Error(`${m.target} has moved since this merge started; merge ${m.branch} into it yourself or start a new merge`);
    }
    const checkedOut = await this.checkoutOf(m.repo, m.target);
    if (checkedOut) {
      const dirty = (await git(checkedOut, ["status", "--porcelain", "--untracked-files=no"])).out.trim();
      if (dirty) throw new Error(`${m.target} is checked out at ${checkedOut} with uncommitted changes; commit or stash them first`);
      const ff = await git(checkedOut, ["merge", "--ff-only", m.branch]);
      if (ff.code !== 0) throw new Error(`fast-forward failed: ${ff.err.trim()}`);
    } else {
      const up = await git(m.repo, ["update-ref", `refs/heads/${m.target}`, result, target]);
      if (up.code !== 0) throw new Error(`could not move ${m.target}: ${up.err.trim()}`);
    }
    m.status = "applied";
    this.save(m);
    this.event(id, "git", `${m.target} fast-forwarded`, `\`${m.target}\` now points at ${result.slice(0, 7)} (\`${m.branch}\`).`);
    return m;
  }

  async remove(id: string, deleteBranch = false): Promise<void> {
    const m = this.must(id);
    if (m.status === "running" || m.status === "resolving") throw new Error("cancel the merge first");
    if (existsSync(m.workspace)) await removeWorktree(m.repo, m.workspace);
    if (deleteBranch) await git(m.repo, ["branch", "-D", m.branch]);
    this.d.store.deleteMerge(id);
    this.ids.delete(id);
  }

  // -------------------------------------------------------------------------
  // the loop
  // -------------------------------------------------------------------------

  private launch(id: string, first?: "agent") {
    if (this.active.has(id)) return;
    const ctl = new AbortController();
    this.active.set(id, ctl);
    void this.process(id, ctl.signal, first)
      .catch((err) => {
        const m = this.d.store.getMerge(id);
        if (!m) return;
        m.status = "failed";
        m.error = (err as Error).message;
        this.save(m);
        this.event(id, "error", "Merge failed", m.error);
      })
      .finally(() => this.active.delete(id));
  }

  private async process(id: string, signal: AbortSignal, first?: "agent") {
    let agentNow = first === "agent";
    for (;;) {
      if (signal.aborted) return;
      const m = this.must(id);
      if (m.status === "cancelled") return;
      const item = this.current(m) ?? m.items.find((i) => i.status === "pending");
      if (!item) {
        m.status = "done";
        this.save(m);
        const merged = m.items.filter((i) => i.status === "merged").length;
        this.event(id, "system", "All branches handled", `${merged} merged, ${m.items.length - merged} not. Apply to fast-forward \`${m.target}\`.`);
        return;
      }

      if (item.status === "pending") {
        m.status = "running";
        this.save(m);
        const before = await this.head(m);
        const r = await git(m.workspace, [...IDENTITY, "merge", "--no-ff", "--no-edit", "-m", `Merge ${item.branch}: ${item.title}`, item.branch]);
        if (r.code === 0) {
          const after = await this.head(m);
          item.status = after === before ? "up-to-date" : "merged";
          item.commit = after === before ? null : after;
          this.save(m);
          this.event(id, "git", `${item.status === "merged" ? "Merged" : "Already merged"} ${item.branch}`, r.out.trim().split("\n").slice(-3).join("\n"));
          continue;
        }
        const conflicts = await this.unmerged(m);
        if (!conflicts.length) {
          await git(m.workspace, ["merge", "--abort"]);
          item.status = "failed";
          item.error = (r.err || r.out).trim();
          this.save(m);
          this.event(id, "error", `Could not merge ${item.branch}`, item.error);
          continue;
        }
        item.status = "conflict";
        item.conflicts = conflicts;
        m.status = "conflict";
        this.save(m);
        this.event(id, "git", `Conflict merging ${item.branch}`, conflicts.map((c) => `- \`${c}\``).join("\n"), { conflicts });
        if (!m.autoResolve && !agentNow) return; // wait for a human decision
        agentNow = true;
      }

      if (item.status === "conflict") {
        if (!agentNow) return;
        agentNow = false;
        const ok = await this.runAgent(m, item, signal);
        if (!ok) return;
      }
    }
  }

  /** Drive the merge agent until the conflict is gone (or it gives up). */
  private async runAgent(m: MergeJob, item: MergeItem, signal: AbortSignal): Promise<boolean> {
    item.status = "resolving";
    m.status = "resolving";
    this.save(m);
    const model = m.model ?? this.d.settings.get().defaultModel;
    const variant = m.model ? m.variant : this.d.settings.get().defaultVariant;
    if (!m.sessionId) {
      m.sessionId = await this.d.backend.createSession({
        runId: m.id,
        stage: "merge",
        title: `Merge into ${m.target}`,
        directory: m.workspace,
        permissions: [],
        model,
        variant,
      });
      this.d.claimSession(m.sessionId, m.id);
      this.save(m);
    }
    this.event(m.id, "system", "Merge agent started", `Resolving ${item.conflicts.length} conflicted file${item.conflicts.length > 1 ? "s" : ""} from \`${item.branch}\`${model ? ` with ${model}` : ""}.`);
    let text = await this.prompt(m, item);
    for (let attempt = 1; attempt <= AGENT_ATTEMPTS; attempt++) {
      this.event(m.id, "prompt", attempt === 1 ? `Conflict in ${item.branch}` : `Retry ${attempt - 1}`, text);
      const res = await this.d.backend.turn(m.sessionId, text, signal);
      if (signal.aborted) return false;
      const fresh = this.must(m.id);
      if (fresh.status === "cancelled") return false;
      if (!res.ok) {
        this.event(m.id, "error", "Merge agent error", res.error ?? "unknown error");
        break;
      }
      const left = await this.remaining(fresh, item);
      if (!left.length) {
        Object.assign(m, fresh);
        const cur = this.current(m)!;
        await this.commitResolution(m, cur, "agent", res.lastText);
        return true;
      }
      text =
        `These files still have conflicts or conflict markers:\n\n${left.map((f) => `- \`${f}\``).join("\n")}\n\n` +
        "Resolve them, remove every marker, stage them with `git add`, and end your turn. Do not commit or abort the merge.";
    }
    const fresh = this.must(m.id);
    const cur = this.current(fresh)!;
    cur.status = "conflict";
    fresh.status = "conflict";
    this.save(fresh);
    this.event(m.id, "system", "The merge agent couldn't finish", "Resolve the rest in the worktree and press Continue, try the agent again, or skip this branch.");
    return false;
  }

  private async commitResolution(m: MergeJob, item: MergeItem, by: "agent" | "human", note?: string) {
    const inMerge = (await git(m.workspace, ["rev-parse", "-q", "--verify", "MERGE_HEAD"])).code === 0;
    if (inMerge) {
      const present = item.conflicts.filter((f) => existsSync(join(m.workspace, f)));
      const gone = item.conflicts.filter((f) => !existsSync(join(m.workspace, f)));
      if (present.length) await git(m.workspace, ["add", "--", ...present]);
      if (gone.length) await git(m.workspace, ["rm", "-q", "--cached", "--ignore-unmatch", "--", ...gone]);
      const still = await this.unmerged(m);
      if (still.length) throw new Error(`still unmerged after staging: ${still.join(", ")}`);
      const c = await git(m.workspace, [...IDENTITY, "commit", "--no-edit", "--no-verify"]);
      if (c.code !== 0) throw new Error(`could not commit the merge: ${c.err.trim() || c.out.trim()}`);
    }
    item.status = "merged";
    item.resolvedBy = by;
    item.commit = await this.head(m);
    m.status = "running";
    this.save(m);
    this.event(
      m.id,
      "git",
      `Resolved and merged ${item.branch}`,
      `Conflicts resolved by ${by === "agent" ? "the merge agent" : "you"}; committed ${item.commit.slice(0, 7)}.${note?.trim() ? `\n\n${note.trim()}` : ""}`,
    );
  }

  // -------------------------------------------------------------------------
  // what the agent is told
  // -------------------------------------------------------------------------

  private async prompt(m: MergeJob, item: MergeItem): Promise<string> {
    const merged = m.items.filter((i) => i.status === "merged");
    const status = (await git(m.workspace, ["status", "--porcelain=v1"])).out
      .split("\n")
      .filter((l) => /^(DD|AU|UD|UA|DU|AA|UU) /.test(l))
      .map((l) => `- \`${l.slice(3)}\` (${CONFLICT_KIND[l.slice(0, 2)] ?? l.slice(0, 2)})`)
      .join("\n");
    const diff = (await git(m.workspace, ["diff", "--no-color"])).out;
    return [
      `# Gauntlet · merge conflict`,
      `You are resolving a git merge conflict in \`${m.workspace}\`. Gauntlet is merging branches produced by separate agent runs that worked in parallel ` +
        `into the integration branch \`${m.branch}\`, which will become \`${m.target}\`. Each run had its own goal; the merged result must keep what ` +
        `every run achieved.`,
      `## Already in the integration branch ("ours")\n\n` +
        (merged.length ? merged.map((i) => this.runContext(i)).join("\n\n") : `Only \`${m.target}\` as of ${m.base.slice(0, 7)}.`),
      `## Being merged now ("theirs")\n\n${this.runContext(item, true)}`,
      `## Conflicted files\n\n${status || item.conflicts.map((c) => `- \`${c}\``).join("\n")}`,
      "## The conflicts\n\n```diff\n" + truncateMiddle(diff, MAX_CONFLICT_DIFF) + "\n```",
      [
        "## What to do",
        "1. Resolve every conflict so the result keeps the intent of both sides. Combine changes where both are needed; " +
          "if they truly contradict, prefer the version that satisfies both runs' goals and say why.",
        "2. Remove every conflict marker (`<<<<<<<`, `=======`, `>>>>>>>`).",
        "3. If the project has a quick build or test command, run it to check the result.",
        "4. Stage the resolved files with `git add`. Do not commit, abort the merge, reset, or check out other branches: Gauntlet verifies and commits.",
        "5. End your turn with a short note on how you resolved each file.",
      ].join("\n"),
    ].join("\n\n");
  }

  private runContext(item: MergeItem, full = false): string {
    const head = `### \`${item.branch}\`${item.runId ? ` · run "${item.title}"` : ""}`;
    if (!item.runId) return head;
    const run = this.d.store.getRun(item.runId);
    if (!run) return head;
    const log = this.d.store.log(run.id);
    const plan = [...log].reverse().find((e) => e.kind === "plan");
    const subs = log.filter((e) => e.kind === "submission").slice(-2);
    const parts = [head, `**Issue:** ${truncateMiddle(run.issue.trim() || run.title, full ? 2500 : 800)}`];
    if (plan) parts.push(`**Plan:** ${truncateMiddle(String(plan.data?.summary ?? plan.body), full ? 2500 : 600)}`);
    for (const s of subs) parts.push(`**${s.author} submitted:** ${truncateMiddle(s.body.split("<details>")[0]!.trim(), full ? 1500 : 500)}`);
    return parts.join("\n\n");
  }

  // -------------------------------------------------------------------------
  // agent events (routed here by the engine)
  // -------------------------------------------------------------------------

  onActivity(a: Parameters<BackendHooks["activity"]>[0]) {
    this.event(a.runId, a.kind, a.title ?? null, a.body, a.data ?? null);
  }

  onSession(s: Parameters<BackendHooks["session"]>[0]) {
    if (s.parentId) this.d.claimSession(s.sessionId, s.runId);
    if (s.costUsd === undefined) return;
    const m = this.d.store.getMerge(s.runId);
    if (!m) return;
    const per = this.costs.get(m.id) ?? new Map<string, number>();
    per.set(s.sessionId, s.costUsd);
    this.costs.set(m.id, per);
    const total = [...per.values()].reduce((a, b) => a + b, 0);
    // Never go backwards (after a restart the in-memory totals start empty).
    m.costUsd = Math.max(m.costUsd, total);
    this.save(m);
  }

  onPermission(p: Parameters<BackendHooks["permission"]>[0]) {
    // The merge agent works only inside its own worktree; let it proceed and note it.
    void this.d.backend.replyPermission(p.sessionId, p.requestId, "allow").catch(() => {});
    this.event(p.runId, "status", "permission", `Allowed \`${p.action}\` ${p.resources.join(", ")}`.trim());
  }

  // -------------------------------------------------------------------------
  // helpers
  // -------------------------------------------------------------------------

  private current(m: MergeJob): MergeItem | undefined {
    return m.items.find((i) => i.status === "conflict" || i.status === "resolving");
  }

  private async head(m: MergeJob): Promise<string> {
    return (await git(m.workspace, ["rev-parse", "HEAD"])).out.trim();
  }

  private async unmerged(m: MergeJob): Promise<string[]> {
    return (await git(m.workspace, ["diff", "--name-only", "--diff-filter=U"])).out.split("\n").filter(Boolean);
  }

  /**
   * Paths still in conflict. A conflicted file counts as resolved once its
   * markers are gone (Gauntlet stages it), so nobody has to remember `git add`.
   */
  private async remaining(m: MergeJob, item: MergeItem): Promise<string[]> {
    const left = new Set((await this.unmerged(m)).filter((f) => !item.conflicts.includes(f)));
    for (const f of item.conflicts) {
      const p = join(m.workspace, f);
      if (!existsSync(p)) continue; // deleted as the resolution
      try {
        if (MARKER.test(readFileSync(p, "utf8"))) left.add(f);
      } catch {
        left.add(f);
      }
    }
    return [...left];
  }

  private async checkoutOf(repo: string, branch: string): Promise<string | null> {
    const out = (await git(repo, ["worktree", "list", "--porcelain"])).out;
    for (const block of out.split("\n\n")) {
      const path = /^worktree (.+)$/m.exec(block)?.[1];
      const b = /^branch refs\/heads\/(.+)$/m.exec(block)?.[1];
      if (path && b === branch) return path;
    }
    return null;
  }

  private must(id: string): MergeJob {
    const m = this.d.store.getMerge(id);
    if (!m) throw new Error(`merge ${id} not found`);
    return m;
  }

  private save(m: MergeJob) {
    this.d.store.saveMerge(m);
    this.d.bus.emit({ type: "merge", merge: m });
  }

  private event(mergeId: string, kind: MergeEvent["kind"], title: string | null, body: string, data: Record<string, unknown> | null = null) {
    if (!this.d.store.getMerge(mergeId)) return;
    const event = this.d.store.addMergeEvent({ mergeId, kind, title, body, data });
    this.d.bus.emit({ type: "merge-event", event });
  }
}

const CONFLICT_KIND: Record<string, string> = {
  UU: "both modified",
  AA: "both added",
  DU: "deleted by us",
  UD: "deleted by them",
  AU: "added by us",
  UA: "added by them",
  DD: "both deleted",
};
