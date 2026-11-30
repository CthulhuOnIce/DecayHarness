/**
 * The run state machine.
 *
 * A run writes one article. It walks the pipeline graph one stage at a time;
 * each stage execution (a "visit") produces an outcome, and the stage's `on`
 * table routes the outcome to the next stage. Agents write the Decaynet bundle
 * in the run's article folder; every submission becomes a revision, check
 * stages validate it, and everything that happens is appended to the run's
 * conversation log. Several runs work at once, up to settings.maxConcurrent.
 */
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
import type { AgentBackend } from "../backends/types";
import { type Bundle, type BundleSource, asBundle, bundleDelta, bundleStats, mergeBundles, pageName, parseBundleText } from "../core/bundle";
import { type CheckReport, type CheckRules, type SiteLink, checkBundle, formatReport, siteLinkTargets } from "../core/checks";
import { parseImageDoc } from "../core/imagedoc";
import { type ApplyOptions, type EditSection, type PageForm, applyPageEdit, pageForm, pageIndex, patchForm } from "../core/edit";
import {
  type AgentStage,
  type CheckStage,
  type CommandStage,
  type GateStage,
  type LoopStage,
  type Pipeline,
  expandVars,
  permissionRules,
  stageContext,
  stagePermissions,
  startStage,
} from "../core/schema";
import type { Ask, Batch, BatchStyle, Finding, LogEntry, LoopItem, LoopState, Run, ServerEvent, Subject, Visit } from "../core/types";
import { loopBody, loopBriefStages, loopOf } from "../core/graph";
import { TERMINAL } from "../core/types";
import { findModel, suggestModels } from "../core/models";
import type { ModelCatalog, PipelineStatus, RunMeta, RunOverrides, Settings } from "../core/types";
import { DEFAULT_VOCABULARY, type Vocabulary, describeVocabulary, fromDecaynet } from "../core/vocabulary";
import { hasErrors, loadPipeline, serialize, setIn } from "../core/yamlio";
import { IMAGES_FILE, BUNDLE_FILE, PLACE_FILE, PLACE_JSON, prepareArticle, readArticle, truncateMiddle } from "./article";
import { type Place, buildPlace, formatPlace } from "../core/place";
import { SettingsStore } from "./settings";
import { HttpCache } from "./cache";
import { type LibrarySource, Library } from "./library";
import { bodyToText } from "./text";
import { Bus } from "./bus";
import { runCommand } from "./command";
import type { PipelineRepo } from "./pipelines";
import { TOOL_NAMES, answersPrompt, briefable, briefingPrompt, composePrompt, finishTool, formatEntry, formatFindings, nudge, stepBriefable } from "./prompts";
import type { Store } from "./store";

export interface EngineOptions {
  store: Store;
  backend: AgentBackend;
  pipelines: PipelineRepo;
  dataDir: string;
  /** Where article folders go when a pipeline doesn't say (default <data>/articles). */
  articlesDir?: string;
  /** DecayHarness's own guides/ folder (FORMAT.md and the bundled guides). */
  guidesDir?: string;
  /** Base URL agents use to reach DecayHarness's MCP endpoint, e.g. http://127.0.0.1:7319 */
  mcpBaseUrl?: () => string | undefined;
  /** Server-wide defaults (default model, cost cap, concurrency, Decaynet site). */
  settings?: SettingsStore;
  /** For talking to the Decaynet site (tests pass a fake). */
  fetch?: typeof fetch;
}

const CATALOG_TTL = 60_000;
const VOCAB_TTL = 10 * 60_000;
export const DEFAULT_CONCURRENCY = 3;
const MAX_BUNDLE_IN_TOOL = 40_000;

export interface CreateRun {
  pipelineId: string;
  title: string;
  issue: string;
  yaml?: string;
  /** Model for every agent stage that doesn't name its own (overrides the pipeline default). */
  model?: string;
  variant?: string;
  /** Extra pipeline vars for this run (baked into its snapshot). */
  vars?: Record<string, string>;
  /** Create it queued: no folder until it is started. */
  deferred?: boolean;
  batchId?: string | null;
  /** An existing bundle the article starts from (a page being rewritten). */
  seed?: unknown;
  seedImages?: string;
  /** What the article is about: one page each (several when one writer covers a group). */
  subjects?: Subject[];
  /** Sources to hand the agents: library ids, or URLs (fetched into the library). */
  sources?: string[];
  meta?: RunMeta | null;
}

/** One article of a batch. */
export interface BatchItem {
  title: string;
  issue?: string;
  seed?: unknown;
  seedImages?: string;
  subject?: Subject;
}

export interface CreateBatch {
  name: string;
  pipelineId: string;
  /** parallel (default): a run per article. together: one run writes them all. orchestrated: one orchestrator run starts them. */
  style?: BatchStyle;
  /** Added to every run's brief. */
  notes?: string;
  model?: string;
  variant?: string;
  items: BatchItem[];
  /** Start now (each run waits for a free slot); otherwise the runs stay queued. */
  start?: boolean;
  /** Sources for every article: library ids, or URLs (fetched into the library). */
  sources?: string[];
}

/** Outcome reported by an agent tool call or forced by a human. */
interface Signal {
  outcome: string;
  summary: string;
  findings?: Finding[];
  /** Planner output. */
  plan?: string;
  steps?: string[];
  briefs?: Record<string, string>;
  /** Planner: per-step instructions, by stage id (aligned with steps). */
  stepBriefs?: (Record<string, string> | null)[];
  /** Researcher output. */
  answer?: string;
  sources?: string[];
  confidence?: "high" | "medium" | "low";
  /** Reviewer: fix steps for a loop the work is sent back to. */
  todos?: string[];
  forcedBy?: string;
}

/** What a stage hands to a loop it sends work back to: becomes fix items. */
interface Handoff {
  kind: "review" | "human" | "command";
  todos: string[];
  summary: string;
  findings: Finding[];
}

class Stop extends Error {
  constructor(readonly reason: "pause" | "cancel" | "timeout") {
    super(reason);
  }
}

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (v: T) => void;
}
function deferred<T>(): Deferred<T> {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((r) => (resolve = r));
  return { promise, resolve };
}

interface LiveRun {
  abort: AbortController;
  stopReason?: "pause" | "cancel";
  softPause: boolean;
  activeStage: string | null;
  activeSession: string | null;
  signal: Signal | null;
  gate?: { askId: string; wait: Deferred<{ approve: boolean; comment: string }> };
  /** An agent stage paused on its own questions to the human. */
  question?: { stage: string; wait: Deferred<void> };
  /** Questions asked during the current visit. */
  asked: number;
  /** Set by the stage that just ran, for a loop it routes to. */
  handoff?: Handoff | null;
  /** The cost cap stopped this run. */
  costHalted?: boolean;
  /** An orchestrator asked to wait for the articles it started (decay_wait). */
  wantsChildren?: "all" | "any";
  childWait?: { ready: () => boolean; wait: Deferred<void> };
  loop: Promise<void>;
}

export class Engine {
  readonly bus = new Bus<ServerEvent>();
  private live = new Map<string, LiveRun>();
  private sessionRun = new Map<string, { runId: string; stage: string }>();
  readonly store: Store;
  readonly backend: AgentBackend;
  readonly pipelines: PipelineRepo;
  readonly settings: SettingsStore;
  private catalog: ModelCatalog | null = null;
  private vocab: Vocabulary | null = null;
  private linkCache = new Map<string, { at: number; v: SiteLink }>();
  private pumping = false;
  private pumpAgain = false;
  private stopped = false;
  private readonly http: typeof fetch;
  /** Everything fetched from the site and the web, shared by every run. */
  readonly cache: HttpCache;
  /** Every source any article cited, preloaded or fetched, searchable. */
  readonly library: Library;
  private siteFetch: typeof fetch;

  constructor(private opts: EngineOptions) {
    this.settings = opts.settings ?? new SettingsStore();
    this.store = opts.store;
    this.backend = opts.backend;
    this.pipelines = opts.pipelines;
    this.http = opts.fetch ?? fetch;
    this.cache = new HttpCache(this.store.db, () => this.http, () => this.settings.get().cacheTtlHours ?? {});
    this.library = new Library(this.store.db);
    this.siteFetch = this.cache.fetcher("site");
  }

  async start(): Promise<void> {
    await this.backend.connect({
      activity: (a) => {
        const act = this.store.addActivity({ ...a, title: a.title ?? null, data: a.data ?? null });
        this.bus.emit({ type: "activity", activity: act });
      },
      delta: (d) => this.bus.emit({ type: "delta", ...d }),
      session: (s) => this.onSession(s),
      permission: (p) => this.onPermission(p),
      tool: (runId, name, args) => this.handleTool(runId, name, args),
      owner: (sessionId) => this.sessionRun.get(sessionId),
    });
    // Anything that was mid-flight when DecayHarness stopped is paused, not lost.
    for (const run of this.store.runsWithStatus("running", "waiting")) {
      this.store.discardOpenVisits(run.id);
      this.setRun(run.id, { status: "paused" });
      this.log(run.id, { kind: "system", body: "DecayHarness restarted while this run was active. Resume to continue from the current stage." });
    }
    for (const s of this.store.db.query("SELECT session_id, run_id, stage FROM sessions").all() as { session_id: string; run_id: string; stage: string }[]) {
      this.sessionRun.set(s.session_id, { runId: s.run_id, stage: s.stage });
    }
    void this.pump();
  }

  async stop(): Promise<void> {
    this.stopped = true;
    for (const [id, l] of this.live) {
      l.stopReason = "pause";
      l.abort.abort();
      await l.loop.catch(() => {});
      this.live.delete(id);
    }
    await this.backend.close();
  }

  // -------------------------------------------------------------------------
  // Public API
  // -------------------------------------------------------------------------

  /**
   * The pipeline as a run sees it: the file (or given YAML) with the run's own
   * choices (model, vars) baked in, so the run page shows exactly what runs.
   */
  private snapshot(base: string, o: RunOverrides): { yaml: string; pipeline: Pipeline } {
    let yaml = base;
    const overrides: [string[], unknown][] = [];
    if (o.model) overrides.push([["opencode", "model"], o.model], [["opencode", "variant"], o.variant]);
    for (const [k, v] of Object.entries(o.vars ?? {})) overrides.push([["vars", k], v]);
    if (overrides.length) {
      const { doc } = loadPipeline(yaml);
      if (!doc.errors.length) {
        for (const [path, v] of overrides) setIn(doc, path, v);
        yaml = serialize(doc);
      }
    }
    const { pipeline, diagnostics } = loadPipeline(yaml);
    if (!pipeline || hasErrors(diagnostics)) {
      const first = diagnostics.find((d) => d.severity === "error");
      throw new Error(`pipeline has errors${first ? `: ${first.message}${first.line ? ` (line ${first.line})` : ""}` : ""}`);
    }
    return { yaml, pipeline };
  }

  async createRun(input: CreateRun): Promise<Run> {
    const overrides: RunOverrides = {
      ...(input.model ? { model: input.model, ...(input.variant ? { variant: input.variant } : {}) } : {}),
      ...(input.vars && Object.keys(input.vars).length ? { vars: input.vars } : {}),
    };
    const title = input.title.trim();
    if (!title) throw new Error("a run needs a title (the article's subject)");
    const { yaml, pipeline } = this.snapshot(input.yaml ?? this.pipelines.read(input.pipelineId), overrides);
    await this.checkModels(pipeline);
    if (input.batchId && !this.store.getBatch(input.batchId)) throw new Error(`batch ${input.batchId} not found`);
    const sourceIds = input.sources?.length ? (await this.preload(input.sources)).map((x) => x.id) : [];
    const id = newId();
    const now = Date.now();
    const meta: RunMeta = {
      ...input.meta,
      ...(Object.keys(overrides).length ? { overrides } : {}),
      ...(input.seed !== undefined ? { seed: input.seed } : {}),
      ...(input.seedImages ? { seedImages: input.seedImages } : {}),
      ...(input.subjects?.length ? { subjects: input.subjects } : {}),
      ...(sourceIds.length ? { sourceIds: [...new Set([...(input.meta?.sourceIds ?? []), ...sourceIds])] } : {}),
    };
    const run = this.store.insertRun({
      id,
      pipelineId: input.pipelineId,
      pipelineName: pipeline.name,
      pipelineYaml: yaml,
      title,
      issue: input.issue,
      status: "queued",
      stage: startStage(pipeline),
      steps: 0,
      costUsd: 0,
      workspace: "",
      error: null,
      created: now,
      updated: now,
      batchId: input.batchId ?? null,
      meta: Object.keys(meta).length ? meta : null,
    });
    this.bus.emit({ type: "run", run });
    this.log(id, { kind: "issue", author: "human", body: `# ${run.title}\n\n${run.issue}`.trim() });
    if (input.deferred) {
      this.log(id, { kind: "system", body: "Queued. The article folder is created when the run starts." });
      return run;
    }
    try {
      return await this.startRun(id);
    } catch (err) {
      this.store.deleteRun(id);
      throw err;
    }
  }

  /** A queued run's own choices; runs queued before they were recorded get them inferred from their snapshot. */
  private overridesOf(run: Run): RunOverrides {
    if (run.meta?.overrides) return run.meta.overrides;
    const o: RunOverrides = {};
    try {
      const mine = loadPipeline(run.pipelineYaml).pipeline;
      const file = loadPipeline(this.pipelines.read(run.pipelineId)).pipeline;
      if (mine && file) {
        if (mine.opencode.model && mine.opencode.model !== file.opencode.model) Object.assign(o, { model: mine.opencode.model, variant: mine.opencode.variant });
        const vars = Object.fromEntries(Object.entries(mine.vars).filter(([k, v]) => file.vars[k] !== v));
        if (Object.keys(vars).length) o.vars = vars;
      }
    } catch {}
    return o;
  }

  /** For a queued run: does its snapshot still match the pipeline file? */
  pipelineStatus(run: Run): PipelineStatus {
    let file: string;
    try {
      file = this.pipelines.read(run.pipelineId);
    } catch {
      return "missing";
    }
    try {
      return this.snapshot(file, this.overridesOf(run)).yaml === run.pipelineYaml ? "current" : "changed";
    } catch {
      return "invalid";
    }
  }

  /**
   * Change a queued run before it starts: re-read its pipeline (picking up
   * edits made since it was queued), or switch it to another pipeline, and
   * edit its title, issue or model. Nothing has run yet, so this is safe.
   */
  async updateQueuedRun(
    runId: string,
    patch: { pipelineId?: string; title?: string; issue?: string; model?: string | null; variant?: string | null },
  ): Promise<Run> {
    const run = this.mustRun(runId);
    if (run.status !== "queued") throw new Error(`only queued runs can be changed (this one is ${run.status})`);
    const o: RunOverrides = { ...this.overridesOf(run) };
    if (patch.model !== undefined) {
      delete o.model;
      delete o.variant;
      if (patch.model) Object.assign(o, { model: patch.model, ...(patch.variant ? { variant: patch.variant } : {}) });
    }
    const pipelineId = patch.pipelineId?.trim() || run.pipelineId;
    let base: string;
    try {
      base = this.pipelines.read(pipelineId);
    } catch {
      throw new Error(`there is no "${pipelineId}" pipeline`);
    }
    const { yaml, pipeline } = this.snapshot(base, o);
    await this.checkModels(pipeline);
    const title = patch.title !== undefined ? patch.title.trim() : run.title;
    if (!title) throw new Error("a run needs a title");
    const issue = patch.issue !== undefined ? patch.issue : run.issue;

    const notes: string[] = [];
    if (pipelineId !== run.pipelineId) notes.push(`Switched from **${run.pipelineName}** to **${pipeline.name}**.`);
    else if (yaml !== run.pipelineYaml) notes.push(`Now uses the current version of **${pipeline.name}**.`);
    if (patch.model !== undefined && (o.model ?? null) !== (run.meta?.overrides?.model ?? null)) notes.push(o.model ? `Model: ${o.model}${o.variant ? ` (${o.variant})` : ""}.` : "Model: the pipeline's.");
    if (title !== run.title || issue !== run.issue) {
      notes.push(title !== run.title && issue !== run.issue ? "Title and issue edited." : title !== run.title ? "Title edited." : "Issue edited.");
      const entry = this.store.log(runId).find((e) => e.kind === "issue");
      if (entry) this.store.updateLogBody(entry.id, `# ${title}\n\n${issue}`.trim());
    }
    const updated = this.setRun(runId, {
      pipelineId,
      pipelineName: pipeline.name,
      pipelineYaml: yaml,
      stage: startStage(pipeline),
      title,
      issue,
      meta: { ...run.meta, overrides: Object.keys(o).length ? o : undefined },
    });
    if (notes.length) this.log(runId, { kind: "system", body: notes.join(" ") });
    return updated;
  }

