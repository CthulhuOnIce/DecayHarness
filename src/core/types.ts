/** Runtime records shared by the engine, the HTTP API and the web UI. Browser-safe. */

export type RunStatus =
  /** Created but not started: no worktree or branch yet (deferred, or waiting for its phase). */
  | "queued"
  | "running"
  | "paused"
  /** Blocked on a human: a gate decision or a permission request. */
  | "waiting"
  | "succeeded"
  | "failed"
  | "cancelled";

export const TERMINAL: readonly RunStatus[] = ["succeeded", "failed", "cancelled"];

export interface Run {
  id: string;
  pipelineId: string;
  pipelineName: string;
  /** Pipeline YAML as it was when the run started. */
  pipelineYaml: string;
  title: string;
  /** The "issue": what the run is asked to achieve (markdown). */
  issue: string;
  status: RunStatus;
  /** Stage currently executing (or about to). */
  stage: string | null;
  steps: number;
  costUsd: number;
  repo: string;
  workspace: string;
  branch: string | null;
  baseCommit: string | null;
  error: string | null;
  created: number;
  updated: number;
  /** "merge": a merge task run in the repository itself. */
  kind: RunKind;
  /** Sequence and phase (index) the run belongs to. */
  sequenceId: string | null;
  phase: number | null;
  /** Ref a queued run branches from when it starts (default: the pipeline's base). */
  baseRef: string | null;
  meta: RunMeta | null;
}

export type RunKind = "run" | "merge";

/** After a merge succeeds: leave it local, or push the target upstream (falling back to a new branch). */
export type PushMode = "off" | "upstream";

export interface MergeBranch {
  branch: string;
  runId: string | null;
  title: string;
}

export interface PushResult {
  ok: boolean;
  remote: string | null;
  /** Branch that ended up on the remote (the target, or the fallback branch). */
  branch: string | null;
  /** The target was rejected (e.g. protected) and a new branch was pushed instead. */
  fallback: boolean;
  message: string;
}

/** One work item of a loop stage. */
export interface LoopItem {
  n: number;
  text: string;
  /** plan: a planner's step; list: the loop's fixed list; fix: sent back by a later stage. */
  source: "plan" | "list" | "fix";
  /** For fix items: the stage that asked for it. */
  by?: string;
  status: "pending" | "active" | "done";
  /** Instructions for this item, by body stage id. */
  briefs?: Record<string, string>;
  /** Who wrote them: the planner, or the loop's briefing agent. */
  briefsBy?: "plan" | "agent";
  started?: number;
  finished?: number;
}

export interface LoopState {
  items: LoopItem[];
  /** Index into items of the one being worked on. */
  current: number | null;
  /** Log id of the plan the items were taken from. */
  planLogId?: number;
  /** How the loop was last entered: from its body (the item is finished) or from outside. */
  entry?: "body" | "outside";
}

/** Run-level choices layered over the pipeline file (kept so a queued run can re-read the pipeline). */
export interface RunOverrides {
  model?: string;
  variant?: string;
  vars?: Record<string, string>;
  /** The repository was chosen for the run, not taken from the pipeline. */
  repo?: string;
}

/** For a queued run: how its snapshot compares with the pipeline file now. */
export type PipelineStatus = "current" | "changed" | "missing" | "invalid";

export interface RunMeta {
  overrides?: RunOverrides;
  /** Per stage: visits that no longer count toward max_visits (reset_on_exhausted, loop items). */
  visitBase?: Record<string, number>;
  /** State of each loop stage, by stage id. */
  loops?: Record<string, LoopState>;
  merge?: {
    target: string;
    branches: MergeBranch[];
    push: PushMode;
    /** Target commit before the merge started: reset to it to undo the merge. */
    rollback?: string;
    merged?: string[];
    missing?: string[];
    pushed?: PushResult;
  };
}

