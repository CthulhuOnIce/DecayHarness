/** Runtime records shared by the engine, the HTTP API and the web UI. Browser-safe. */

export type RunStatus =
  /** Created but not started: no article folder yet (deferred, or waiting for a free slot). */
  | "queued"
  | "running"
  | "paused"
  /** Blocked on a human: a gate decision, a question or a permission request. */
  | "waiting"
  | "succeeded"
  | "failed"
  | "cancelled";

export const TERMINAL: readonly RunStatus[] = ["succeeded", "failed", "cancelled"];
/** Runs that stopped without finishing: they can be retried, re-run, collected or deleted. */
export const STOPPED: readonly RunStatus[] = ["failed", "cancelled"];

/**
 * A run writes one article: a Decaynet page bundle (bundle.json) and its
 * images (images.md) in the run's own folder.
 */
export interface Run {
  id: string;
  pipelineId: string;
  pipelineName: string;
  /** Pipeline YAML as it was when the run was created (or last refreshed while queued). */
  pipelineYaml: string;
  /** The subject, e.g. "Palace Theater". */
  title: string;
  /** The brief: what the article is about and what is already known (markdown). */
  issue: string;
  status: RunStatus;
  /** Stage currently executing (or about to). */
  stage: string | null;
  steps: number;
  costUsd: number;
  /** The article folder (bundle.json, images.md). Empty until the run starts. */
  workspace: string;
  error: string | null;
  created: number;
  updated: number;
  /** The batch the run belongs to. */
  batchId: string | null;
  meta: RunMeta | null;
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
  /** A loop over the subjects: which subject this item is (its place in the run). */
  subject?: number;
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
  /** The model also replaces the models stages name for themselves. */
  allStages?: boolean;
  vars?: Record<string, string>;
}

/** For a queued run: how its snapshot compares with the pipeline file now. */
export type PipelineStatus = "current" | "changed" | "missing" | "invalid";

/** What is known about the subject before research starts. */
export interface Subject {
  name: string;
  kind?: string;
  address?: string;
  notes?: string;
  /**
   * What tells it apart in a run where another subject has the same name
   * ("Office Building · 900-910 Broadway", "Office Building (2)"); set when
   * the run's subjects are read, never searched for. Absent when the name is
   * enough.
   */
  id?: string;
}

/** A subject kept across runs: its research and what you marked in it stay with it. */
export interface SubjectRecord {
  id: string;
  name: string;
  kind?: string;
  address?: string;
  /** Other names it went by. */
  names: string[];
  notes?: string;
  created: number;
  updated: number;
}

/** What a person said about a research result, for one subject. relevant: read it first; wrong: a wrong match, hidden; used: in the article. */
export type SubjectMark = "relevant" | "wrong" | "used";

/** The latest check of a run's bundle, for lists. */
export interface CheckSummary {
  ok: boolean;
  counts: Record<"blocker" | "major" | "minor" | "nit", number>;
  words: number;
  sources: number;
  images: number;
  revision: number | null;
  ts: number;
}

