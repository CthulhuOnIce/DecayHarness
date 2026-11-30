/** Git worktrees, diffs and commits for runs. */
import { existsSync, mkdirSync, realpathSync } from "node:fs";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";

export interface Workspace {
  repo: string;
  dir: string;
  branch: string | null;
  baseCommit: string | null;
}

export interface GitResult {
  code: number;
  out: string;
  err: string;
}

export async function git(cwd: string, args: string[], input?: string): Promise<GitResult> {
  const proc = Bun.spawn(["git", ...args], {
    cwd,
    stdin: input === undefined ? "ignore" : new TextEncoder().encode(input),
    stdout: "pipe",
    stderr: "pipe",
    env: { ...process.env, GIT_TERMINAL_PROMPT: "0", LC_ALL: "C" },
  });
  const [out, err, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
  return { code, out, err };
}

async function gitOk(cwd: string, args: string[]): Promise<string> {
  const r = await git(cwd, args);
  if (r.code !== 0) throw new Error(`git ${args.join(" ")} failed: ${r.err.trim() || r.out.trim()}`);
  return r.out.trim();
}

/**
 * A stable identity for "which repository is this": its shared .git directory,
 * normalized. Worktrees, subdirectories, symlinks, slash style and (on Windows)
 * drive-letter case all map to the same identity. Null if not a git repo.
 */
export async function repoIdentity(dir: string): Promise<string | null> {
  if (!dir || !existsSync(dir)) return null;
  let r = await git(dir, ["rev-parse", "--path-format=absolute", "--git-common-dir"]);
  if (r.code !== 0) r = await git(dir, ["rev-parse", "--git-common-dir"]); // git < 2.31
  if (r.code !== 0) return null;
  let p = resolve(dir, r.out.trim());
  try {
    p = realpathSync.native(p);
  } catch {}
  p = p.replace(/\\/g, "/").replace(/\/+$/, "");
  return process.platform === "win32" ? p.toLowerCase() : p;
}

/** Local branch names (handles CRLF output). */
export async function localBranches(dir: string): Promise<string[]> {
  return (await git(dir, ["for-each-ref", "--format=%(refname:short)", "refs/heads"])).out
    .split(/\r?\n/)
    .map((b) => b.trim())
    .filter(Boolean);
}

export async function isGitRepo(dir: string): Promise<boolean> {
  if (!existsSync(dir)) return false;
  const r = await git(dir, ["rev-parse", "--is-inside-work-tree"]);
  return r.code === 0 && r.out.trim() === "true";
}

export function slugify(s: string, max = 32): string {
  return (
    s
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, max)
      .replace(/-+$/, "") || "run"
  );
}

/**
 * Where worktrees for a repository live: next to it, so they sit on the same
 * drive and are easy to find (D:\code\app -> D:\code\app.worktrees).
 */
export function worktreesRoot(repo: string, configured?: string): string {
  const abs = resolve(repo);
  if (configured) return isAbsolute(configured) ? configured : resolve(abs, configured);
  return join(dirname(abs), `${basename(abs)}.worktrees`);
}

/** A worktree folder name that says what it is: "<slug>-<short id>". */
export function worktreeName(title: string, id: string): string {
  return `${slugify(title, 40)}-${id.slice(-6)}`;
}