  /**
   * Start a queued run: create its article folder and launch it. With every
   * slot taken (settings.maxConcurrent), it waits, queued, for the next free
   * one; `force` starts it regardless.
   */
  async startRun(runId: string, opts: { force?: boolean } = {}): Promise<Run> {
    const run = this.mustRun(runId);
    if (run.status !== "queued") throw new Error(`run is ${run.status}, not queued`);
    const p = this.pipelineOf(run);
    await this.checkModels(p);
    const running = this.store.runsWithStatus("running").length;
    const max = this.maxConcurrent();
    if (!opts.force && running >= max) {
      if (run.meta?.autoStart) return run;
      this.log(runId, { kind: "system", body: `Waiting for a free slot: ${running} of ${max} runs are working. It starts on its own when one finishes.` });
      return this.setRun(runId, { meta: { ...run.meta, autoStart: true } });
    }
    const vocabulary = await this.vocabulary();
    const dir = prepareArticle({
      root: this.articleRoot(p),
      runId: run.id,
      title: run.title,
      seed: run.meta?.seed,
      seedImages: run.meta?.seedImages,
      subjects: run.meta?.subjects,
      format: this.formatCard(),
      vocabulary: describeVocabulary(vocabulary),
    });
    const wasQueued = this.store.log(runId).some((e) => e.kind === "system" && (e.body.startsWith("Queued.") || e.body.startsWith("Waiting for a free slot")));
    const { autoStart: _, ...meta } = run.meta ?? {};
    const started = this.setRun(runId, { status: "running", workspace: dir, meta: Object.keys(meta).length ? meta : null });
    this.log(runId, { kind: "system", body: `${wasQueued ? "Started" : "Article folder"}: \`${dir}\`` });
    await this.attachTools(started);
    this.launch(runId);
    return started;
  }

  /** Where this pipeline's article folders go. */
  private articleRoot(p: Pipeline): string {
    const configured = p.article.dir;
    if (configured) return isAbsolute(configured) ? configured : resolve(this.pipelines.dir, configured);
    return this.opts.articlesDir ?? join(this.opts.dataDir, "articles");
  }

  maxConcurrent(): number {
    return this.settings.get().maxConcurrent ?? DEFAULT_CONCURRENCY;
  }

  /**
   * Start queued runs that are waiting for a slot, oldest first, while slots
   * are free. Called whenever a run stops working (finishes, pauses, waits on a
   * human) and when the limit is raised.
   */
  async pump(): Promise<void> {
    if (this.stopped) return;
    if (this.pumping) {
      this.pumpAgain = true;
      return;
    }
    this.pumping = true;
    try {
      do {
        this.pumpAgain = false;
        while (!this.stopped && this.store.runsWithStatus("running").length < this.maxConcurrent()) {
          const next = this.store.waitingForSlot()[0];
          if (!next) break;
          try {
            await this.startRun(next.id, { force: true });
          } catch (err) {
            const { autoStart: _, ...meta } = next.meta ?? {};
            this.setRun(next.id, { meta });
            this.fail(next.id, `could not start: ${(err as Error).message}`);
          }
        }
      } while (this.pumpAgain);
    } finally {
      this.pumping = false;
    }
  }

  resume(runId: string): Run {
    const run = this.mustRun(runId);
    if (TERMINAL.includes(run.status)) throw new Error(`run is ${run.status}`);
    if (run.status === "queued") throw new Error("the run hasn't started yet; start it instead");
    if (this.live.has(runId)) {
      const l = this.live.get(runId)!;
      l.softPause = false;
      return this.setRun(runId, { status: l.gate || l.question || this.store.openAsks(runId, "permission").length ? "waiting" : "running" });
    }
    const updated = this.setRun(runId, { status: "running", error: null });
    this.log(runId, { kind: "system", body: "Run resumed." });
    void this.attachTools(updated).then(() => this.launch(runId));
    return updated;
  }

  /** Soft pause stops after the current stage; hard pause interrupts it (it re-runs on resume). */
  pause(runId: string, hard = false): Run {
    const run = this.mustRun(runId);
    const l = this.live.get(runId);
    if (!l) return run;
    l.softPause = true;
    if (hard) {
      l.stopReason = "pause";
      l.abort.abort();
    }
    this.log(runId, { kind: "system", body: hard ? "Paused (current stage interrupted; it will re-run on resume)." : "Pausing after the current stage." });
    return hard ? this.setRun(runId, { status: "paused" }) : run;
  }

  async cancel(runId: string): Promise<Run> {
    const run = this.mustRun(runId);
    if (TERMINAL.includes(run.status)) return run;
    if (run.status === "queued") {
      this.log(runId, { kind: "system", body: "Cancelled before it started." });
      const { autoStart: _, ...meta } = run.meta ?? {};
      return this.setRun(runId, { status: "cancelled", meta });
    }
    const l = this.live.get(runId);
    if (l) {
      l.stopReason = "cancel";
      l.abort.abort();
      await l.loop.catch(() => {});
    }
    for (const a of this.store.openAsks(runId)) {
      if (a.kind === "permission") continue;
      const closed = this.store.resolveAsk(a.id, "cancelled");
      if (closed) this.bus.emit({ type: "ask", ask: closed });
    }
    this.log(runId, { kind: "system", body: "Run cancelled." });
    const out = this.setRun(runId, { status: "cancelled" });
    for (const k of this.store.children(runId)) if (!TERMINAL.includes(k.status)) await this.cancel(k.id);
    await this.detachTools(out);
    return out;
  }

  comment(runId: string, body: string, author = "human"): LogEntry {
    this.mustRun(runId);
    return this.log(runId, { kind: "comment", author, body });
  }

  /** Human override: end the active stage with a chosen outcome. */
  force(runId: string, outcome: string, comment: string): void {
    const l = this.live.get(runId);
    if (!l?.activeStage) throw new Error("no stage is running");
    const p = this.pipelineOf(this.mustRun(runId));
    const valid = new Set(Object.keys((p.stages[l.activeStage] as { on?: object }).on ?? {}));
    if (!valid.has(outcome)) throw new Error(`stage ${l.activeStage} has no route for "${outcome}"`);
    l.signal = { outcome, summary: comment || `Forced to ${outcome} by a human.`, forcedBy: "human" };
    const type = p.stages[l.activeStage]!.type;
    for (const q of this.store.openAsks(runId, "question").filter((q) => q.stage === l.activeStage)) {
      const closed = this.store.resolveAsk(q.id, "(skipped: a human forced the stage's outcome)");
      if (closed) this.bus.emit({ type: "ask", ask: closed });
    }
    if (l.question) l.question.wait.resolve();
    else if (l.gate) l.gate.wait.resolve({ approve: outcome === "pass", comment });
    if (l.question || l.gate) return;
    if (type === "command") l.abort.abort("forced");
    else if (l.activeSession) void this.backend.interrupt(l.activeSession);
  }

  decideGate(askId: string, approve: boolean, comment: string): Ask {
    const ask = this.store.getAsk(askId);
    if (!ask || ask.kind !== "gate") throw new Error("no such gate");
    const l = this.live.get(ask.runId);
    if (!l?.gate || l.gate.askId !== askId) throw new Error("that gate is not waiting (is the run paused?)");
    l.gate.wait.resolve({ approve, comment });
    return this.store.getAsk(askId)!;
  }

  async answerPermission(askId: string, allow: boolean): Promise<Ask> {
    const ask = this.store.getAsk(askId);
    if (!ask || ask.kind !== "permission" || ask.resolved) throw new Error("no open permission request");
    const d = ask.data as { sessionId: string; requestId: string };
    await this.backend.replyPermission(d.sessionId, d.requestId, allow ? "allow" : "deny");
    const done = this.store.resolveAsk(askId, allow ? "allow" : "deny")!;
    this.bus.emit({ type: "ask", ask: done });
    this.log(ask.runId, { kind: "system", stage: ask.stage, body: `${allow ? "Allowed" : "Denied"}: ${ask.title}` });
    const run = this.mustRun(ask.runId);
    if (run.status === "waiting" && !this.store.openAsks(ask.runId).length) this.setRun(ask.runId, { status: "running" });
    return done;
  }

  /** A human answers an agent's question. Works while the run is paused too; it is delivered on resume. */
  answerQuestion(askId: string, answer: string): Ask {
    const ask = this.store.getAsk(askId);
    if (!ask || ask.kind !== "question") throw new Error("no such question");
    if (ask.resolved) throw new Error("that question was already answered");
    const run = this.mustRun(ask.runId);
    if (TERMINAL.includes(run.status)) throw new Error(`run is ${run.status}`);
    const text = answer.trim();
    if (!text) throw new Error("the answer is empty");
    const done = this.store.resolveAsk(askId, text)!;
    this.bus.emit({ type: "ask", ask: done });
    this.log(ask.runId, { kind: "answer", stage: ask.stage, author: "human", body: text, data: { askId, question: ask.body } });
    const l = this.live.get(ask.runId);
    const stillOpen = this.store.openAsks(ask.runId, "question").some((q) => q.stage === ask.stage);
    if (l?.question && l.question.stage === ask.stage && !stillOpen) l.question.wait.resolve();
    return done;
  }