export type LogKind =
  | "issue"
  | "submission"
  | "verdict"
  | "command"
  | "gate"
  | "comment"
  | "transition"
  | "commit"
  | "plan"
  /** A researcher's answer to the question it was given. */
  | "research"
  /** An agent paused to ask the human something. */
  | "question"
  /** The human's answer to a question. */
  | "answer"
  | "system";

export interface Finding {
  severity: "blocker" | "major" | "minor" | "nit";
  issue: string;
  file?: string;
  line?: number;
  suggestion?: string;
}

/** One entry on the simulated pull request. */
export interface LogEntry {
  id: number;
  runId: string;
  ts: number;
  kind: LogKind;
  stage: string | null;
  visit: number | null;
  author: string;
  outcome: string | null;
  body: string;
  data: Record<string, unknown> | null;
}

export interface Visit {
  id: number;
  runId: string;
  stage: string;
  n: number;
  started: number;
  ended: number | null;
  outcome: string | null;
  sessionId: string | null;
}

export type SessionState = "idle" | "busy" | "retry" | "error" | "done";

export interface AgentSession {
  sessionId: string;
  /** provider/model the session runs on (null: OpenCode's own default). */
  model: string | null;
  runId: string;
  stage: string;
  parentId: string | null;
  title: string;
  state: SessionState;
  /** Highest log entry id this agent has been shown. */
  seenLogId: number;
  costUsd: number;
  tokens: number;
  created: number;
  updated: number;
}

export type ActivityKind = "prompt" | "text" | "reasoning" | "tool" | "output" | "status" | "error";

/** A condensed agent/command event, kept so the UI can replay a stage. */
export interface Activity {
  id: number;
  runId: string;
  stage: string;
  sessionId: string | null;
  ts: number;
  kind: ActivityKind;
  title: string | null;
  body: string;
  data: Record<string, unknown> | null;
}

export interface Ask {
  id: string;
  runId: string;
  stage: string;
  kind: "gate" | "permission" | "question" | "workspace";
  title: string;
  body: string;
  data: Record<string, unknown> | null;
  created: number;
  resolved: number | null;
  answer: string | null;
}

/** How a run's branch made it into a target branch. */
export interface RunMerge {
  mergeId: string;
  target: string;
  /** true once the merge was applied to the target; false while it waits to be applied. */
  applied: boolean;
  when: number;
  /** "run": a merge run (link /runs/<mergeId>); "legacy": an old merge job (/merges/<mergeId>). */
  via?: "run" | "legacy";
}

/** A run as listed, with its merge state. */
export type RunListItem = Run & { merge?: RunMerge; pipelineStatus?: PipelineStatus };

export interface RunDetail {
  run: Run;
  merge?: RunMerge | null;
  /** Queued runs: whether the pipeline changed since the run was queued. */
  pipelineStatus?: PipelineStatus;
  log: LogEntry[];
  visits: Visit[];
  sessions: AgentSession[];
  asks: Ask[];
}

export interface PipelineSummary {
  id: string;
  name: string;
  description?: string;
  valid: boolean;
  errors: number;
  stages: number;
  updated: number;
}

/** A model OpenCode can run, as shown in the picker. */
export interface ModelOption {
  /** provider/model, the form pipelines use. */
  ref: string;
  providerID: string;
  providerName: string;
  id: string;
  name: string;
  family?: string;
  /** USD per million tokens. */
  costIn?: number;
  costOut?: number;
  costCacheRead?: number;
  context?: number;
  output?: number;
  variants: string[];
  enabled: boolean;
  status: string;
  released?: number;
  tools: boolean;
}

export interface ModelCatalog {
  models: ModelOption[];
  /** OpenCode's own default model (used when nothing is set anywhere). */
  opencodeDefault: string | null;
  fetched: number;
  error?: string;
}

/** Server-wide defaults, editable in the UI. */
export interface Settings {
  /** Model for agent stages that set none (and whose pipeline sets none). */
  defaultModel?: string;
  defaultVariant?: string;
  /** Cost cap for runs whose pipeline sets no limits.max_cost_usd. */
  maxCostUsd?: number;
}