export interface RunMeta {
  /** Its research was copied into its subjects (runs from before subjects were kept). */
  subjectsKept?: boolean;
  overrides?: RunOverrides;
  /** Per stage: visits that no longer count toward max_visits (reset_on_exhausted, loop items). */
  visitBase?: Record<string, number>;
  /** Steps and spend before the last retry: a retried run gets fresh limits. */
  stepBase?: number;
  costBase?: number;
  /** When its model last changed: agent sessions from before it are replaced. */
  modelSince?: number;
  /** How many times it has been retried in place. */
  retries?: number;
  /** State of each loop stage, by stage id. */
  loops?: Record<string, LoopState>;
  /** The bundle the article starts from (an existing page being rewritten), and its images. */
  seed?: unknown;
  seedImages?: string;
  /** The article's subjects: one page each (usually one; several when one writer covers a group). */
  subjects?: Subject[];
  /** Library sources handed to the agents on their first turn. */
  sourceIds?: string[];
  /** Queued for the next free slot (settings.maxConcurrent). */
  autoStart?: boolean;
  lastCheck?: CheckSummary;
  /**
   * What stages saved for later templates (${stage_id.field}), by subject
   * (its name, lower-cased; "" for the run) then by stage.
   */
  values?: Record<string, Record<string, Record<string, string | string[]>>>;
  /** Sources of each page's lifespan (pages can't cite their own from/until), by page name, lower-cased. */
  provenance?: Record<string, { from?: string; until?: string }>;
  /** The article body a compose stage last wrote, per page (a hash), so it can tell whether anyone changed it since. */
  composed?: Record<string, string>;
  /**
   * Run variables (vars stages, a stage's `vars`, or set by hand), by scope:
   * "" for the run, a subject's name (lower-cased) for one subject of several.
   */
  vars?: Record<string, Record<string, string[]>>;
  /**
   * Page fields a person set by hand (Edit details, an edit of the bundle), by
   * page name lower-cased: "summary", "from", "fact:architect"… Stages that fill
   * the page in never overwrite them.
   */
  handEdited?: Record<string, string[]>;
  /** The sources lookup stages have consulted (for the research digest). */
  consulted?: string[];
  /**
   * What a research stage made of each subject (by variable scope: "" in a
   * run of one): a person, an organization or a building, and the sources it
   * couldn't search (and why), for the readback.
   */
  researched?: Record<string, { flow: string; problems: string[]; consulted?: string[] }>;
}

export type LogKind =
  | "issue"
  | "submission"
  | "verdict"
  | "command"
  | "gate"
  | "comment"
  | "transition"
  /** A snapshot of the bundle after a worker's submission. */
  | "revision"
  /** A built-in check of the bundle. */
  | "check"
  | "plan"
  /** A researcher's answer to the question it was given. */
  | "research"
  /** An agent paused to ask the human something. */
  | "question"
  /** The human's answer to a question. */
  | "answer"
  /** What a lookup stage found (aerial photos, newspapers, records…), also in DOSSIER.md. */
  | "lookup"
  /** Details written into the article without an agent (fill stages, lookups and commands that save). */
  | "fill"
  /** A skeleton article a compose stage wrote. */
  | "compose"
  | "vars"
  /** Which way a branch stage went, and why. */
  | "branch"
  | "system";

export interface Finding {
  severity: "blocker" | "major" | "minor" | "nit";
  issue: string;
  file?: string;
  line?: number;
  suggestion?: string;
  /** Where in a bundle: pages[0].conditions[2]. */
  path?: string;
  /** The check that found it (vocabulary, citations…), for built-in checks. */
  rule?: string;
}

/** One entry in a run's conversation log. */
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
  /** What the session's model requests used, in total so far. */
  usage?: TokenUsage | null;
  created: number;
  updated: number;
}

/** Tokens a session's model requests used. `input` counts only uncached input; cached input is in cacheRead. */
export interface TokenUsage {
  requests: number;
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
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
  kind: "gate" | "permission" | "question";
  title: string;
  body: string;
  data: Record<string, unknown> | null;
  created: number;
  resolved: number | null;
  answer: string | null;
}

/** What an `ask` stage shows a person (an Ask's `data.form`). */
export interface AskForm {
  input?: { var: string; label?: string; placeholder?: string; value: string; required: boolean; split: "lines" | "whole" };
  pick?: { var: string; label?: string; options: string[]; ticked: string[]; min: number };
  /** The buttons, in order; the first is the main one. */
  choices: { id: string; label: string }[];
}

/** A person's answer to an `ask` stage. */
export interface AskResponse {
  /** Which button (default: the first). */
  choice?: string;
  text?: string;
  picked?: string[];
}

/** A run as listed. */
export type RunListItem = Run & { pipelineStatus?: PipelineStatus };

/** A snapshot of a run's article, taken after each worker submission. */
export interface RevisionSummary {
  id: number;
  runId: string;
  n: number;
  stage: string | null;
  visit: number | null;
  ts: number;
  summary: string;
  words: number;
  sources: number;
  imageCount: number;
}

export interface Revision extends RevisionSummary {
  bundle: string;
  images: string;
}