  /** Called by the MCP endpoint (and the mock backend) when an agent uses a DecayHarness tool. */
  async handleTool(runId: string, rawName: string, args: Record<string, unknown>): Promise<string> {
    const name = rawName.replace(/^(decay|decayharness)[_.]/, "");
    const run = this.store.getRun(runId);
    if (!run) return "Unknown DecayHarness run.";
    if (name === "log") return this.store.log(runId).map(formatEntry).join("\n\n---\n\n") || "The conversation is empty.";
    // Reference tools: any agent, any time.
    if (name === "vocabulary") return describeVocabulary(await this.vocabulary());
    if (name === "check") {
      const p = this.pipelineOf(run);
      const r = await this.checkRun(run, this.rulesFor(p, String(args.stage ?? "") || undefined));
      return `${formatReport(r)}\n\n${r.ok ? "The bundle passes these checks." : "Fix the findings above (in bundle.json / images.md), then check again."}`;
    }
    if (name === "search") return this.siteSearch(String(args.query ?? args.q ?? ""), args.kinds);
    if (name === "page") return this.sitePage(String(args.slug ?? ""));
    if (name === "nearby") return this.nearby(run, args);
    if (name === "sources") return this.searchSourcesTool(String(args.query ?? args.q ?? ""), args.kind ? String(args.kind) : undefined);
    if (name === "source") return this.readSourceTool(String(args.id ?? ""), Number(args.offset ?? 0));
    if (name === "fetch") return this.fetchTool(run, String(args.url ?? ""), Number(args.offset ?? 0), args.refresh === true);
    if (name === "runs") return this.childrenStatus(runId) ?? "You haven't started any articles yet.";
    if (name === "read") return this.readChild(runId, String(args.run ?? args.id ?? ""));

    const l = this.live.get(runId);
    if (!l?.activeStage) return "No DecayHarness stage is waiting on this tool right now.";
    const stage = this.pipelineOf(run).stages[l.activeStage];
    if (stage?.type === "loop") {
      if (name !== "brief") return `You are this loop's briefing agent: finish with ${TOOL_NAMES.brief}.`;
      if (l.signal) return "Already recorded for this item. End your turn now.";
      const allowed = loopBriefStages(this.pipelineOf(run), l.activeStage);
      const { briefs, unknown } = parseBriefs(args.briefs, allowed);
      if (!Object.keys(briefs).length) return `Give \`briefs\`: an object with instructions for each of ${allowed.join(", ")}, keyed by stage id.`;
      l.signal = { outcome: "briefed", summary: String(args.summary ?? "").trim(), briefs };
      const missing = allowed.filter((a) => !briefs[a]);
      return (
        `Instructions recorded for ${Object.keys(briefs).join(", ")}. End your turn now.` +
        (missing.length ? ` (No instructions for ${missing.join(", ")}: they'll work from the item alone.)` : "") +
        (unknown.length ? ` Ignored: ${unknown.join(", ")}.` : "")
      );
    }
    if (stage?.type !== "agent") return "The active stage is not an agent stage.";
    if (l.signal) return "Already recorded for this round. End your turn now.";
    const role = stage.role;
    const wrongRole = (want: string) => `This stage is a ${role}; finish with ${finishTool(stage)} instead of ${want}.`;
    const pending = this.store.openAsks(runId, "question").some((q) => q.stage === l.activeStage);

    if (name === "ask") {
      if (!stage.ask_human) return "Asking the human is disabled for this stage. Make your best judgement, state the assumption in your final summary, and continue.";
      if (l.asked >= stage.max_questions)
        return `You have used all ${stage.max_questions} questions for this round. Make your best judgement, state your assumptions, and continue.`;
      const question = String(args.question ?? "").trim();
      if (!question) return "A non-empty `question` is required.";
      const context = String(args.context ?? "").trim();
      const options = Array.isArray(args.options) ? args.options.map((o) => String(o).trim()).filter(Boolean).slice(0, 8) : [];
      l.asked++;
      const askId = newId();
      const ask = this.store.addAsk({
        id: askId,
        runId,
        stage: l.activeStage,
        kind: "question",
        title: firstLine(question),
        body: question,
        data: { context, options, sessionId: l.activeSession, delivered: false },
      });
      this.bus.emit({ type: "ask", ask });
      this.log(runId, {
        kind: "question",
        stage: l.activeStage,
        author: stage.title ?? l.activeStage,
        body: question,
        data: { askId, context, options },
      });
      return "Your question is posted to the conversation and the run is paused for the human. End your turn now; the answer will arrive as your next message.";
    }

    if (name === "spawn" || name === "wait" || name === "done") {
      if (role !== "orchestrator") return `Only an orchestrator can ${name === "spawn" ? "start articles" : name === "wait" ? "wait for articles" : "finish with decay_done"}; finish with ${finishTool(stage)}.`;
      if (name === "spawn") return this.spawnChild(run, stage, args);
      const kids = this.store.children(runId);
      const active = kids.filter((k) => !TERMINAL.includes(k.status));
      if (name === "wait") {
        if (!active.length) return kids.length ? `All ${kids.length} of your articles have finished.\n\n${this.childrenStatus(runId)}` : "You haven't started any articles to wait for.";
        l.wantsChildren = String(args.for ?? "all") === "any" ? "any" : "all";
        return `Waiting for ${l.wantsChildren === "any" ? "the next of" : "all"} your ${active.length} running article${active.length === 1 ? "" : "s"}. End your turn now; you'll hear how they went.`;
      }
      if (pending) return "You have an unanswered question in the conversation. End your turn and wait for the answer before finishing.";
      const summary = String(args.summary ?? "").trim();
      if (!summary) return "A non-empty `summary` is required: which articles you started, how they went, and what's left.";
      if (active.length && args.leave_running !== true) return `${active.length} of your articles are still working (${active.map((k) => `"${k.title}"`).join(", ")}). Wait for them with decay_wait, or pass leave_running: true.`;
      l.signal = { outcome: "done", summary };
      return "Recorded. End your turn now.";
    }

    const finishing = name === "submit" || name === "verdict" || name === "plan" || name === "answer";
    if (finishing && pending) return "You have an unanswered question in the conversation. End your turn and wait for the answer before finishing.";

    if (name === "submit") {
      if (role !== "worker") return wrongRole(TOOL_NAMES.submit);
      const summary = String(args.summary ?? "").trim();
      if (!summary) return "A non-empty `summary` is required.";
      // The work is the bundle: one that can't be read isn't a submission.
      const files = readArticle(run.workspace);
      if (!files.exists) return `There is no ${BUNDLE_FILE} in ${run.workspace}. Write the bundle there, then call ${TOOL_NAMES.submit} again.`;
      const parsed = parseBundleText(files.bundle);
      if (!parsed.bundle) return `${BUNDLE_FILE} is ${parsed.error}. Fix it so Decaynet can read it, then call ${TOOL_NAMES.submit} again.`;
      if (!parsed.bundle.pages.length) return `${BUNDLE_FILE} has no pages. The article goes under "pages": [ { "name": …, "kind": …, "article": … } ]. Fix it, then call ${TOOL_NAMES.submit} again.`;
      l.signal = { outcome: "submitted", summary };
      return "Submission recorded and posted to the conversation; the bundle is saved as a new revision. End your turn now; the next stage will pick it up.";
    }
    if (name === "verdict") {
      if (role !== "reviewer") return wrongRole(TOOL_NAMES.verdict);
      const verdict = String(args.verdict ?? "").trim().toLowerCase();
      if (!stage.verdicts.includes(verdict)) return `verdict must be one of: ${stage.verdicts.join(", ")}`;
      const findings = parseFindings(args.findings);
      const summary = String(args.summary ?? "").trim();
      if (!summary && !findings.length) return "Give a `summary` (and `findings` when not passing).";
      const todos = parseSteps(args.todos);
      l.signal = { outcome: verdict, summary, findings, ...(todos.length ? { todos } : {}) };
      return `Verdict "${verdict}" recorded. End your turn now.`;
    }
    if (name === "answer") {
      if (role !== "researcher") return wrongRole(TOOL_NAMES.answer);
      const answer = String(args.answer ?? "").trim();
      if (!answer) return "A non-empty `answer` (markdown) is required.";
      const sources = parseSteps(args.sources);
      const c = String(args.confidence ?? "").trim().toLowerCase();
      const confidence = c === "high" || c === "medium" || c === "low" ? c : undefined;
      const summary = String(args.summary ?? "").trim() || firstLine(answer.replace(/^#+\s*/, ""));
      l.signal = { outcome: "answered", summary, answer, sources, confidence };
      return "Answer recorded and posted to the conversation. End your turn now.";
    }
    if (name === "plan") {
      if (role !== "planner") return wrongRole(TOOL_NAMES.plan);
      const plan = String(args.plan ?? "").trim();
      if (!plan) return "A non-empty `plan` (markdown) is required.";
      const p = this.pipelineOf(run);
      const stepAllowed = stepBriefable(p, l.activeStage);
      const parsed = parsePlanSteps(args.steps, stepAllowed);
      let { steps, stepBriefs } = parsed;
      const max = stage.max_plan_steps;
      const cut = max && steps.length > max ? steps.length - max : 0;
      if (cut) {
        steps = steps.slice(0, max);
        stepBriefs = stepBriefs.slice(0, max);
      }
      const summary = String(args.summary ?? "").trim() || firstLine(plan.replace(/^#+\s*/, ""));
      const allowed = briefable(p, l.activeStage);
      const { briefs, unknown } = parseBriefs(args.briefs, allowed);
      const anyStep = stepBriefs.some((b) => b && Object.keys(b).length);
      l.signal = { outcome: "planned", summary, plan, steps, briefs, ...(anyStep ? { stepBriefs } : {}) };
      const n = Object.keys(briefs).length;
      const ignored = [...new Set([...unknown, ...parsed.unknown])];
      return (
        `Plan recorded and posted to the conversation${n ? ` with briefs for ${Object.keys(briefs).join(", ")}` : ""}${anyStep ? " and per-step instructions" : ""}. Every later stage will work from it. End your turn now.` +
        (cut ? ` Only the first ${max} steps were kept (max_plan_steps); ${cut} dropped.` : "") +
        (ignored.length
          ? ` Ignored briefs for stages you can't brief: ${ignored.join(", ")} (whole-run briefs: ${allowed.join(", ") || "none"}; per-step: ${stepAllowed.join(", ") || "none"}).`
          : "")
      );
    }
    return `Unknown DecayHarness tool "${rawName}".`;
  }

  detail(runId: string) {
    return this.store.detail(runId);
  }

  // -------------------------------------------------------------------------
  // The loop
  // -------------------------------------------------------------------------

  private launch(runId: string) {
    if (this.live.has(runId)) return;
    const l: LiveRun = {
      abort: new AbortController(),
      softPause: false,
      activeStage: null,
      activeSession: null,
      signal: null,
      asked: 0,
      loop: Promise.resolve(),
    };
    this.live.set(runId, l);
    l.loop = this.drive(runId, l)
      .catch((err) => {
        console.error(`run ${runId} crashed`, err);
        this.fail(runId, `internal error: ${(err as Error).message}`);
      })
      .finally(() => {
        this.live.delete(runId);
      });
  }

  private async drive(runId: string, l: LiveRun): Promise<void> {
    {
      const run = this.mustRun(runId);
      if (this.pipelineOf(run).article.place && run.workspace && !existsSync(join(run.workspace, PLACE_JSON))) await this.placeFor(run, true).catch(() => {});
    }
    while (true) {
      let run = this.mustRun(runId);
      if (run.status !== "running" && run.status !== "waiting") return;
      if (l.softPause) {
        this.setRun(runId, { status: "paused" });
        return;
      }
      const p = this.pipelineOf(run);
      const stageId = run.stage ?? startStage(p);
      const stage = p.stages[stageId];
      if (!stage) return this.fail(runId, `stage "${stageId}" does not exist`);

      if (stage.type === "end") {
        const ok = stage.status === "success";
        // The article as it stands at the end is the last revision, even if someone edited it by hand since.
        if (p.article.revisions) this.snapshotRevision(run, "Final", stageId, null, true);
        const last = this.store.revision(runId);
        this.log(runId, {
          kind: "system",
          stage: stageId,
          outcome: ok ? "success" : "failure",
          body: `Reached **${stage.title ?? stageId}**. Run ${ok ? "succeeded" : "failed"}.${last ? ` The article is revision ${last.n}.` : ""}`,
        });
        await this.detachTools(run);
        this.setRun(runId, ok ? { status: "succeeded", stage: stageId } : { status: "failed", stage: stageId, error: this.mustRun(runId).error ?? "the pipeline ended in failure" });
        return;
      }
      if (run.steps >= p.limits.max_steps) return this.fail(runId, `limits.max_steps (${p.limits.max_steps}) reached`);
      const cap = this.costCap(p);
      if (cap && run.costUsd >= cap) return this.fail(runId, `cost limit ($${cap}) reached: spent $${run.costUsd.toFixed(2)}`);

      let outcome: string;
      const total = this.store.visitCount(runId, stageId);
      const done = total - (run.meta?.visitBase?.[stageId] ?? 0);
      if (stage.max_visits !== undefined && done >= stage.max_visits) {
        outcome = "exhausted";
        const name = stage.title ?? stageId;
        const reset = stage.reset_on_exhausted === true;
        this.log(runId, {
          kind: "system",
          stage: stageId,
          outcome,
          body:
            `**${name}** has run ${done} times (max_visits). Outcome: exhausted.` +
            (reset ? ` Its count starts over, so it gets ${stage.max_visits} more runs the next time the work comes back to it.` : ""),
        });
        if (reset) run = this.setRun(runId, { meta: { ...run.meta, visitBase: { ...run.meta?.visitBase, [stageId]: total } } });
      } else {
        const visit = this.store.startVisit(runId, stageId);
        this.bus.emit({ type: "visit", visit });
        l.activeStage = stageId;
        l.signal = null;
        l.asked = 0;
        l.handoff = null;
        try {
          outcome = await this.execute(run, p, stageId, visit, l);
        } catch (err) {
          if (err instanceof Stop && (err.reason === "pause" || err.reason === "cancel")) {
            this.store.discardOpenVisits(runId);
            return;
          }
          throw err;
        } finally {
          l.activeStage = null;
          l.activeSession = null;
        }
        this.bus.emit({ type: "visit", visit: this.store.updateVisit(visit.id, { ended: Date.now(), outcome }) });
      }

      run = this.setRun(runId, { steps: run.steps + 1 });
      const next = (stage as { on: Record<string, string> }).on[outcome];
      if (!next) return this.fail(runId, `**${stage.title ?? stageId}** produced "${outcome}", which has no route`);
      const target = p.stages[next];
      if (target?.type === "loop") this.enterLoop(runId, p, next, stageId, l.handoff ?? null);
      l.handoff = null;
      this.log(runId, {
        kind: "transition",
        stage: stageId,
        outcome,
        author: "decayharness",
        body: `${stage.title ?? stageId} → ${target?.title ?? next}`,
        data: { from: stageId, to: next },
      });
      this.setRun(runId, { stage: next });
    }
  }

  private async execute(run: Run, p: Pipeline, stageId: string, visit: Visit, l: LiveRun): Promise<string> {
    const stage = p.stages[stageId]!;
    const timeoutMs = "timeout" in stage && stage.timeout ? stage.timeout * 60_000 : 0;
    const timer = timeoutMs ? setTimeout(() => l.abort.abort(new Stop("timeout")), timeoutMs) : null;
    try {
      switch (stage.type) {
        case "agent":
          return await this.runAgent(run, p, stageId, stage, visit, l);
        case "command":
          return await this.runCommandStage(run, p, stageId, stage, visit, l);
        case "check":
          return await this.runCheckStage(run, p, stageId, stage, visit, l);
        case "gate":
          return await this.runGate(run, stageId, stage, visit, l);
        case "loop":
          return await this.runLoop(run, p, stageId, stage, l);
        default:
          throw new Error(`cannot execute ${stage.type} stage`);
      }
    } catch (err) {
      const reason = l.abort.signal.aborted ? (l.stopReason ?? (l.abort.signal.reason instanceof Stop ? l.abort.signal.reason.reason : undefined)) : undefined;
      if (reason === "timeout") {
        l.abort = new AbortController();
        this.log(run.id, { kind: "system", stage: stageId, visit: visit.n, outcome: "error", body: `Timed out after ${(stage as { timeout?: number }).timeout} min.` });
        return "error";
      }
      if (reason === "pause" || reason === "cancel") {
        l.abort = new AbortController();
        throw new Stop(reason);
      }
      throw err;
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  private async runAgent(run: Run, p: Pipeline, stageId: string, stage: AgentStage, visit: Visit, l: LiveRun): Promise<string> {
    const title = stage.title ?? stageId;
    const persistent = stageContext(p, stage) === "persistent";
    let session = persistent ? this.store.stageSession(run.id, stageId) : undefined;
    const loop = this.loopContext(run, p, stageId);
    // A loop with per-item sessions: the first visit of each item starts a new session.
    if (session && loop?.stage.sessions === "per_item" && loop.item.started && session.created < loop.item.started) session = undefined;
    const firstTurn = !session;
    if (!session) {
      const sessionId = await this.backend.createSession({
        runId: run.id,
        stage: stageId,
        title: `${run.title} · ${title}${persistent ? "" : ` #${visit.n}`}`,
        directory: run.workspace,
        permissions: permissionRules(stagePermissions(stage)),
        agent: stage.agent ?? p.opencode.agent,
        ...this.modelFor(p, stage),
      });
      this.sessionRun.set(sessionId, { runId: run.id, stage: stageId });
      session = this.store.upsertSession({
        sessionId,
        runId: run.id,
        stage: stageId,
        parentId: null,
        model: this.modelFor(p, stage).model ?? null,
        title,
        state: "idle",
        seenLogId: 0,
        costUsd: 0,
        tokens: 0,
        created: Date.now(),
        updated: Date.now(),
      });
      this.bus.emit({ type: "session", session });
    }
    const sessionId = session.sessionId;
    l.activeSession = sessionId;
    this.store.updateVisit(visit.id, { sessionId });

    const unseen = this.store.log(run.id, session.seenLogId);
    // A persistent agent already has its own posts and Q&A in its conversation.
    const own = new Set<LogEntry["kind"]>(["submission", "verdict", "plan", "research", ...(firstTurn ? [] : (["question", "answer"] as const))]);
    const shown = unseen.filter((e) => !(e.stage === stageId && own.has(e.kind)) && e.kind !== "transition");
    const lastLogId = unseen.at(-1)?.id ?? session.seenLogId;
    const files = stage.include.includes("bundle") ? readArticle(run.workspace) : null;
    const plan = this.store.latestLog(run.id, "plan");
    const history = stage.role === "planner" ? this.store.visits(run.id) : undefined;
    let text = composePrompt({
      pipeline: p,
      run,
      stageId,
      stage,
      firstTurn,
      visit: visit.n,
      log: shown,
      article: files && { dir: run.workspace, bundle: files.bundle, images: files.images, exists: files.exists },
      guides: firstTurn && stage.guides ? this.guidesText(p) : [],
      place: firstTurn ? this.placeText(run) : undefined,
      sourcePack: firstTurn ? this.sourcePack(run) : undefined,
      kinds: firstTurn ? this.kindGuide(run, files?.bundle) : undefined,
      children: stage.role === "orchestrator" ? this.childrenStatus(run.id) : undefined,
      format: firstTurn ? this.formatCard() : undefined,
      site: this.settings.get().decaynetUrl,
      plan,
      history,
      loop: loop && { id: loop.id, title: loop.stage.title ?? loop.id, prompt: loop.stage.prompt, mode: loop.stage.item_briefs, items: loop.state.items, current: loop.item },
    });
    this.updateSession(sessionId, { seenLogId: lastLogId });
    // Questions left open (e.g. across a restart) are answered before the agent continues.
    text = await this.withAnswers(run.id, stageId, l, text);

    let last = "";
    let label = `Round ${visit.n}`;
    let nudges = 0;
    for (;;) {
      if (l.signal?.forcedBy) break;
      this.emitActivity(run.id, stageId, sessionId, "prompt", label, text);
      this.updateSession(sessionId, { state: "busy" });
      const res = await this.backend.turn(sessionId, text, l.abort.signal);
      this.updateSession(sessionId, { state: res.ok ? "idle" : "error" });
      if (l.abort.signal.aborted) {
        await this.backend.interrupt(sessionId).catch(() => {});
        throw l.abort.signal.reason instanceof Stop ? l.abort.signal.reason : new Stop(l.stopReason ?? "pause");
      }
      last = res.lastText || last;
      if (l.signal) break;
      // An orchestrator waits for its articles, then hears how they went.
      if (res.ok && l.wantsChildren) {
        const mode = l.wantsChildren;
        l.wantsChildren = undefined;
        text = await this.waitForChildren(run.id, mode, l);
        label = "Articles";
        continue;
      }
      if (!res.ok) {
        this.log(run.id, { kind: "system", stage: stageId, visit: visit.n, outcome: "error", author: title, body: `Agent error: ${res.error ?? "unknown"}` });
        return "error";
      }
      // The agent paused itself to ask the human: wait, then resume it with the answers.
      if (this.store.openAsks(run.id, "question").some((q) => q.stage === stageId)) {
        text = await this.withAnswers(run.id, stageId, l, "");
        label = "Answers";
        continue;
      }
      if (nudges >= stage.nudges) {
        this.log(run.id, {
          kind: "system",
          stage: stageId,
          visit: visit.n,
          outcome: "error",
          author: title,
          body: `Went idle ${nudges + 1} times without calling ${finishTool(stage)}.${last ? `\n\nLast message:\n\n${last}` : ""}`,
        });
        return "error";
      }
      nudges++;
      label = `Nudge ${nudges}`;
      text = nudge(stage, nudges, stage.nudges);
    }

    const sig = l.signal!;
    if (sig.answer !== undefined && !sig.forcedBy) {
      const sources = sig.sources?.length ? `\n\n**Sources**\n\n${sig.sources.map((x) => `- ${x}`).join("\n")}` : "";
      this.log(run.id, {
        kind: "research",
        stage: stageId,
        visit: visit.n,
        author: title,
        outcome: sig.outcome,
        body: sig.answer + sources,
        data: { sessionId, summary: sig.summary, sources: sig.sources ?? [], confidence: sig.confidence ?? null },
      });
      return sig.outcome;
    }
    if (sig.plan !== undefined && !sig.forcedBy) {
      const steps = sig.steps?.length
        ? `\n\n## Steps\n\n${sig.steps
            .map((st, i) => {
              const b = sig.stepBriefs?.[i];
              const sub = b ? Object.entries(b).map(([k, v]) => `\n   - \`${k}\`: ${v.replace(/\n+/g, " ")}`).join("") : "";
              return `${i + 1}. ${st}${sub}`;
            })
            .join("\n")}`
        : "";
      this.log(run.id, {
        kind: "plan",
        stage: stageId,
        visit: visit.n,
        author: title,
        outcome: sig.outcome,
        body: sig.plan + steps,
        data: { sessionId, summary: sig.summary, steps: sig.steps ?? [], briefs: sig.briefs ?? {}, ...(sig.stepBriefs ? { stepBriefs: sig.stepBriefs } : {}) },
      });
      return sig.outcome;
    }
    const body = [sig.summary, last && last.trim() !== sig.summary.trim() && !sig.forcedBy ? `<details><summary>Final message</summary>\n\n${last.trim()}\n\n</details>` : ""]
      .filter(Boolean)
      .join("\n\n");
    this.log(run.id, {
      kind: sig.forcedBy ? "comment" : stage.role === "worker" || stage.role === "orchestrator" ? "submission" : "verdict",
      stage: stageId,
      visit: visit.n,
      author: sig.forcedBy ?? title,
      outcome: sig.outcome,
      body,
      data: { sessionId, findings: sig.findings ?? [], forced: !!sig.forcedBy },
    });
    if (stage.role === "worker" && !sig.forcedBy && p.article.revisions) this.snapshotRevision(run, sig.summary, stageId, visit.n);
    if (stage.role === "reviewer" && !sig.forcedBy) l.handoff = { kind: "review", todos: sig.todos ?? [], summary: sig.summary, findings: sig.findings ?? [] };
    return sig.outcome;
  }

  /**
   * If the stage has open questions, mark the run waiting until a human answers
   * them all. Then append any answers the agent has not seen yet to `prefix`.
   */
  private async withAnswers(runId: string, stageId: string, l: LiveRun, prefix: string): Promise<string> {
    const open = () => this.store.openAsks(runId, "question").filter((q) => q.stage === stageId);
    if (open().length) {
      const wait = deferred<void>();
      l.question = { stage: stageId, wait };
      this.setRun(runId, { status: "waiting" });
      const onAbort = () => wait.resolve();
      l.abort.signal.addEventListener("abort", onAbort, { once: true });
      // An answer may have landed between the check and the wait.
      if (!open().length) wait.resolve();
      await wait.promise;
      l.abort.signal.removeEventListener("abort", onAbort);
      l.question = undefined;
      if (l.abort.signal.aborted) throw l.abort.signal.reason instanceof Stop ? l.abort.signal.reason : new Stop(l.stopReason ?? "pause");
      if (!this.store.openAsks(runId).length) this.setRun(runId, { status: "running" });
    }
    if (l.signal?.forcedBy) return prefix;
    const fresh = this.store.asks(runId, "question").filter((q) => q.stage === stageId && q.resolved && !q.data?.delivered);
    if (!fresh.length) return prefix;
    for (const q of fresh) this.store.mergeAskData(q.id, { delivered: true });
    const qa = answersPrompt(fresh.map((q) => ({ question: q.body, answer: q.answer ?? "" })));
    return [prefix, qa].filter(Boolean).join("\n\n");
  }

  private async runCommandStage(run: Run, p: Pipeline, stageId: string, stage: CommandStage, visit: Visit, l: LiveRun): Promise<string> {
    const title = stage.title ?? stageId;
    const lc = this.loopContext(run, p, stageId);
    const vars = {
      ...p.vars,
      run_id: run.id,
      workspace: run.workspace,
      bundle: join(run.workspace, BUNDLE_FILE),
      images: join(run.workspace, IMAGES_FILE),
      visit: String(visit.n),
      ...(lc ? { item: lc.item.text, item_n: String(lc.item.n), items_total: String(lc.state.items.length) } : {}),
    };
    const cmd = Array.isArray(stage.run) ? stage.run.map((a) => expandVars(a, vars)).join(" ") : expandVars(stage.run, vars);
    this.emitActivity(run.id, stageId, null, "prompt", `Round ${visit.n}`, `$ ${cmd}`);
    let buf = "";
    let flushTimer: ReturnType<typeof setTimeout> | null = null;
    const flush = () => {
      if (buf) this.emitActivity(run.id, stageId, null, "output", null, buf);
      buf = "";
      flushTimer = null;
    };
    const res = await runCommand({
      stage,
      cwd: run.workspace,
      vars,
      env: {
        DECAY_RUN_ID: run.id,
        DECAY_STAGE: stageId,
        DECAY_VISIT: String(visit.n),
        DECAY_BUNDLE: join(run.workspace, BUNDLE_FILE),
        DECAY_IMAGES: join(run.workspace, IMAGES_FILE),
      },
      signal: l.abort.signal,
      onOutput: (chunk) => {
        buf += chunk;
        if (buf.length > 4000) flush();
        else flushTimer ??= setTimeout(flush, 300);
      },
    });
    if (flushTimer) clearTimeout(flushTimer);
    flush();
    if (l.signal?.forcedBy) {
      if (l.abort.signal.aborted && l.abort.signal.reason === "forced") l.abort = new AbortController();
      this.log(run.id, { kind: "comment", stage: stageId, visit: visit.n, author: "human", outcome: l.signal.outcome, body: l.signal.summary, data: { forced: true } });
      return l.signal.outcome;
    }
    if (res.aborted) throw l.abort.signal.reason instanceof Stop ? l.abort.signal.reason : new Stop(l.stopReason ?? "pause");
    const pass = res.code !== null && stage.pass_codes.includes(res.code);
    const outcome = res.code === null && !res.timedOut ? "error" : pass ? "pass" : "fail";
    const status = res.timedOut ? `timed out after ${stage.timeout} min` : res.code === null ? "failed to start" : `exit ${res.code}`;
    this.log(run.id, {
      kind: "command",
      stage: stageId,
      visit: visit.n,
      author: title,
      outcome,
      body: `\`$ ${cmd}\` — ${status} in ${(res.durationMs / 1000).toFixed(1)}s\n\n\`\`\`\n${res.output.trimEnd()}\n\`\`\``,
      data: { code: res.code, durationMs: res.durationMs, timedOut: res.timedOut },
    });
    if (outcome === "fail") {
      const tail = res.output.trimEnd().slice(-3000);
      l.handoff = { kind: "command", todos: [], summary: `\`${cmd}\` ${status}.${tail ? `\n\n\`\`\`\n${tail}\n\`\`\`` : ""}`, findings: [] };
    }
    return outcome;
  }

  private async runGate(run: Run, stageId: string, stage: GateStage, visit: Visit, l: LiveRun): Promise<string> {
    const title = stage.title ?? stageId;
    const ask =
      this.store.openAsks(run.id, "gate").find((a) => a.stage === stageId) ??
      this.store.addAsk({ id: newId(), runId: run.id, stage: stageId, kind: "gate", title, body: stage.prompt ?? "Approve to continue.", data: { visit: visit.n } });
    this.bus.emit({ type: "ask", ask });
    const wait = deferred<{ approve: boolean; comment: string }>();
    l.gate = { askId: ask.id, wait };
    this.setRun(run.id, { status: "waiting" });
    const onAbort = () => wait.resolve({ approve: false, comment: "__aborted__" });
    l.abort.signal.addEventListener("abort", onAbort, { once: true });
    const decision = await wait.promise;
    l.abort.signal.removeEventListener("abort", onAbort);
    l.gate = undefined;
    if (decision.comment === "__aborted__") throw l.abort.signal.reason instanceof Stop ? l.abort.signal.reason : new Stop(l.stopReason ?? "pause");
    const outcome = l.signal?.forcedBy ? l.signal.outcome : decision.approve ? "pass" : "fail";
    const resolved = this.store.resolveAsk(ask.id, outcome);
    if (resolved) this.bus.emit({ type: "ask", ask: resolved });
    this.setRun(run.id, { status: "running" });
    this.log(run.id, {
      kind: "gate",
      stage: stageId,
      visit: visit.n,
      author: "human",
      outcome,
      body: decision.comment || (outcome === "pass" ? "Approved." : "Changes requested."),
    });
    if (outcome === "fail" && decision.comment.trim()) l.handoff = { kind: "human", todos: [], summary: decision.comment.trim(), findings: [] };
    return outcome;
  }

  // -------------------------------------------------------------------------
  // loops
  // -------------------------------------------------------------------------

  /**
   * Entering a loop stage: the item in progress (if any) is done; then start
   * the next pending one ("next") or, with nothing left, finish ("done").
   */
  private async runLoop(run: Run, p: Pipeline, stageId: string, stage: LoopStage, l: LiveRun): Promise<string> {
    const name = stage.title ?? stageId;
    const st: LoopState = structuredClone(run.meta?.loops?.[stageId] ?? { items: [], current: null });
    const notes: string[] = [];
    const now = Date.now();

    // Back from the body: the item is finished. Back from outside (say a human
    // sent it back after the body gave up): the item resumes where it was.
    let resume: number | null = null;
    if (st.current !== null) {
      const it = st.items[st.current];
      if (it?.status === "active" && st.entry === "outside") resume = st.current;
      else if (it?.status === "active") {
        it.status = "done";
        it.finished = now;
        notes.push(`Item ${it.n} is done.`);
      }
      st.current = null;
    }
    delete st.entry;

    const fresh = (text: string, source: LoopItem["source"], by?: string): LoopItem => ({ n: 0, text, source, ...(by ? { by } : {}), status: "pending" });
    if (stage.items === "plan") {
      const plan = this.store.latestLog(run.id, "plan");
      if (plan && plan.id !== st.planLogId) {
        const raw = (plan.data?.steps as string[] | undefined) ?? [];
        const stepBriefs = (plan.data?.stepBriefs as (Record<string, string> | null)[] | undefined) ?? [];
        const allowed = loopBriefStages(p, stageId);
        const planItems = raw
          .map((x, i): LoopItem | null => {
            const text = String(x).trim();
            if (!text) return null;
            const it = fresh(text, "plan", plan.stage ?? undefined);
            const b = stage.item_briefs === "none" ? {} : Object.fromEntries(Object.entries(stepBriefs[i] ?? {}).filter(([k]) => allowed.includes(k)));
            if (Object.keys(b).length) {
              it.briefs = b;
              it.briefsBy = "plan";
            }
            return it;
          })
          .filter((x): x is LoopItem => !!x);
        const steps = planItems;
        const replaced = st.items.filter((i) => i.status === "pending").length;
        const first = st.planLogId === undefined;
        st.items = [...st.items.filter((i) => i.status === "done"), ...planItems];
        st.planLogId = plan.id;
        if (first) notes.push(`Took ${steps.length} step${steps.length === 1 ? "" : "s"} from ${plan.author}'s plan.`);
        else notes.push(`A new plan replaces the ${replaced} item${replaced === 1 ? "" : "s"} not done yet with ${steps.length} step${steps.length === 1 ? "" : "s"}.`);
      }
      if (!st.items.length) {
        st.items.push(fresh(`${run.title}\n\n${run.issue}`.trim(), "plan"));
        notes.push("There are no plan steps, so the whole issue is one item.");
      }
    } else if (stage.items === "subjects") {
      if (!st.items.length) st.items = subjectsOf(run).map((x) => fresh(subjectItem(x), "list"));
    } else if (!st.items.length) {
      st.items = stage.items.map((x) => fresh(x, "list"));
    }
    if (st.items.length > stage.max_items) {
      const keep = st.items.filter((i) => i.status !== "pending");
      const room = Math.max(0, stage.max_items - keep.length);
      const pending = st.items.filter((i) => i.status === "pending");
      if (pending.length > room) notes.push(`Only ${stage.max_items} items are allowed (max_items); ${pending.length - room} were dropped.`);
      st.items = [...keep, ...pending.slice(0, room)];
    }
    st.items.forEach((it, i) => (it.n = i + 1));

    if (resume !== null && st.items[resume]?.status === "active") {
      const it = st.items[resume]!;
      st.current = resume;
      const base = { ...run.meta?.visitBase };
      for (const b of loopBody(p, stageId)) base[b] = this.store.visitCount(run.id, b);
      this.setRun(run.id, { meta: { ...run.meta, loops: { ...run.meta?.loops, [stageId]: st }, visitBase: base } });
      this.log(run.id, {
        kind: "system",
        stage: stageId,
        outcome: "next",
        body: [...notes, `**${name}** · back to item ${it.n} of ${st.items.length}, which wasn't finished: ${firstLine(it.text)}`].join(" "),
        data: { loop: stageId, item: it.n, of: st.items.length, text: it.text, source: it.source, resumed: true },
      });
      return "next";
    }
    const idx = st.items.findIndex((i) => i.status === "pending");
    const meta = { ...run.meta, loops: { ...run.meta?.loops, [stageId]: st } };
    if (idx < 0) {
      this.setRun(run.id, { meta });
      this.log(run.id, {
        kind: "system",
        stage: stageId,
        outcome: "done",
        body: [...notes, `**${name}**: all ${st.items.length} item${st.items.length === 1 ? "" : "s"} done.`].join(" "),
        data: { loop: stageId, done: st.items.length },
      });
      return "done";
    }
    const it = st.items[idx]!;
    it.status = "active";
    it.started = now;
    st.current = idx;
    // A briefing agent writes this item's instructions, unless the plan already did.
    if (stage.item_briefs === "agent" && !it.briefs) {
      this.setRun(run.id, { meta }); // so the PR log and UI show the item while it's briefed
      const briefs = await this.briefItem(this.mustRun(run.id), p, stageId, stage, st, it, l);
      if (briefs) {
        it.briefs = briefs;
        it.briefsBy = "agent";
      }
      run = this.mustRun(run.id);
    }
    // Every item gets the body's full max_visits budget.
    const base = { ...run.meta?.visitBase };
    for (const b of loopBody(p, stageId)) base[b] = this.store.visitCount(run.id, b);
    this.setRun(run.id, { meta: { ...meta, visitBase: base } });
    this.log(run.id, {
      kind: "system",
      stage: stageId,
      outcome: "next",
      body:
        [...notes, `**${name}** · item ${it.n} of ${st.items.length}${it.source === "fix" ? " (fix)" : ""}: ${firstLine(it.text)}`].join(" ") +
        (it.briefs ? `\n\n${Object.entries(it.briefs).map(([k, v]) => `- **${p.stages[k]?.title ?? k}**: ${v.replace(/\n+/g, " ")}`).join("\n")}` : ""),
      data: { loop: stageId, item: it.n, of: st.items.length, text: it.text, source: it.source, ...(it.briefs ? { briefs: it.briefs, briefsBy: it.briefsBy } : {}) },
    });
    return "next";
  }