export async function prepareWorkspace(opts: {
  repo: string;
  runId: string;
  title: string;
  worktree: boolean;
  base: string;
  branchPrefix: string;
  /** Override for the worktrees folder (see worktreesRoot). */
  worktreesDir?: string;
}): Promise<Workspace> {
  const repo = resolve(opts.repo);
  if (!existsSync(repo)) throw new Error(`workspace ${repo} does not exist`);
  if (!(await isGitRepo(repo))) {
    if (opts.worktree) throw new Error(`${repo} is not a git repository; set workspace.worktree: false to run in place`);
    return { repo, dir: repo, branch: null, baseCommit: null };
  }
  const baseCommit = await gitOk(repo, ["rev-parse", "--verify", `${opts.base}^{commit}`]);
  if (!opts.worktree) {
    const branch = (await git(repo, ["symbolic-ref", "--short", "-q", "HEAD"])).out.trim() || null;
    return { repo, dir: repo, branch, baseCommit };
  }
  const root = worktreesRoot(repo, opts.worktreesDir);
  mkdirSync(root, { recursive: true });
  const dir = join(root, worktreeName(opts.title, opts.runId));
  const branch = `${opts.branchPrefix}${slugify(opts.title)}-${opts.runId.slice(-6)}`;
  await gitOk(repo, ["worktree", "add", "-b", branch, dir, baseCommit]);
  return { repo, dir, branch, baseCommit };
}

export async function removeWorktree(repo: string, dir: string): Promise<void> {
  await git(repo, ["worktree", "remove", "--force", dir]);
  await git(repo, ["worktree", "prune"]);
}

export interface DiffSummary {
  files: { file: string; additions: number; deletions: number; status: "added" | "modified" | "deleted" | "renamed" }[];
  additions: number;
  deletions: number;
  patch: string;
}

/** Working tree (including untracked files) against the run's base commit. */
export async function diff(dir: string, baseCommit: string | null): Promise<DiffSummary> {
  const empty: DiffSummary = { files: [], additions: 0, deletions: 0, patch: "" };
  if (!baseCommit || !(await isGitRepo(dir))) return empty;
  const tracked = await git(dir, ["diff", "--no-color", "--find-renames", baseCommit]);
  const numstat = await git(dir, ["diff", "--numstat", "--find-renames", baseCommit]);
  const status = await git(dir, ["diff", "--name-status", "--find-renames", baseCommit]);
  const untracked = (await git(dir, ["ls-files", "--others", "--exclude-standard", "-z"])).out.split("\0").filter(Boolean);

  const statusOf = new Map<string, DiffSummary["files"][number]["status"]>();
  for (const line of status.out.split("\n").filter(Boolean)) {
    const [s, ...paths] = line.split("\t");
    const file = paths[paths.length - 1]!;
    statusOf.set(file, s!.startsWith("A") ? "added" : s!.startsWith("D") ? "deleted" : s!.startsWith("R") ? "renamed" : "modified");
  }
  const files: DiffSummary["files"] = [];
  for (const line of numstat.out.split("\n").filter(Boolean)) {
    const [a, d, ...rest] = line.split("\t");
    const file = rest.join("\t").replace(/^.*=> /, "").replace(/[{}]/g, "");
    files.push({ file, additions: Number(a) || 0, deletions: Number(d) || 0, status: statusOf.get(file) ?? "modified" });
  }
  let patch = tracked.out;
  for (const file of untracked) {
    const r = await git(dir, ["diff", "--no-color", "--no-index", "--", "/dev/null", file]);
    patch += r.out;
    const adds = r.out.split("\n").filter((l) => l.startsWith("+") && !l.startsWith("+++")).length;
    files.push({ file, additions: adds, deletions: 0, status: "added" });
  }
  return {
    files,
    additions: files.reduce((n, f) => n + f.additions, 0),
    deletions: files.reduce((n, f) => n + f.deletions, 0),
    patch,
  };
}

/** Commit everything in the worktree. Returns the new commit, or null when clean. */
export async function commitAll(dir: string, message: string): Promise<string | null> {
  if (!(await isGitRepo(dir))) return null;
  const st = await git(dir, ["status", "--porcelain"]);
  if (!st.out.trim()) return null;
  await gitOk(dir, ["add", "-A"]);
  const r = await git(dir, [
    "-c",
    "user.name=Gauntlet",
    "-c",
    "user.email=gauntlet@localhost",
    "commit",
    "--no-verify",
    "-q",
    "-m",
    message,
  ]);
  if (r.code !== 0) throw new Error(`commit failed: ${r.err.trim()}`);
  return gitOk(dir, ["rev-parse", "HEAD"]);
}