export type MergeItemStatus = "pending" | "merged" | "up-to-date" | "conflict" | "resolving" | "skipped" | "failed";

/** One branch being merged into the integration branch. */
export interface MergeItem {
  branch: string;
  /** The run that produced the branch, if any. */
  runId: string | null;
  title: string;
  status: MergeItemStatus;
  /** Conflicted paths while status is conflict/resolving (kept afterwards for the record). */
  conflicts: string[];
  commit: string | null;
  /** "agent" or "human" when a conflict was resolved. */
  resolvedBy: "agent" | "human" | null;
  error: string | null;
}

export type MergeStatus =
  | "running"
  /** Stopped on a conflict, waiting for a decision. */
  | "conflict"
  /** The merge agent is working on a conflict. */
  | "resolving"
  /** Every branch handled; ready to apply to the target. */
  | "done"
  /** The target branch was fast-forwarded to the result. */
  | "applied"
  | "failed"
  | "cancelled";

export interface MergeJob {
  id: string;
  repo: string;
  /** Branch the result is meant for (e.g. main). */
  target: string;
  /** Commit of the target when the merge started. */
  base: string;
  /** Integration branch the merges happen on. */
  branch: string;
  workspace: string;
  items: MergeItem[];
  status: MergeStatus;
  /** Start the merge agent automatically on every conflict. */
  autoResolve: boolean;
  model?: string;
  variant?: string;
  sessionId: string | null;
  costUsd: number;
  error: string | null;
  created: number;
  updated: number;
}

export interface MergeEvent {
  id: number;
  mergeId: string;
  ts: number;
  kind: ActivityKind | "git" | "system";
  title: string | null;
  body: string;
  data: Record<string, unknown> | null;
}

export interface MergeCandidates {
  repos: string[];
  repo: string;
  /** Branch checked out in the repository (the usual target). */
  current: string | null;
  branches: string[];
  runs: { id: string; title: string; branch: string; status: RunStatus; updated: number }[];
}

export type PhaseStatus =
  | "pending"
  /** Its runs are working. */
  | "running"
  /** Its merge run is merging the runs' branches into the target. */
  | "merging"
  | "merged"
  /** Waiting on a decision: a run or the merge failed. */
  | "blocked";

export interface Phase {
  name: string;
  status: PhaseStatus;
  mergeRunId: string | null;
  /** Runs left out of this phase's merge (skipped, or replaced by a re-run). */
  excluded: string[];
  note: string | null;
}

export type SequenceStatus = "draft" | "running" | "blocked" | "paused" | "done" | "cancelled";

export interface Sequence {
  id: string;
  name: string;
  repo: string;
  /** Branch every phase merges into and every phase's runs branch from. */
  target: string;
  mergePipelineId: string;
  push: PushMode;
  /** Model for the merge runs (default: Gauntlet's default). */
  model?: string;
  variant?: string;
  phases: Phase[];
  /** Index of the phase in progress (== phases.length when done). */
  current: number;
  status: SequenceStatus;
  created: number;
  updated: number;
}

export interface SequenceDetail {
  sequence: Sequence;
  /** Every run in the sequence, merge runs included. */
  runs: Run[];
  /** For queued runs: whether their pipeline changed since they were queued. */
  pipelineStatus?: Record<string, PipelineStatus>;
}

/** Server -> browser live events (SSE). */
export type ServerEvent =
  | { type: "run"; run: Run }
  | { type: "log"; entry: LogEntry }
  | { type: "visit"; visit: Visit }
  | { type: "session"; session: AgentSession }
  | { type: "activity"; activity: Activity }
  | { type: "delta"; runId: string; stage: string; sessionId: string; kind: "text" | "reasoning"; text: string }
  | { type: "ask"; ask: Ask }
  | { type: "pipelines" }
  | { type: "settings"; settings: Settings }
  | { type: "merge"; merge: MergeJob }
  | { type: "sequence"; sequence: Sequence }
  | { type: "merge-event"; event: MergeEvent };