  /**
   * Work is routed into a loop. Note whether it came from the loop's body;
   * feedback from a stage outside it (a reviewer's todos or findings, a failed
   * command, a human's comment) becomes fix items, done before anything still
   * pending.
   */
  private enterLoop(runId: string, p: Pipeline, loopId: string, from: string, h: Handoff | null) {
    const run = this.mustRun(runId);
    const loop = p.stages[loopId] as LoopStage;
    const inside = loopBody(p, loopId).includes(from);
    const st: LoopState = structuredClone(run.meta?.loops?.[loopId] ?? { items: [], current: null });
    st.entry = inside ? "body" : "outside";
    const fromName = p.stages[from]?.title ?? from;
    let texts = inside || !h ? [] : h.todos;
    if (!inside && h && !texts.length && (h.summary || h.findings.length)) {
      texts = [
        h.kind === "human"
          ? `Address the human's feedback:\n\n${h.summary}`
          : h.kind === "command"
            ? `Make ${fromName} pass: ${h.summary}`
            : `Address ${fromName}'s review: ${h.summary}${h.findings.length ? `\n\n${formatFindings(h.findings)}` : ""}`,
      ];
    }
    const room = Math.max(0, loop.max_items - st.items.length);
    const add = texts.slice(0, room);
    const at = st.items.findIndex((i) => i.status === "pending");
    st.items.splice(at < 0 ? st.items.length : at, 0, ...add.map((text): LoopItem => ({ n: 0, text, source: "fix", by: from, status: "pending" })));
    st.items.forEach((it, i) => (it.n = i + 1));
    if (st.current !== null && at >= 0 && at <= st.current) st.current += add.length;
    this.setRun(runId, { meta: { ...run.meta, loops: { ...run.meta?.loops, [loopId]: st } } });
    if (!texts.length) return;
    this.log(runId, {
      kind: "system",
      stage: loopId,
      body:
        `${fromName} sent the work back to **${loop.title ?? loopId}** with ${add.length} fix item${add.length === 1 ? "" : "s"}.` +
        (add.length < texts.length ? ` ${texts.length - add.length} more didn't fit (max_items ${loop.max_items}).` : ""),
      data: { loop: loopId, added: add.length },
    });
  }