export function truncateMiddle(s: string, max: number): string {
  if (s.length <= max) return s;
  const half = Math.floor((max - 60) / 2);
  return `${s.slice(0, half)}\n\n… [${s.length - 2 * half} characters omitted] …\n\n${s.slice(-half)}`;
}

export async function currentBranch(dir: string): Promise<string | null> {
  return (await git(dir, ["symbolic-ref", "--short", "-q", "HEAD"])).out.trim() || null;
}

/** Tracked files with uncommitted changes (untracked files don't block a merge). */
export async function trackedChanges(dir: string): Promise<string[]> {
  return (await git(dir, ["status", "--porcelain", "--untracked-files=no"])).out
    .split(/\r?\n/)
    .filter(Boolean)
    .map((l) => l.slice(3));
}

/** Switch the checkout to `branch`, optionally stashing tracked changes first. */
export async function checkoutBranch(dir: string, branch: string, stashMessage?: string): Promise<{ ok: boolean; message: string }> {
  let note = "";
  if (stashMessage && (await trackedChanges(dir)).length) {
    const st = await git(dir, ["stash", "push", "-m", stashMessage]);
    if (st.code !== 0) return { ok: false, message: `git stash failed: ${(st.err || st.out).trim()}` };
    note = ` Your changes were stashed ("${stashMessage}"); \`git stash pop\` brings them back.`;
  }
  const sw = await git(dir, ["switch", branch]);
  if (sw.code !== 0) return { ok: false, message: `git switch ${branch} failed: ${(sw.err || sw.out).trim()}` };
  return { ok: true, message: `Switched the repository to \`${branch}\`.${note}` };
}

/**
 * Push `target` to its upstream remote. If the remote rejects it (protected
 * branch, hook, moved on), push the same commit as a new branch instead so it
 * can be opened as a pull request.
 */
export async function pushTarget(repo: string, target: string, fallbackBranch: string): Promise<import("../core/types").PushResult> {
  const remotes = (await git(repo, ["remote"])).out.split(/\r?\n/).filter(Boolean);
  const configured = (await git(repo, ["config", "--get", `branch.${target}.remote`])).out.trim();
  const remote = configured || (remotes.includes("origin") ? "origin" : remotes[0]);
  if (!remote) return { ok: false, remote: null, branch: null, fallback: false, message: "No git remote is configured, so nothing was pushed." };
  const direct = await git(repo, ["push", remote, `refs/heads/${target}:refs/heads/${target}`]);
  if (direct.code === 0) return { ok: true, remote, branch: target, fallback: false, message: `Pushed \`${target}\` to \`${remote}\`.` };
  const reason = (direct.err || direct.out).trim().split("\n").filter((l) => /rejected|protected|denied|error|hook/i.test(l)).slice(0, 3).join(" ") || "rejected";
  const create = await git(repo, ["branch", "-f", fallbackBranch, `refs/heads/${target}`]);
  if (create.code !== 0) return { ok: false, remote, branch: null, fallback: false, message: `Pushing \`${target}\` failed (${reason}), and creating \`${fallbackBranch}\` failed too: ${create.err.trim()}` };
  const alt = await git(repo, ["push", "-u", remote, `refs/heads/${fallbackBranch}:refs/heads/${fallbackBranch}`]);
  if (alt.code !== 0) {
    return { ok: false, remote, branch: null, fallback: true, message: `Pushing \`${target}\` failed (${reason}), and pushing \`${fallbackBranch}\` failed too: ${(alt.err || alt.out).trim().split("\n")[0]}` };
  }
  return {
    ok: true,
    remote,
    branch: fallbackBranch,
    fallback: true,
    message: `\`${remote}\` rejected \`${target}\` (${reason}), so the merge was pushed as a new branch \`${fallbackBranch}\`. Open a pull request from it.`,
  };
}