export interface RunDetail {
  run: Run;
  /** Queued runs: whether the pipeline changed since the run was queued. */
  pipelineStatus?: PipelineStatus;
  log: LogEntry[];
  visits: Visit[];
  sessions: AgentSession[];
  asks: Ask[];
  revisions: RevisionSummary[];
  batch?: Batch | null;
  /** The subjects it's about, kept across runs (Research › Subjects). */
  subjects?: { id: string; label: string }[];
}

export type BatchStyle = "parallel" | "grouped" | "together";

/** A group of runs started together, e.g. one per page of an export. */
export interface Batch {
  id: string;
  name: string;
  pipelineId: string;
  /**
   * parallel: one run per article, several working at once.
   * grouped: the articles grouped by what ties them (links, streets, places,
   *   names), one run (one writer) per group, the groups working at once.
   * together: one run (one writer) for every article, in one bundle.
   */
  style: BatchStyle;
  /** Shared instructions added to every run's brief. */
  notes: string;
  created: number;
  updated: number;
}

export interface BatchDetail {
  batch: Batch;
  runs: RunListItem[];
  /** Every agent session's usage in the batch, added up. */
  usage?: TokenUsage;
}

export interface PipelineSummary {
  id: string;
  name: string;
  description?: string;
  valid: boolean;
  errors: number;
  stages: number;
  updated: number;
  /** DecayHarness ships this pipeline: "same" as shipped, or "changed" (edited, or older); absent for the user's own. */
  bundled?: "same" | "changed";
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
  /** Who runs it: DecayHarness's own harness (Settings › Models) or OpenCode. */
  backend?: "native" | "opencode";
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
  /** How many runs may work at once; more wait, queued, for a free slot (default 3). */
  maxConcurrent?: number;
  /** A Decaynet site: its vocabulary replaces the built-in one, and agents can search its pages. */
  decaynetUrl?: string;
  /** The `site` written into exported bundles, e.g. "Decaynet NWI". */
  siteName?: string;
  /** Hours cached responses stay fresh, by kind: site (the Decaynet API) and web (decay_fetch, preloads). 0: don't cache. */
  cacheTtlHours?: { site?: number; web?: number };
  /**
   * Keys for sources that need one (Settings › Sources). Kept on the server:
   * the API and the browser only ever see `true` for a key that is set.
   */
  sourceKeys?: { google?: string | true; flickr?: string | true; dpla?: string | true };
  /** Sources turned off: lookups and decay_lookup refuse them. */
  disabledSources?: string[];
  /** Where the subjects are, e.g. "Gary, Indiana": added to addresses that don't say, and offered to lookups as ${region}. */
  region?: string;
  /**
   * Model providers DecayHarness calls itself (its own harness, no OpenCode):
   * their models show as `<id>/<model>`. Keys stay on the server; the API shows `true`.
   */
  providers?: ProviderConfig[];
}

/** A model provider for DecayHarness's own harness. */
export interface ProviderConfig {
  /** The first part of its model refs, e.g. "claude" in claude/claude-opus-5-6. */
  id: string;
  name: string;
  /** anthropic: the Claude API. openai: the OpenAI-style chat API (DeepSeek, OpenAI, OpenRouter, Ollama, LM Studio, llama.cpp…). */
  kind: "anthropic" | "openai";
  /** Leave out for the Claude API; e.g. https://api.deepseek.com, http://localhost:11434/v1. */
  baseUrl?: string;
  key?: string | true;
  /** Models to offer when the provider can't list them (or to add to its list). */
  models?: string[];
  /** USD per million tokens, by model id (in, out, cached input read). */
  prices?: Record<string, { in: number; out: number; cacheRead?: number }>;
  /** Most output tokens per request (OpenAI-style providers; default 16384). */
  maxOutput?: number;
  /** Claude: offer the API's own web search tool (default on). */
  webSearch?: boolean;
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
  | { type: "revision"; revision: RevisionSummary }
  | { type: "batch"; batch: Batch }
  | { type: "batch-deleted"; id: string }
  | { type: "run-deleted"; id: string }
  | { type: "vars"; runId: string }
  | { type: "research"; runId: string };