  /**
   * Run the loop's briefing agent for one item. It keeps one read-only session
   * across items (so it researches once), and gets the plan and what happened
   * since its last turn. Returns the instructions, or null if it didn't give any.
   */
  private async briefItem(run: Run, p: Pipeline, loopId: string, loop: LoopStage, st: LoopState, item: LoopItem, l: LiveRun): Promise<Record<string, string> | null> {
    const stages = loopBriefStages(p, loopId);
    if (!stages.length) return null;
    const name = `${loop.title ?? loopId} (briefing)`;
    let session = this.store.stageSession(run.id, loopId);
    const firstTurn = !session;
    if (!session) {
      const sessionId = await this.backend.createSession({
        runId: run.id,
        stage: loopId,
        title: `${run.title} · ${name}`,
        directory: run.workspace,
        permissions: permissionRules("read_only"),
        agent: p.opencode.agent,
        ...this.modelFor(p, loop as unknown as AgentStage),
      });
      this.sessionRun.set(sessionId, { runId: run.id, stage: loopId });
      session = this.store.upsertSession({
        sessionId,
        runId: run.id,
        stage: loopId,
        parentId: null,
        model: this.modelFor(p, loop as unknown as AgentStage).model ?? null,
        title: name,
        state: "idle",
        seenLogId: 0,
        costUsd: 0,
        tokens: 0,
        created: Date.now(),
        updated: Date.now(),
      });
      this.bus.emit({ type: "session", session });
    }
    const sessionId = session.sessionId;
    const unseen = firstTurn ? [] : this.store.log(run.id, session.seenLogId).filter((e) => ["submission", "verdict", "gate", "comment", "command", "answer"].includes(e.kind));
    const lastLogId = this.store.log(run.id, session.seenLogId).at(-1)?.id ?? session.seenLogId;
    let text = briefingPrompt({ pipeline: p, run, loopId, loop, firstTurn, items: st.items, item, stages, plan: this.store.latestLog(run.id, "plan"), log: unseen.slice(-12) });
    this.updateSession(sessionId, { seenLogId: lastLogId });
    l.activeSession = sessionId;
    l.signal = null;
    for (let nudges = 0; ; nudges++) {
      this.emitActivity(run.id, loopId, sessionId, "prompt", nudges ? `Nudge ${nudges}` : `Item ${item.n}`, text);
      this.updateSession(sessionId, { state: "busy" });
      const res = await this.backend.turn(sessionId, text, l.abort.signal);
      this.updateSession(sessionId, { state: res.ok ? "idle" : "error" });
      if (l.abort.signal.aborted) {
        await this.backend.interrupt(sessionId).catch(() => {});
        throw l.abort.signal.reason instanceof Stop ? l.abort.signal.reason : new Stop(l.stopReason ?? "pause");
      }
      // Set by handleTool while the turn ran (TypeScript can't see that).
      const sig = l.signal as Signal | null;
      if (sig?.forcedBy) return null; // a human forced the loop's outcome
      if (sig?.briefs) {
        l.signal = null;
        return sig.briefs;
      }
      if (!res.ok || nudges >= 2) {
        this.log(run.id, {
          kind: "system",
          stage: loopId,
          body: `The briefing agent ${res.ok ? `didn't call ${TOOL_NAMES.brief}` : `failed (${res.error ?? "unknown error"})`}; item ${item.n} goes ahead without per-stage instructions.`,
        });
        return null;
      }
      text = `You went idle without calling \`${TOOL_NAMES.brief}\`. Call it now with the instructions for item ${item.n} (keys: ${stages.map((s) => `\`${s}\``).join(", ")}).`;
    }
  }

  /** The loop this stage is running inside, and its current item. */
  private loopContext(run: Run, p: Pipeline, stageId: string) {
    const id = loopOf(p, stageId);
    if (!id) return undefined;
    const state = run.meta?.loops?.[id];
    const item = state && state.current !== null ? state.items[state.current] : undefined;
    if (!state || !item) return undefined;
    return { id, stage: p.stages[id] as LoopStage, state, item };
  }

  // -------------------------------------------------------------------------
  // helpers
  // -------------------------------------------------------------------------

  /**
   * Keep the article as it is now as a new revision (if it changed since the
   * last one) and post it to the conversation with what changed.
   */
  private snapshotRevision(run: Run, summary: string, stage: string, visit: number | null, quiet = false) {
    try {
      const files = readArticle(run.workspace);
      if (!files.exists) {
        if (!quiet) this.log(run.id, { kind: "system", stage, body: `No ${BUNDLE_FILE} in the article folder, so there is no revision to keep.` });
        return;
      }
      const prev = this.store.revision(run.id);
      if (prev && prev.bundle === files.bundle && prev.images === files.images) return;
      const cur = parseBundleText(files.bundle).bundle;
      const stats = cur ? bundleStats(cur) : { words: 0, sources: 0 };
      const imageCount = parseImageDoc(files.images).images.length;
      const rev = this.store.addRevision({ runId: run.id, stage, visit, summary: firstLine(summary), bundle: files.bundle, images: files.images, words: stats.words, sources: stats.sources, imageCount });
      // Its sources go into the library for every later article.
      if (cur) this.library.harvest(cur, run.id);
      this.bus.emit({ type: "revision", revision: rev });
      const delta = bundleDelta(prev ? parseBundleText(prev.bundle).bundle : null, cur);
      const imgDelta = prev && prev.images !== files.images ? `\n- images: ${parseImageDoc(prev.images).images.length} → ${imageCount}` : "";
      this.log(run.id, {
        kind: "revision",
        stage,
        visit,
        author: "decayharness",
        body: `Revision ${rev.n}: ${firstLine(summary)}\n\n${delta}${imgDelta}`,
        data: { n: rev.n, words: rev.words, sources: rev.sources, images: imageCount, valid: !!cur },
      });
    } catch (err) {
      this.log(run.id, { kind: "system", stage, body: `Couldn't keep a revision: ${(err as Error).message}` });
    }
  }

  /** The rules a check uses: the named check stage's, else the pipeline's first check stage's, else the defaults. */
  rulesFor(p: Pipeline, stageId?: string): Partial<CheckRules> & { fail_on?: CheckRules["fail_on"] } {
    const named = stageId ? p.stages[stageId] : undefined;
    const st = (named?.type === "check" ? named : Object.values(p.stages).find((x) => x.type === "check")) as CheckStage | undefined;
    return st ? { ...st.rules, fail_on: st.fail_on } : {};
  }

  /** Check a run's article (its folder, or a revision) with the site's vocabulary. */
  async checkRun(run: Run, rules: Partial<CheckRules>, files?: { bundle: string; images: string }): Promise<CheckReport> {
    const f = files ?? readArticle(run.workspace);
    const parsed = parseBundleText(f.bundle).bundle;
    return checkBundle({
      bundle: f.bundle,
      images: f.images,
      seed: run.meta?.seed,
      vocabulary: await this.vocabulary(),
      rules,
      subjects: run.meta?.subjects?.map((x) => x.name),
      siteLinks: parsed ? await this.siteLinks(parsed) : undefined,
    });
  }

  /** Look the bundle's outside links up on the Decaynet site (cached for ten minutes). */
  async siteLinks(bundle: Bundle): Promise<Record<string, SiteLink> | undefined> {
    const site = this.site();
    if (!site) return undefined;
    const targets = siteLinkTargets(bundle).slice(0, 40);
    const out: Record<string, SiteLink> = {};
    const norm = (x: unknown) => String(x ?? "").toLowerCase().replace(/&/g, " and ").replace(/[.,'’"()]/g, "").replace(/^the /, "").replace(/\s+/g, " ").trim();
    const one = async (t: string) => {
      const key = `${site}|${t}`;
      const hit = this.linkCache.get(key);
      if (hit && Date.now() - hit.at < VOCAB_TTL) return (out[t] = hit.v);
      const slug = /^\[\[(.+)\]\]$/.exec(t)?.[1];
      const q = slug ? slug.replace(/[-_]+/g, " ") : t;
      try {
        const res = await this.siteFetch(`${site}/api/search?q=${encodeURIComponent(q)}&limit=6`, { signal: AbortSignal.timeout(10_000) });
        if (!res.ok) return;
        const rows = (await res.json()) as Record<string, unknown>[];
        const match = rows.find((r) => (slug ? r.slug === slug : String(r.slug ?? "") === t.toLowerCase() || norm(r.name) === norm(t) || norm(r.matched_name) === norm(t)));
        const v: SiteLink = {
          found: !!match,
          ...(match ? { slug: String(match.slug), kind: String(match.kind) } : {}),
          candidates: rows.map((r) => ({ name: String(r.name ?? ""), slug: String(r.slug ?? ""), kind: String(r.kind ?? "") })),
        };
        this.linkCache.set(key, { at: Date.now(), v });
        out[t] = v;
      } catch {}
    };
    for (let i = 0; i < targets.length; i += 6) await Promise.all(targets.slice(i, i + 6).map(one));
    return out;
  }

  // -------------------------------------------------------------------------
  // Where the subject is
  // -------------------------------------------------------------------------

  /** The run's place context (place.json in its folder), rebuilt from the bundle as it is now when asked. */
  async placeFor(run: Run, rebuild = false, at?: string[]): Promise<Place | null> {
    if (!run.workspace) return null;
    const file = join(run.workspace, PLACE_JSON);
    if (!rebuild && !at && existsSync(file)) {
      try {
        return JSON.parse(readFileSync(file, "utf8")) as Place;
      } catch {}
    }
    const files = this.articleFiles(run);
    const place = await buildPlace({ site: this.site(), http: this.siteFetch, bundle: parseBundleText(files.bundle).bundle ?? run.meta?.seed ?? { pages: [] }, subject: subjectsOf(run)[0], at });
    if (!at) {
      writeFileSync(file, JSON.stringify(place) + "\n");
      writeFileSync(join(run.workspace, PLACE_FILE), formatPlace(place));
      // Nothing to place and no site to ask: nothing worth saying.
      if (!place.center && !place.site) return place;
      this.log(run.id, {
        kind: "system",
        body:
          place.center
            ? `Placed the subject at ${place.center[1].toFixed(5)}, ${place.center[0].toFixed(5)} (${place.source})` +
              (place.snapshots.length ? `, with what the site's map shows around it in ${place.snapshots.map((x) => x.at.slice(0, 4)).join(", ")}.` : ".") +
              ` See ${PLACE_FILE}.`
            : `Couldn't place the subject on the map: ${place.notes.join(" ")}`,
      });
    }
    return place;
  }

  private placeText(run: Run): string | undefined {
    try {
      const place = JSON.parse(readFileSync(join(run.workspace, PLACE_JSON), "utf8")) as Place;
      if (!place.center) return undefined;
      const t = readFileSync(join(run.workspace, PLACE_FILE), "utf8");
      return t.trim() ? truncateMiddle(t, 12_000) : undefined;
    } catch {
      return undefined;
    }
  }

  private async runCheckStage(run: Run, p: Pipeline, stageId: string, stage: CheckStage, visit: Visit, l: LiveRun): Promise<string> {
    const title = stage.title ?? stageId;
    this.emitActivity(run.id, stageId, null, "prompt", `Round ${visit.n}`, `Checking ${BUNDLE_FILE} and ${IMAGES_FILE}`);
    const report = await this.checkRun(run, { ...stage.rules, fail_on: stage.fail_on });
    this.emitActivity(run.id, stageId, null, "output", null, formatReport(report, { max: 200 }));
    if (l.signal?.forcedBy) {
      this.log(run.id, { kind: "comment", stage: stageId, visit: visit.n, author: "human", outcome: l.signal.outcome, body: l.signal.summary, data: { forced: true } });
      return l.signal.outcome;
    }
    const outcome = report.ok ? "pass" : "fail";
    const last = this.store.revision(run.id);
    const summary = { ok: report.ok, counts: report.counts, words: report.stats.words, sources: report.stats.sources, images: report.stats.images, revision: last?.n ?? null, ts: Date.now() };
    this.setRun(run.id, { meta: { ...this.mustRun(run.id).meta, lastCheck: summary } });
    this.log(run.id, {
      kind: "check",
      stage: stageId,
      visit: visit.n,
      author: title,
      outcome,
      body: formatReport(report, { max: 0 }),
      data: { ...summary, stats: report.stats, findings: report.findings, failOn: stage.fail_on },
    });
    if (outcome === "fail") {
      const blocking = report.findings.filter((f) => ["blocker", "major", "minor", "nit"].indexOf(f.severity) <= ["blocker", "major", "minor", "nit"].indexOf(stage.fail_on));
      l.handoff = { kind: "review", todos: [], summary: `${title}: ${blocking.length} finding${blocking.length === 1 ? "" : "s"} to fix.`, findings: blocking };
    }
    return outcome;
  }

  // -------------------------------------------------------------------------
  // The site's vocabulary, the format card, guides, the Decaynet site
  // -------------------------------------------------------------------------

  /** The Decaynet site's vocabulary (cached), or the built-in one. */
  async vocabulary(refresh = false): Promise<Vocabulary> {
    const url = this.settings.get().decaynetUrl;
    if (!url) return DEFAULT_VOCABULARY;
    if (!refresh && this.vocab && this.vocab.origin === url && Date.now() - (this.vocab.fetched ?? 0) < VOCAB_TTL) return this.vocab;
    const cache = join(this.opts.dataDir, "vocabulary.json");
    try {
      const res = await this.http(`${url.replace(/\/+$/, "")}/api/vocabulary`, { signal: AbortSignal.timeout(15_000) });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const raw = await res.json();
      this.vocab = fromDecaynet(raw, url);
      try {
        await Bun.write(cache, JSON.stringify({ url, raw }, null, 1));
      } catch {}
      return this.vocab;
    } catch (err) {
      if (this.vocab?.origin === url) return this.vocab;
      try {
        const saved = JSON.parse(readFileSync(cache, "utf8")) as { url: string; raw: unknown };
        if (saved.url === url) return (this.vocab = { ...fromDecaynet(saved.raw, url), fetched: Date.now() - VOCAB_TTL + 60_000 });
      } catch {}
      console.warn(`could not read the vocabulary of ${url} (${(err as Error).message}); using the built-in one`);
      return DEFAULT_VOCABULARY;
    }
  }

  /** How a bundle is written: given to every agent on its first turn, and as FORMAT.md. */
  formatCard(): string {
    const f = join(this.guidesDir(), "bundle-format.md");
    try {
      return readFileSync(f, "utf8");
    } catch {
      return "Write the article as a Decaynet page bundle in bundle.json: { \"sources\": [...], \"pages\": [ { \"name\", \"kind\", \"summary\", \"from\", \"article\": { \"body\", \"status\": \"draft\" }, ... } ] }.";
    }
  }

  guidesDir(): string {
    return this.opts.guidesDir ?? resolve(import.meta.dir, "..", "..", "guides");
  }

  /** The pipeline's guides as text: files (relative to the pipelines folder, or the bundled guides) or inline text. */
  guidesText(p: Pipeline): { title: string; text: string }[] {
    return p.guides.map((g) => {
      const looksLikeFile = /\.(md|markdown|txt)$/i.test(g.trim()) && !g.includes("\n");
      if (!looksLikeFile) return { title: "House rules", text: g };
      const candidates = isAbsolute(g) ? [g] : [resolve(this.pipelines.dir, g), resolve(this.guidesDir(), g), resolve(this.guidesDir(), g.replace(/^guides\//, ""))];
      for (const c of candidates) {
        if (existsSync(c)) return { title: g.replace(/^.*[\\/]/, "").replace(/\.\w+$/, ""), text: readFileSync(c, "utf8") };
      }
      return { title: g, text: `(The guide ${g} wasn't found next to the pipelines or in DecayHarness's guides folder.)` };
    });
  }

  private site(): string | null {
    const url = this.settings.get().decaynetUrl;
    return url ? url.replace(/\/+$/, "") : null;
  }

  /** An existing page on the Decaynet site, as a bundle (to rewrite it). */
  async siteBundle(slug: string): Promise<Bundle> {
    const site = this.site();
    if (!site) throw new Error("There's no Decaynet site configured (Settings), so an existing page can't be read.");
    let res: Response;
    try {
      res = await this.siteFetch(`${site}/api/bundle?slugs=${encodeURIComponent(slug)}`, { signal: AbortSignal.timeout(20_000) });
    } catch (err) {
      throw new Error(`Couldn't read "${slug}" from ${site}: ${(err as Error).message}`);
    }
    if (!res.ok) throw new Error(`${site} answered ${res.status} for "${slug}".`);
    const b = asBundle(await res.json());
    if (!b.pages.length) throw new Error(`${site} has no page "${slug}".`);
    return b;
  }

  /** decay_search: pages on the Decaynet site by any name they've had. */
  async siteSearch(query: string, kinds: unknown): Promise<string> {
    const site = this.site();
    if (!site) return "No Decaynet site is configured (Settings › Decaynet site), so existing pages can't be searched. Refer to other pages by the name a reader would use.";
    if (query.trim().length < 2) return "Give a `query` of at least two characters.";
    const k = Array.isArray(kinds) ? kinds.map(String).join(",") : typeof kinds === "string" ? kinds : "";
    try {
      const res = await this.siteFetch(`${site}/api/search?q=${encodeURIComponent(query.trim())}&limit=12${k ? `&kinds=${encodeURIComponent(k)}` : ""}`, { signal: AbortSignal.timeout(15_000) });
      if (!res.ok) return `The site answered ${res.status}.`;
      const rows = (await res.json()) as Record<string, unknown>[];
      if (!rows.length) return `No pages on ${site} match "${query}".`;
      return (
        `Pages on ${site} matching "${query}" (link to one by its slug, or put its slug on your page if it is the same subject):\n\n` +
        rows.map((r) => `- **${r.name ?? r.label ?? r.title}** · ${r.kind ?? "?"} · slug \`${r.slug ?? "?"}\`${r.matched_name && r.matched_name !== r.name ? ` (as "${r.matched_name}")` : ""}`).join("\n")
      );
    } catch (err) {
      return `Couldn't reach ${site}: ${(err as Error).message}`;
    }
  }

  /** decay_page: an existing page as a bundle. */
  async sitePage(slug: string): Promise<string> {
    const site = this.site();
    if (!site) return "No Decaynet site is configured (Settings › Decaynet site).";
    if (!slug.trim()) return "Give the page's `slug`.";
    try {
      const res = await this.siteFetch(`${site}/api/bundle?slugs=${encodeURIComponent(slug.trim())}`, { signal: AbortSignal.timeout(20_000) });
      if (!res.ok) return `The site answered ${res.status} for "${slug}".`;
      const text = JSON.stringify(await res.json(), null, 1);
      return text.length > MAX_BUNDLE_IN_TOOL ? `${text.slice(0, MAX_BUNDLE_IN_TOOL)}\n… (cut at ${MAX_BUNDLE_IN_TOOL} characters)` : text;
    } catch (err) {
      return `Couldn't reach ${site}: ${(err as Error).message}`;
    }
  }

  private async attachTools(run: Run) {
    const base = this.opts.mcpBaseUrl?.();
    if (!base) return;
    try {
      await this.backend.attachTools(run.workspace, `${base}/mcp/${run.id}`);
    } catch (err) {
      this.log(run.id, { kind: "system", body: `Could not register DecayHarness tools with ${this.backend.name}: ${(err as Error).message}` });
    }
  }

  private async detachTools(run: Run) {
    try {
      await this.backend.detachTools(run.workspace);
    } catch {}
  }

  private onSession(s: Parameters<import("../backends/types").BackendHooks["session"]>[0]) {
    const known = this.store.getSession(s.sessionId);
    if (!known) {
      if (!s.parentId) return; // a top-level session we did not create
      const parent = this.store.getSession(s.parentId);
      if (!parent) return;
      this.sessionRun.set(s.sessionId, { runId: parent.runId, stage: parent.stage });
      const sess = this.store.upsertSession({
        sessionId: s.sessionId,
        runId: parent.runId,
        stage: parent.stage,
        parentId: s.parentId,
        model: parent.model,
        title: s.title ?? "sub-agent",
        state: s.state ?? "busy",
        seenLogId: 0,
        costUsd: s.costUsd ?? 0,
        tokens: s.tokens ?? 0,
        created: Date.now(),
        updated: Date.now(),
      });
      this.bus.emit({ type: "session", session: sess });
      return;
    }
    this.updateSession(s.sessionId, { state: s.state, costUsd: s.costUsd, tokens: s.tokens, title: s.title });
    if (s.costUsd !== undefined) {
      const total = this.store.sessions(known.runId).reduce((n, x) => n + x.costUsd, 0);
      this.setRun(known.runId, { costUsd: total });
      this.enforceCost(known.runId);
    }
  }

  // -------------------------------------------------------------------------
  // Batches: many articles at once
  // -------------------------------------------------------------------------

  async createBatch(input: CreateBatch): Promise<{ batch: Batch; runs: Run[]; errors: string[] }> {
    const name = input.name.trim() || `Batch of ${input.items.length}`;
    if (input.items.length > 500) throw new Error("a batch can have at most 500 articles; split it");
    // Validate the pipeline (and its models) once, before anything is made.
    const { pipeline } = this.snapshot(this.pipelines.read(input.pipelineId), input.model ? { model: input.model, variant: input.variant } : {});
    await this.checkModels(pipeline);
    const now = Date.now();
    const style: BatchStyle = input.style ?? "parallel";
    if (style !== "orchestrated" && !input.items.length) throw new Error("a batch needs at least one article");
    if (style === "orchestrated" && !Object.values(pipeline.stages).some((x) => x.type === "agent" && x.role === "orchestrator"))
      throw new Error(`"${pipeline.name}" has no orchestrator stage; pick an orchestrator pipeline for an orchestrated batch`);
    const packIds = input.sources?.length ? (await this.preload(input.sources)).map((x) => x.id) : [];
    const pack = packIds.length ? { sourceIds: packIds } : {};
    const batch = this.store.insertBatch({ id: newId(), name, pipelineId: input.pipelineId, style, notes: input.notes?.trim() ?? "", created: now, updated: now });
    this.bus.emit({ type: "batch", batch });
    const runs: Run[] = [];
    const errors: string[] = [];
    const notes = batch.notes ? `\n\n## Notes for this batch\n\n${batch.notes}` : "";
    if (style !== "parallel") {
      const subjects = input.items.map((it) => it.subject ?? { name: it.title });
      const seeds = input.items.filter((it) => it.seed).map((it) => it.seed);
      const list = input.items.map((it, k) => `### ${k + 1}. ${it.title}\n\n${it.issue?.trim() || "_(No brief.)_"}`).join("\n\n");
      const issue =
        style === "together"
          ? `Write ${input.items.length} Decaynet article${input.items.length === 1 ? "" : "s"}, one page each, in this one bundle. Link them to each other where they're related.\n\n${list}${notes}`
          : `${batch.notes || `Decide which Decaynet articles "${name}" needs, and start a run for each.`}${input.items.length ? `\n\n## Suggested subjects\n\nStart these with \`decay_spawn\` (\`suggestion\`: its number), plus any others the topic needs.\n\n${list}` : ""}`;
      try {
        runs.push(
          await this.createRun({
            pipelineId: input.pipelineId,
            title: name,
            issue,
            model: input.model,
            variant: input.variant,
            deferred: true,
            batchId: batch.id,
            ...(style === "together"
              ? { subjects, seed: seeds.length ? mergeBundles(seeds).bundle : undefined }
              : { meta: input.items.length || packIds.length ? { ...(input.items.length ? { suggestions: input.items } : {}), ...pack } : null }),
            ...(style === "together" ? { meta: packIds.length ? pack : null } : {}),
          }),
        );
      } catch (err) {
        errors.push(`${name}: ${(err as Error).message}`);
      }
      if (input.start) await this.startBatch(batch.id);
      return { batch, runs: runs.map((r) => this.mustRun(r.id)), errors };
    }
    for (const it of input.items) {
      try {
        const issue = `${it.issue?.trim() ?? ""}${notes}`.trim();
        runs.push(
          await this.createRun({
            pipelineId: input.pipelineId,
            title: it.title,
            issue,
            model: input.model,
            variant: input.variant,
            deferred: true,
            batchId: batch.id,
            seed: it.seed,
            seedImages: it.seedImages,
            subjects: it.subject ? [it.subject] : undefined,
            meta: packIds.length ? pack : null,
          }),
        );
      } catch (err) {
        errors.push(`${it.title}: ${(err as Error).message}`);
      }
    }
    if (input.start) await this.startBatch(batch.id);
    return { batch, runs: runs.map((r) => this.mustRun(r.id)), errors };
  }

  /** Queue every not-yet-started run of a batch for a slot. */
  async startBatch(batchId: string): Promise<number> {
    if (!this.store.getBatch(batchId)) throw new Error("batch not found");
    let n = 0;
    for (const r of this.store.runsInBatch(batchId)) {
      if (r.status !== "queued" || r.meta?.autoStart) continue;
      this.setRun(r.id, { meta: { ...r.meta, autoStart: true } });
      this.log(r.id, { kind: "system", body: "Queued to start with its batch; it starts as soon as a slot is free." });
      n++;
    }
    await this.pump();
    return n;
  }

  async cancelBatch(batchId: string): Promise<number> {
    let n = 0;
    for (const r of this.store.runsInBatch(batchId)) {
      if (TERMINAL.includes(r.status)) continue;
      await this.cancel(r.id);
      n++;
    }
    return n;
  }

  /** A fresh run, in the same batch, for every failed or cancelled one (which leaves the batch). */
  async rerunFailed(batchId: string, start = true): Promise<Run[]> {
    const batch = this.store.getBatch(batchId);
    if (!batch) throw new Error("batch not found");
    const out: Run[] = [];
    for (const r of this.store.runsInBatch(batchId)) {
      if (r.status !== "failed" && r.status !== "cancelled") continue;
      const o = this.overridesOf(r);
      const fresh = await this.createRun({
        pipelineId: r.pipelineId,
        title: r.title,
        issue: r.issue,
        model: o.model,
        variant: o.variant,
        vars: o.vars,
        deferred: true,
        batchId,
        seed: r.meta?.seed,
        seedImages: r.meta?.seedImages,
        subjects: r.meta?.subjects,
        meta: r.meta?.suggestions || r.meta?.sourceIds ? { ...(r.meta.suggestions ? { suggestions: r.meta.suggestions } : {}), ...(r.meta.sourceIds ? { sourceIds: r.meta.sourceIds } : {}) } : null,
      });
      this.setRun(r.id, { batchId: null });
      this.log(r.id, { kind: "system", body: `Re-run as ${fresh.id}; this run left the batch "${batch.name}".` });
      this.log(fresh.id, { kind: "system", body: `A re-run of ${r.id} (${r.status}${r.error ? `: ${r.error}` : ""}).` });
      out.push(fresh);
    }
    if (start) await this.startBatch(batchId);
    return out.map((r) => this.mustRun(r.id));
  }

  // -------------------------------------------------------------------------
  // Orchestrators: an agent that starts the articles itself
  // -------------------------------------------------------------------------

  private async spawnChild(run: Run, stage: AgentStage, args: Record<string, unknown>): Promise<string> {
    const kids = this.store.children(run.id);
    if (kids.length >= stage.max_children) return `You've started ${kids.length} articles, the most this stage allows (max_children ${stage.max_children}).`;
    const suggestions = run.meta?.suggestions ?? [];
    const pick = args.suggestion !== undefined ? suggestions[Number(args.suggestion) - 1] : undefined;
    if (args.suggestion !== undefined && !pick) return `There's no suggestion ${args.suggestion}; there are ${suggestions.length}.`;
    const title = String(args.title ?? pick?.title ?? "").trim();
    if (!title) return "Give the article's `title` (its subject), or a `suggestion` number.";
    const dup = kids.find((k) => k.title.toLowerCase() === title.toLowerCase() && k.status !== "failed" && k.status !== "cancelled");
    if (dup) return `You already started "${dup.title}" (${dup.id}, ${dup.status}).`;
    const pipelineId = String(args.pipeline ?? stage.child_pipeline ?? "article");
    if (!this.pipelines.exists(pipelineId)) return `There's no "${pipelineId}" pipeline. Pipelines: ${this.pipelines.list().map((x) => x.id).join(", ")}.`;
    let seed: unknown = pick?.seed;
    const slug = String(args.slug ?? "").trim();
    if (slug) {
      try {
        seed = await this.siteBundle(slug);
      } catch (err) {
        return (err as Error).message;
      }
    }
    let batchId = run.batchId;
    if (!batchId) {
      const now = Date.now();
      const b = this.store.insertBatch({ id: newId(), name: run.title, pipelineId: run.pipelineId, style: "orchestrated", notes: "", created: now, updated: now });
      this.bus.emit({ type: "batch", batch: b });
      this.setRun(run.id, { batchId: b.id });
      batchId = b.id;
    }
    const brief = String(args.brief ?? "").trim();
    const kind = String(args.kind ?? pick?.subject?.kind ?? "").trim() || undefined;
    const address = String(args.address ?? pick?.subject?.address ?? "").trim() || undefined;
    const o = this.overridesOf(run);
    try {
      const child = await this.createRun({
        pipelineId,
        title,
        issue: [pick?.issue, brief, `_Started by the orchestrator of "${run.title}"._`].filter(Boolean).join("\n\n"),
        model: o.model,
        variant: o.variant,
        batchId,
        seed,
        subjects: [{ name: title, ...(kind ? { kind } : {}), ...(address ? { address } : {}) }],
        meta: { parentRunId: run.id },
      });
      this.log(run.id, { kind: "system", body: `Started the article **${title}** (${child.id}, ${pipelineId}).` });
      return `Started "${title}" as run ${child.id} with the ${pipelineId} pipeline: ${child.status === "running" ? "it's working now" : "it's queued for a free slot"}. Start the others you need, then call decay_wait.`;
    } catch (err) {
      return `Couldn't start "${title}": ${(err as Error).message}`;
    }
  }

  /** What the articles an orchestrator started are doing (markdown), or undefined if none. */
  childrenStatus(runId: string): string | undefined {
    const kids = this.store.children(runId);
    if (!kids.length) return undefined;
    const row = (k: Run) => {
      const c = k.meta?.lastCheck;
      const check = c ? ` · check ${c.ok ? "passes" : "fails"} (${c.words} words, ${c.sources} sources${c.counts.major || c.counts.blocker ? `, ${c.counts.blocker + c.counts.major} serious findings` : ""})` : "";
      const rev = this.store.revision(k.id);
      return `- \`${k.id}\` **${k.title}** · ${k.status}${k.stage && !TERMINAL.includes(k.status) ? ` at ${k.stage}` : ""}${rev ? ` · revision ${rev.n}, ${rev.words} words` : ""}${check}${k.error ? ` · ${k.error}` : ""}`;
    };
    const done = kids.filter((k) => TERMINAL.includes(k.status)).length;
    return `## Your articles (${done} of ${kids.length} finished)\n\n${kids.map(row).join("\n")}`;
  }

  private readChild(runId: string, childId: string): string {
    const kid = this.store.children(runId).find((k) => k.id === childId || k.title.toLowerCase() === childId.toLowerCase());
    if (!kid) return `"${childId}" isn't one of your articles. decay_runs lists them.`;
    const f = this.articleFiles(kid);
    if (f.source === "none") return `"${kid.title}" has no article yet (${kid.status}).`;
    return `# ${kid.title} (${kid.status})\n\n\`\`\`json\n${truncateMiddle(f.bundle.trim(), MAX_BUNDLE_IN_TOOL)}\n\`\`\`${f.images.trim() ? `\n\nImages:\n\n${truncateMiddle(f.images.trim(), 6000)}` : ""}`;
  }

  /**
   * An orchestrator waits (its run shows "waiting", so its slot goes to its
   * articles) until all of them, or the next one, finish. Returns the news.
   */
  private async waitForChildren(runId: string, mode: "all" | "any", l: LiveRun): Promise<string> {
    const finished = () => new Set(this.store.children(runId).filter((k) => TERMINAL.includes(k.status)).map((k) => k.id));
    const before = finished();
    const ready = () => {
      const kids = this.store.children(runId);
      const active = kids.filter((k) => !TERMINAL.includes(k.status));
      if (!active.length) return true;
      return mode === "any" && kids.some((k) => TERMINAL.includes(k.status) && !before.has(k.id));
    };
    if (!ready()) {
      const wait = deferred<void>();
      l.childWait = { ready, wait };
      this.setRun(runId, { status: "waiting" });
      const onAbort = () => wait.resolve();
      l.abort.signal.addEventListener("abort", onAbort, { once: true });
      if (ready()) wait.resolve();
      await wait.promise;
      l.abort.signal.removeEventListener("abort", onAbort);
      l.childWait = undefined;
      if (l.abort.signal.aborted) throw l.abort.signal.reason instanceof Stop ? l.abort.signal.reason : new Stop(l.stopReason ?? "pause");
      this.setRun(runId, { status: "running" });
    }
    const stuck = this.store.children(runId).filter((k) => k.status === "waiting" || k.status === "paused");
    return [
      this.childrenStatus(runId) ?? "",
      stuck.length ? `${stuck.length} article${stuck.length === 1 ? " is" : "s are"} waiting on a human (a question or an approval); they continue once answered.` : "",
      "Read any of them with decay_read; start more with decay_spawn; wait again with decay_wait; finish with decay_done.",
    ]
      .filter(Boolean)
      .join("\n\n");
  }

  /** decay_nearby: what the site's map shows around a point (or the subject) in a year. */
  async nearby(run: Run | null, args: Record<string, unknown>): Promise<string> {
    if (!this.site()) return "No Decaynet site is configured (Settings › Decaynet site), so the surroundings can't be looked up.";
    const year = String(args.year ?? args.at ?? "").trim();
    const at = /^\d{4}$/.test(year) ? [`${year}-07-01`] : /^\d{4}-\d{2}-\d{2}$/.test(year) ? [year] : undefined;
    const lon = Number(args.lon);
    const lat = Number(args.lat);
    const radius = Math.min(1000, Math.max(30, Number(args.radius) || 200));
    const point = Number.isFinite(lon) && Number.isFinite(lat) && args.lon !== undefined;
    if (!point && !run) return "Give `lon` and `lat`.";
    const bundle = point ? { pages: [{ name: "the point you asked about", shapes: [{ role: "point", geometry: { type: "Point", coordinates: [lon, lat] } }] }] } : (parseBundleText(this.articleFiles(run!).bundle).bundle ?? { pages: [] });
    const place = await buildPlace({ site: this.site(), http: this.siteFetch, bundle, subject: run ? subjectsOf(run)[0] : undefined, radius, at });
    return formatPlace(place);
  }

  // -------------------------------------------------------------------------
  // The source library and the cache
  // -------------------------------------------------------------------------

  /**
   * Put sources in the library: library ids (kept), URLs (fetched through
   * the cache, their text saved), or full entries ({ title, url, text, … }).
   */
  async preload(entries: (string | (BundleSource & { text?: string }))[], tags: string[] = []): Promise<LibrarySource[]> {
    const results: (LibrarySource | undefined)[] = new Array(entries.length);
    const queue = entries.map((e, i) => [e, i] as const);
    const one = async (e: string | (BundleSource & { text?: string }), i: number) => {
      const out = { push: (s: LibrarySource) => (results[i] = s) };
      if (typeof e === "string") {
        const t = e.trim();
        if (!t) return;
        const byId = this.library.get(t);
        if (byId) return out.push(byId);
        if (!/^https?:\/\//i.test(t)) throw new Error(`"${t}" is neither a library source id nor an http(s) URL`);
        const have = this.library.find({ url: t });
        if (have && have.textLength) return out.push(have);
        try {
          const r = await this.cache.get(t, "web");
          const { title, text } = r.status < 400 ? bodyToText(r.body, r.contentType) : { title: null, text: "" };
          const s = this.library.upsert({ title: title ?? t, url: t, text, tags, notes: r.status >= 400 ? `Fetch failed: HTTP ${r.status}` : undefined }, "preload");
          if (s) out.push(s);
        } catch (err) {
          const s = this.library.upsert({ title: t, url: t, tags, notes: `Couldn't fetch it: ${(err as Error).message}` }, "preload");
          if (s) out.push(s);
        }
        return;
      }
      const s = this.library.upsert({ ...e, tags: [...(e.tags as string[] | undefined ?? []), ...tags] }, "preload");
      if (s) out.push(s);
    };
    const workers = Array.from({ length: Math.min(4, queue.length) }, async () => {
      for (let q = queue.shift(); q !== undefined; q = queue.shift()) await one(q[0], q[1]);
    });
    await Promise.all(workers);
    return results.filter((x): x is LibrarySource => !!x);
  }

  /** Guidance for the kinds of page this article is about (guides/kinds.md, by section). */
  kindGuide(run: Run, bundleText?: string): string | undefined {
    let text: string;
    try {
      text = readFileSync(join(this.guidesDir(), "kinds.md"), "utf8");
    } catch {
      return undefined;
    }
    const sections = new Map<string, string>();
    for (const part of text.split(/^## /m).slice(1)) {
      const nl = part.indexOf("\n");
      sections.set(part.slice(0, nl).trim(), part.slice(nl + 1).trim());
    }
    const kinds = new Set<string>();
    for (const s of run.meta?.subjects ?? []) if (s.kind) kinds.add(s.kind);
    const b = parseBundleText(bundleText ?? readArticle(run.workspace).bundle).bundle ?? asBundle(run.meta?.seed ?? { pages: [] });
    const subjects = new Set((run.meta?.subjects ?? [{ name: run.title }]).map((x) => x.name.toLowerCase()));
    for (const p of b.pages) if (p.kind && (subjects.has(pageName(p).toLowerCase()) || p === b.pages[0])) kinds.add(String(p.kind));
    const known = [...kinds].filter((k) => sections.has(k));
    if (known.length) return known.map((k) => `### ${k}\n\n${sections.get(k)}`).join("\n\n");
    return (
      "The kind isn't settled yet: decide it first, from what the subject really is (a building named after a business is a building; the business is an organization). Each kind reads differently:\n\n" +
      [...sections].map(([k, v]) => `- \`${k}\`: ${v.split("\n")[0]}`).join("\n")
    );
  }

  /** The sources handed to a run (its own and its batch's), for its agents' first turn. */
  private sourcePack(run: Run): string | undefined {
    const ids = run.meta?.sourceIds ?? [];
    const list = ids.map((id) => this.library.get(id)).filter((x): x is LibrarySource => !!x);
    if (!list.length) return undefined;
    return list
      .map((s) => {
        const t = this.library.text(s.id, 0, 400)?.text.replace(/\s+/g, " ").trim();
        return `- \`${s.id}\` **${s.title}**${s.kind ? ` (${s.kind})` : ""}${s.publisher ? `, ${s.publisher}` : ""}${s.published ? `, ${s.published}` : ""}${s.url ? `\n  ${s.url}` : ""}${s.notes ? `\n  ${s.notes}` : ""}${s.textLength ? `\n  Saved text (${s.textLength.toLocaleString("en-US")} chars): ${t}…` : ""}`;
      })
      .join("\n");
  }

  searchSourcesTool(query: string, kind?: string): string {
    const hits = this.library.search(query, { limit: 15, kind });
    const st = this.library.stats();
    if (!hits.length) return `Nothing in the library (${st.sources} sources) matches "${query}". Search the web, then read pages with decay_fetch: they're kept for the next article.`;
    return (
      `${hits.length} of the library's ${st.sources} sources match "${query}" (best first). Read one with decay_source; cite it by adding the "as a source" entry to your bundle's sources.\n\n` +
      hits
        .map((h) => {
          const s = h.source;
          const used = h.usedBy.length ? `\n  Cited by: ${h.usedBy.slice(0, 4).map((u) => `${u.page ?? u.title}`).join("; ")}${h.usedBy.length > 4 ? "…" : ""}` : "";
          return (
            `- \`${s.id}\` **${s.title}**${s.kind ? ` · ${s.kind}` : ""}${s.publisher ? ` · ${s.publisher}` : ""}${s.published ? ` · ${s.published}` : ""}${s.textLength ? ` · ${s.textLength.toLocaleString("en-US")} chars saved` : " · no saved text"}` +
            `${s.url ? `\n  ${s.url}` : ""}${s.notes ? `\n  Notes: ${s.notes}` : ""}${h.snippet ? `\n  …${h.snippet.replace(/\s+/g, " ")}…` : ""}${used}` +
            `\n  As a source: ${JSON.stringify(this.library.asBundleSource(s))}`
          );
        })
        .join("\n")
    );
  }

  readSourceTool(id: string, offset: number): string {
    const s = this.library.get(id);
    if (!s) return `There's no library source "${id}". decay_sources finds them.`;
    const t = this.library.text(id, Math.max(0, offset || 0), 8000)!;
    const head = `**${s.title}**${s.url ? ` (${s.url})` : ""}${s.notes ? `\nNotes: ${s.notes}` : ""}\nAs a source: ${JSON.stringify(this.library.asBundleSource(s))}`;
    if (!t.total) return `${head}\n\nNo saved text.${s.url ? " decay_fetch reads the page (from the cache if it's there)." : ""}`;
    const end = Math.min(t.total, (offset || 0) + t.text.length);
    return `${head}\n\nText ${offset || 0}–${end} of ${t.total}${end < t.total ? ` (more: decay_source with offset ${end})` : ""}:\n\n${t.text}`;
  }

  /** decay_fetch: a web page through the cache, as text, kept in the library. */
  async fetchTool(_run: Run | null, url: string, offset: number, refresh: boolean): Promise<string> {
    if (!/^https?:\/\//i.test(url)) return "Give an http(s) `url`.";
    let r;
    try {
      r = await this.cache.get(url, "web", { refresh });
    } catch (err) {
      return `Couldn't fetch ${url}: ${(err as Error).message}`;
    }
    if (r.status >= 400) return `${url} answered HTTP ${r.status}. Try an archived copy (https://web.archive.org/web/2024/${url}).`;
    const { title, text } = bodyToText(r.body, r.contentType);
    const s = this.library.upsert({ title: title ?? url, url, text }, "fetch");
    const from = Math.max(0, offset || 0);
    const win = text.slice(from, from + 12_000);
    const end = from + win.length;
    return (
      `${title ? `**${title}**\n` : ""}${url} · ${r.fromCache ? `from the cache (read ${new Date(r.fetched).toISOString().slice(0, 10)})` : "fetched now"} · ${text.length.toLocaleString("en-US")} chars` +
      (s ? `\nKept in the library as \`${s.id}\`. As a source: ${JSON.stringify(this.library.asBundleSource(s))}` : "") +
      `\n\nText ${from}–${end}${end < text.length ? ` (more: decay_fetch with offset ${end})` : ""}:\n\n${win}`
    );
  }

  // -------------------------------------------------------------------------
  // Exports: finished articles as one Decaynet import file
  // -------------------------------------------------------------------------

  /** A run's article now: its folder, or its last revision when the folder is gone. */
  articleFiles(run: Run, rev?: number): { bundle: string; images: string; revision: number | null; source: "folder" | "revision" | "none" } {
    if (rev !== undefined) {
      const r = this.store.revision(run.id, rev);
      if (!r) throw new Error(`run ${run.id} has no revision ${rev}`);
      return { bundle: r.bundle, images: r.images, revision: r.n, source: "revision" };
    }
    const files = readArticle(run.workspace);
    const last = this.store.revision(run.id);
    if (files.exists) return { bundle: files.bundle, images: files.images, revision: last && last.bundle === files.bundle ? last.n : null, source: "folder" };
    if (last) return { bundle: last.bundle, images: last.images, revision: last.n, source: "revision" };
    return { bundle: "", images: "", revision: null, source: "none" };
  }

  /** A human edits the article: the files are written and kept as a revision. */
  saveArticle(runId: string, files: { bundle?: string; images?: string }, note?: string): Run {
    const run = this.mustRun(runId);
    if (!run.workspace) throw new Error("the run hasn't started, so it has no article folder yet");
    if (files.bundle !== undefined) {
      const parsed = parseBundleText(files.bundle);
      if (!parsed.bundle) throw new Error(`the bundle is ${parsed.error}`);
      writeFileSync(join(run.workspace, BUNDLE_FILE), files.bundle.endsWith("\n") ? files.bundle : files.bundle + "\n");
    }
    if (files.images !== undefined) writeFileSync(join(run.workspace, IMAGES_FILE), files.images.trim() ? files.images.trim() + "\n" : "");
    this.snapshotRevision(run, note?.trim() || "Edited by hand", "human", null);
    return this.mustRun(runId);
  }

  /**
   * A person edits a page's details (identity and timelines): applied to the
   * article as it is now and kept as a revision, which the agents see.
   */
  editPage(runId: string, patch: Record<string, unknown> | PageForm, opts: ApplyOptions & { note?: string } = {}): { run: Run; changed: EditSection[]; notes: string[] } {
    const run = this.mustRun(runId);
    if (!run.workspace) throw new Error("the run hasn't started, so it has no article to edit yet");
    const files = readArticle(run.workspace);
    const parsed = parseBundleText(files.bundle);
    if (!parsed.bundle) throw new Error(`bundle.json is ${parsed.error}; fix it in the Bundle tab first`);
    const i = pageIndex(parsed.bundle, (patch as Record<string, unknown>).page);
    const { page: _, ...fields } = patch as Record<string, unknown>;
    const form = patchForm(pageForm(parsed.bundle.pages[i]!), fields);
    const res = applyPageEdit(parsed.bundle, i, form, opts);
    if (!res.changed.length) return { run, changed: [], notes: ["Nothing changed."] };
    const name = pageName(res.bundle.pages[i]!);
    this.saveArticle(runId, { bundle: JSON.stringify(res.bundle, null, 2) }, opts.note?.trim() || `Edited ${name}: ${res.changed.join(", ")}`);
    if (res.notes.length) this.log(runId, { kind: "system", body: res.notes.join(" ") });
    return { run: this.mustRun(runId), ...res };
  }

  /**
   * Several runs' articles as one bundle for Decaynet's importer: pages listed
   * together, the same source (by title) once, clashing keys told apart.
   */
  exportBundle(runIds: string[]): { bundle: Bundle; notes: string[]; skipped: { runId: string; title: string; why: string }[] } {
    const inputs: Bundle[] = [];
    const skipped: { runId: string; title: string; why: string }[] = [];
    for (const id of runIds) {
      const run = this.store.getRun(id);
      if (!run) {
        skipped.push({ runId: id, title: id, why: "no such run" });
        continue;
      }
      const f = this.articleFiles(run);
      if (f.source === "none") {
        skipped.push({ runId: id, title: run.title, why: "no article yet" });
        continue;
      }
      const parsed = parseBundleText(f.bundle);
      if (!parsed.bundle) {
        skipped.push({ runId: id, title: run.title, why: parsed.error ?? "unreadable" });
        continue;
      }
      inputs.push(parsed.bundle);
    }
    const { bundle, notes } = mergeBundles(inputs, { site: this.settings.get().siteName });
    return { bundle, notes, skipped };
  }

  /** The runs' images files as one markdown file, a section per article. */
  exportImages(runIds: string[]): string {
    const parts: string[] = [];
    for (const id of runIds) {
      const run = this.store.getRun(id);
      if (!run) continue;
      const f = this.articleFiles(run);
      const b = parseBundleText(f.bundle).bundle;
      const name = b?.pages[0] ? pageName(b.pages[0]) : run.title;
      const slug = b?.pages[0]?.slug;
      const body = f.images.trim().replace(/^## /gm, "### ");
      parts.push(`## ${name}${slug ? ` (\`${slug}\`)` : ""}\n\n${body || "_No images._"}`);
    }
    return `# Images\n\n${parts.join("\n\n")}\n`;
  }

  // -------------------------------------------------------------------------
  // Models, defaults and cost
  // -------------------------------------------------------------------------

  /** Models the backend can run (cached for a minute). */
  async models(refresh = false): Promise<ModelCatalog> {
    if (!refresh && this.catalog && Date.now() - this.catalog.fetched < CATALOG_TTL) return this.catalog;
    if (!this.backend.listModels) return { models: [], opencodeDefault: null, fetched: Date.now(), error: `${this.backend.name} does not list models` };
    try {
      const { models, opencodeDefault } = await this.backend.listModels();
      this.catalog = { models, opencodeDefault, fetched: Date.now() };
    } catch (err) {
      return { models: this.catalog?.models ?? [], opencodeDefault: this.catalog?.opencodeDefault ?? null, fetched: Date.now(), error: (err as Error).message };
    }
    return this.catalog;
  }

  updateSettings(patch: Partial<Record<keyof Settings, unknown>>): Settings {
    const before = this.settings.get();
    const settings = this.settings.update(patch);
    this.bus.emit({ type: "settings", settings });
    if (settings.decaynetUrl !== before.decaynetUrl) this.vocab = null;
    if ((settings.maxConcurrent ?? DEFAULT_CONCURRENCY) > (before.maxConcurrent ?? DEFAULT_CONCURRENCY)) void this.pump();
    return settings;
  }

  /** Which model a stage runs on: the stage's own, else the pipeline's, else DecayHarness's default. */
  modelFor(p: Pipeline, stage: AgentStage): { model?: string; variant?: string } {
    if (stage.model) return { model: stage.model, variant: stage.variant };
    if (p.opencode.model) return { model: p.opencode.model, variant: stage.variant ?? p.opencode.variant };
    const s = this.settings.get();
    if (s.defaultModel) return { model: s.defaultModel, variant: stage.variant ?? s.defaultVariant };
    return { variant: stage.variant };
  }

  costCap(p: Pipeline): number | undefined {
    return p.limits.max_cost_usd ?? this.settings.get().maxCostUsd;
  }

  /** Refuse to start a run whose models OpenCode doesn't have (instead of failing mid-run). */
  private async checkModels(p: Pipeline) {
    if (!this.backend.listModels) return;
    const cat = await this.models();
    if (cat.error || !cat.models.length) return; // can't verify; let OpenCode decide
    const problems: string[] = [];
    for (const [id, s] of Object.entries(p.stages)) {
      if (s.type !== "agent") continue;
      const { model, variant } = this.modelFor(p, s);
      if (!model) continue;
      const m = findModel(cat.models, model);
      if (!m) {
        const near = suggestModels(cat.models, model).map((x) => x.ref);
        problems.push(`${id}: model "${model}" isn't available in OpenCode${near.length ? ` (did you mean ${near.join(", ")}?)` : ""}`);
      } else if (variant && !m.variants.includes(variant)) {
        problems.push(`${id}: ${model} has no variant "${variant}"${m.variants.length ? ` (it has: ${m.variants.join(", ")})` : ""}`);
      }
    }
    if (problems.length) throw new Error(problems.join("; "));
  }

  /** Stop a run the moment its spend crosses the cap, even mid-stage. */
  private enforceCost(runId: string) {
    const run = this.store.getRun(runId);
    const l = this.live.get(runId);
    if (!run || !l || l.costHalted || TERMINAL.includes(run.status)) return;
    const cap = this.costCap(this.pipelineOf(run));
    if (!cap || run.costUsd < cap) return;
    l.costHalted = true;
    l.stopReason = "cancel";
    l.abort.abort();
    void l.loop.then(() => this.fail(runId, `cost limit ($${cap}) reached: spent $${run.costUsd.toFixed(2)}`));
  }

  private onPermission(p: { runId: string; stage: string; sessionId: string; requestId: string; action: string; resources: string[] }) {
    const ask = this.store.addAsk({
      id: newId(),
      runId: p.runId,
      stage: p.stage,
      kind: "permission",
      title: `${p.action} ${p.resources.join(", ")}`.trim(),
      body: `The **${p.stage}** agent asks to \`${p.action}\`${p.resources.length ? ` on ${p.resources.map((r) => `\`${r}\``).join(", ")}` : ""}.`,
      data: { sessionId: p.sessionId, requestId: p.requestId, action: p.action, resources: p.resources },
    });
    this.bus.emit({ type: "ask", ask });
    const run = this.store.getRun(p.runId);
    if (run?.status === "running") this.setRun(p.runId, { status: "waiting" });
  }

  sessionOwner(sessionId: string) {
    return this.sessionRun.get(sessionId);
  }

  private updateSession(sessionId: string, patch: Partial<{ state: any; seenLogId: number; costUsd: number; tokens: number; title: string }>) {
    const s = this.store.getSession(sessionId);
    if (!s) return;
    const clean = Object.fromEntries(Object.entries(patch).filter(([, v]) => v !== undefined));
    const next = this.store.upsertSession({ ...s, ...clean, updated: Date.now() });
    this.bus.emit({ type: "session", session: next });
  }

  private emitActivity(runId: string, stage: string, sessionId: string | null, kind: any, title: string | null, body: string) {
    const a = this.store.addActivity({ runId, stage, sessionId, kind, title, body, data: null });
    this.bus.emit({ type: "activity", activity: a });
  }

  private log(runId: string, e: Partial<Omit<LogEntry, "id" | "runId" | "ts">> & { kind: LogEntry["kind"]; body: string }): LogEntry {
    const entry = this.store.appendLog({
      runId,
      kind: e.kind,
      stage: e.stage ?? null,
      visit: e.visit ?? null,
      author: e.author ?? "decayharness",
      outcome: e.outcome ?? null,
      body: e.body,
      data: e.data ?? null,
    });
    this.bus.emit({ type: "log", entry });
    return entry;
  }

  private setRun(runId: string, patch: Partial<Run>): Run {
    const before = patch.status ? this.store.getRun(runId)?.status : undefined;
    const run = this.store.updateRun(runId, patch);
    this.bus.emit({ type: "run", run });
    // A slot came free: start the next queued run.
    if (before === "running" && patch.status && patch.status !== "running") queueMicrotask(() => void this.pump());
    // An orchestrator waiting on its articles: is that enough?
    const parent = patch.status && run.meta?.parentRunId ? this.live.get(run.meta.parentRunId) : undefined;
    if (parent?.childWait?.ready()) parent.childWait.wait.resolve();
    return run;
  }

  private fail(runId: string, reason: string) {
    this.log(runId, { kind: "system", outcome: "failure", body: `Run failed: ${reason}` });
    const run = this.setRun(runId, { status: "failed", error: reason.replace(/\*\*/g, "") });
    void this.detachTools(run);
  }

  private mustRun(runId: string): Run {
    const run = this.store.getRun(runId);
    if (!run) throw new Error(`run ${runId} not found`);
    return run;
  }

  private pipelineOf(run: Run): Pipeline {
    const { pipeline } = loadPipeline(run.pipelineYaml);
    if (!pipeline) throw new Error("run pipeline snapshot is invalid");
    return pipeline;
  }
}

export function parseFindings(raw: unknown): Finding[] {
  let list = raw;
  if (typeof raw === "string") {
    try {
      list = JSON.parse(raw);
    } catch {
      return raw.trim() ? [{ severity: "major", issue: raw.trim() }] : [];
    }
  }
  if (!Array.isArray(list)) return [];
  const sev = new Set(["blocker", "major", "minor", "nit"]);
  return list
    .map((f): Finding | null => {
      if (typeof f === "string") return { severity: "major", issue: f };
      if (!f || typeof f !== "object") return null;
      const o = f as Record<string, unknown>;
      const issue = String(o.issue ?? o.description ?? o.message ?? "").trim();
      if (!issue) return null;
      return {
        severity: sev.has(String(o.severity)) ? (o.severity as Finding["severity"]) : "major",
        issue,
        file: o.file ? String(o.file) : undefined,
        path: o.path ? String(o.path) : undefined,
        line: Number.isFinite(Number(o.line)) && o.line !== undefined && o.line !== null ? Number(o.line) : undefined,
        suggestion: o.suggestion ? String(o.suggestion) : undefined,
      };
    })
    .filter((f): f is Finding => f !== null);
}

export function parseBriefs(raw: unknown, allowed: string[]): { briefs: Record<string, string>; unknown: string[] } {
  let obj = raw;
  if (typeof raw === "string") {
    try {
      obj = JSON.parse(raw);
    } catch {
      obj = {};
    }
  }
  const briefs: Record<string, string> = {};
  const unknown: string[] = [];
  if (Array.isArray(obj)) {
    // Also accept [{ stage, brief }]
    obj = Object.fromEntries(obj.map((x) => [String((x as Record<string, unknown>)?.stage ?? ""), (x as Record<string, unknown>)?.brief]));
  }
  if (obj && typeof obj === "object") {
    for (const [k, v] of Object.entries(obj as Record<string, unknown>)) {
      const text = typeof v === "string" ? v.trim() : "";
      if (!text) continue;
      if (allowed.includes(k)) briefs[k] = text;
      else if (k) unknown.push(k);
    }
  }
  return { briefs, unknown };
}

/** Plan steps: strings, or { step, briefs } with per-stage instructions for that step (only `allowed` stages kept). */
export function parsePlanSteps(raw: unknown, allowed: string[]): { steps: string[]; stepBriefs: (Record<string, string> | null)[]; unknown: string[] } {
  let list = raw;
  if (typeof raw === "string") {
    try {
      list = JSON.parse(raw);
    } catch {
      return { steps: parseSteps(raw), stepBriefs: [], unknown: [] };
    }
  }
  if (!Array.isArray(list)) return { steps: [], stepBriefs: [], unknown: [] };
  const steps: string[] = [];
  const stepBriefs: (Record<string, string> | null)[] = [];
  const unknown = new Set<string>();
  for (const x of list.slice(0, 50)) {
    const o = x && typeof x === "object" ? (x as Record<string, unknown>) : null;
    const text = (typeof x === "string" ? x : String(o?.step ?? o?.title ?? o?.description ?? "")).trim();
    if (!text) continue;
    steps.push(text);
    const { briefs, unknown: u } = o?.briefs ? parseBriefs(o.briefs, allowed) : { briefs: {}, unknown: [] };
    u.forEach((k) => unknown.add(k));
    stepBriefs.push(Object.keys(briefs).length ? briefs : null);
  }
  return { steps, stepBriefs, unknown: [...unknown] };
}

export function parseSteps(raw: unknown): string[] {
  let list = raw;
  if (typeof raw === "string") {
    try {
      list = JSON.parse(raw);
    } catch {
      list = raw.split("\n").map((l) => l.replace(/^\s*(?:[-*]|\d+[.)])\s*/, ""));
    }
  }
  if (!Array.isArray(list)) return [];
  return list
    .map((x) => (typeof x === "string" ? x : x && typeof x === "object" ? String((x as Record<string, unknown>).title ?? (x as Record<string, unknown>).step ?? (x as Record<string, unknown>).description ?? "") : ""))
    .map((x) => x.trim())
    .filter(Boolean)
    .slice(0, 50);
}

function firstLine(s: string): string {
  const l = s.trim().split("\n")[0] ?? "";
  return l.length > 72 ? l.slice(0, 69) + "…" : l;
}

/** A run's subjects: the ones it was given, or its title. */
function subjectsOf(run: Run): Subject[] {
  return run.meta?.subjects?.length ? run.meta.subjects : [{ name: run.title }];
}

function subjectItem(s: Subject): string {
  return `Write the page for **${s.name}**${s.kind ? ` (${s.kind})` : ""}${s.address ? ` at ${s.address}` : ""}${s.notes ? `. Known so far: ${s.notes}` : ""}.`;
}

/** Sortable, URL-safe id: time prefix + randomness. */
export function newId(): string {
  const t = Date.now().toString(36).padStart(9, "0");
  const r = crypto.getRandomValues(new Uint8Array(6));
  return t + Array.from(r, (b) => (b % 36).toString(36)).join("");
}

export { formatFindings };
