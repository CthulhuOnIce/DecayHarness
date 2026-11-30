/** The "issue" for a merge run: which branches go into which target, and what each was for. */
import type { MergeBranch } from "../core/types";
import type { Store } from "./store";
import { truncateMiddle } from "./workspace";

/** Marks an issue as a merge task (the mock backend and the UI look for it). */
export const MERGE_TASK_MARK = "<!-- gauntlet:merge-task -->";

export function mergeIssue(store: Store, target: string, branches: MergeBranch[]): string {
  const list = branches.map((b, i) => `${i + 1}. \`${b.branch}\`${b.runId ? ` (run "${b.title}")` : ""}`).join("\n");
  return [
    MERGE_TASK_MARK,
    `Merge these branches into \`${target}\`, in this order:`,
    list,
    "Each branch was produced by a separate run, usually working in parallel from the same starting point. " +
      "The merged result must keep what every run achieved. What each run was for:",
    ...branches.map((b) => runContext(store, b)),
  ].join("\n\n");
}

export function runContext(store: Store, b: MergeBranch, full = true): string {
  const head = `### \`${b.branch}\`${b.runId ? ` · "${b.title}"` : ""}`;
  if (!b.runId) return `${head}\n\nNo run is linked to this branch; read its commits for intent.`;
  const run = store.getRun(b.runId);
  if (!run) return head;
  const log = store.log(run.id);
  const plan = [...log].reverse().find((e) => e.kind === "plan");
  const subs = log.filter((e) => e.kind === "submission").slice(-2);
  const parts = [head, `**Issue:** ${truncateMiddle(run.issue.trim() || run.title, full ? 2500 : 800)}`];
  if (plan) parts.push(`**Plan:** ${truncateMiddle(String(plan.data?.summary ?? plan.body), full ? 2500 : 600)}`);
  for (const s of subs) parts.push(`**${s.author} submitted:** ${truncateMiddle(s.body.split("<details>")[0]!.trim(), full ? 1500 : 500)}`);
  return parts.join("\n\n");
}

/** Branch names listed in a merge task issue, in order. */
export function branchesFromIssue(issue: string): string[] {
  const out: string[] = [];
  for (const m of issue.matchAll(/^\d+\. `([^`]+)`/gm)) out.push(m[1]!);
  return out;
}
