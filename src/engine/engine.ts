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
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
import type { AgentBackend } from "../backends/types";
import { type Bundle, type BundlePage, type BundleSource, addressesOf, articleOf, namesOf, asBundle, bundleDelta, bundleStats, mergeBundles, pageName, parseBundleText, starterBundle } from "../core/bundle";
import { composeArticle } from "../core/compose";
import { type Hydration, type Row, type VarLookup, type VarValue, applyHydration, emptyHydration, expandTemplate, expandValues, flatVars, handEditedFields, mergeHydrations, pageForSubject, resolveFill } from "../core/hydrate";
import { VAR_NAME, type VarsBlock, applyVars } from "../core/vars";
import { applyFilters, cleanSubjectName, guessShape, houseNumbers, parseAddress, unique } from "../core/names";
import { type CheckLine, type Flow, addressForms, checklist, few, ownNames, rangeSummary, researchFlow, searchNames, searchPhrases, whyFailed } from "./research-run";
import { addResearch, addResearchHits, readResearch, subjectHitKey, updateResearch, type ResearchHit } from "./research";
import { BackgroundQueue } from "./background";
import { addImages, allItemVars, atAddress, atPoint, autoHydration, itemSource, itemVars, photoSource, pickItems, sameAddress, withVocabulary } from "./hydrate";
import type { FormattedItem } from "./sources";
import { type CheckReport, type CheckRules, type SiteLink, checkBundle, formatReport, siteLinkTargets } from "../core/checks";
import { parseImageDoc } from "../core/imagedoc";
import { type ApplyOptions, type EditSection, type PageForm, applyPageEdit, pageForm, pageIndex, patchForm } from "../core/edit";
import {
  type AgentStage,
  type CheckStage,
  type CommandStage,
  type ComposeStage,
  type FillStage,
  type GateStage,
  type LoopStage,
  type LookupStage,
  type VarsStage,
  type AskStage,
  type BranchStage,
  type ResearchStage,
  type LookupSave,
  type Pipeline,
  expandVars,
  permissionRules,
  stageContext,
  stagePermissions,
  startStage,
} from "../core/schema";
import type { Ask, AskForm, AskResponse, Batch, BatchStyle, Finding, LogEntry, LoopItem, LoopState, Run, ServerEvent, Subject, Visit } from "../core/types";
import { loopBody, loopBriefStages, loopOf } from "../core/graph";
import { STOPPED, TERMINAL } from "../core/types";
import { findModel, suggestModels } from "../core/models";
import type { ModelCatalog, PipelineStatus, RunMeta, RunOverrides, Settings, SubjectMark, TokenUsage } from "../core/types";
import { groupItems } from "../core/grouping";
import { DEFAULT_VOCABULARY, type Vocabulary, describeVocabulary, fromDecaynet } from "../core/vocabulary";
import { hasErrors, loadPipeline, serialize, setIn } from "../core/yamlio";
import { IMAGES_FILE, BUNDLE_FILE, DOSSIER_FILE, PLACE_FILE, PLACE_JSON, prepareArticle, readArticle, stripTemplate, truncateMiddle } from "./article";
import { editFileTool, readFileTool, writeFileTool } from "./files-tools";
import { type Place, buildPlace, formatPlace } from "../core/place";
import { SettingsStore } from "./settings";
import { HttpCache } from "./cache";
import { type LibrarySource, Library } from "./library";
import { type LookupOutcome, Lookups, expandArgs } from "./lookup";
import { Corpus } from "./corpus";
import { ArchiveImports, cropListing } from "./archive";
import { DIGEST_FILE, type Digest, buildDigest, digestMarkdown, runDigestMarkdown } from "./digest";
import { useCorpus, useMaps } from "./sources";
import { useTopo } from "./sources/more";
import { type MapMeta, MapLibrary } from "./maps/library";
import { directLink, download, linkName, mb } from "./maps/download";
import { describeSources, sourceInfo } from "../core/lookups";
import { bodyToText } from "./text";
import { Bus } from "./bus";
import { runCommand } from "./command";
import type { PipelineRepo } from "./pipelines";
import { type PromptInput, TOOL_NAMES, answersPrompt, briefable, briefingPrompt, composePrompt, finishTool, formatEntry, formatFindings, nudge, stepBriefable } from "./prompts";
import { diffJson } from "../core/jsonpath";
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
  /** The model also replaces the models stages name for themselves. */
  allStages?: boolean;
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
  /**
   * parallel (default): a run per article. grouped: the articles are grouped
   * (links, streets, places, names) and one run writes each group. together:
   * one run writes them all.
   */
  style?: BatchStyle;
  /** grouped: the most articles in a group (default 6). */
  groupSize?: number;
  /** grouped: the groups, as indices into `items` (from an edited preview); otherwise they're worked out. */
  groups?: { name?: string; items: number[] }[];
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
  gate?: { askId: string; wait: Deferred<{ approve: boolean; comment: string; response?: AskResponse }> };
  /** An agent stage paused on its own questions to the human. */
  question?: { stage: string; wait: Deferred<void> };
  /** Questions asked during the current visit. */
  asked: number;
  /** Set by the stage that just ran, for a loop it routes to. */
  handoff?: Handoff | null;
  /** The cost cap stopped this run. */
  costHalted?: boolean;
  loop: Promise<void>;
}

/** A lookup's results for an agent: one short entry each (the full text goes to DOSSIER.md). */
function compactLookup(res: LookupOutcome): string {
  const head = `**${res.title}**: ${res.query}`;
  // Failures and refusals are short, and say what to do: as they are.
  if (res.error || res.refused) return res.markdown;
  if (!res.items.length) return `${head}: nothing found.${res.notes.length ? ` ${res.notes.join(" ")}` : ""}`;
  const one = (t: string, n: number) => {
    const x = t.replace(/\s+/g, " ").trim();
    return x.length > n ? `${x.slice(0, n - 1)}…` : x;
  };
  const lines = res.items.map((it, i) => {
    const meta = [it.date, it.distance !== undefined ? `${it.distance} m` : null, it.kind].filter(Boolean).join(", ");
    return `${i + 1}. ${it.title}${meta ? ` (${meta})` : ""}${it.url ? ` ${it.url}` : ""}${it.libraryId ? ` [library ${it.libraryId}]` : ""}${it.text ? `\n   ${one(it.text, 240)}` : ""}`;
  });
  return `${head}\n${lines.join("\n")}${res.notes.length ? `\n${res.notes.join(" ")}` : ""}`;
}

export class Engine {
  readonly bus = new Bus<ServerEvent>();
  private live = new Map<string, LiveRun>();
  /** Runs told their tools share a place with another run's, so it's said once. */
  private toolsShared = new Set<string>();
  /** A tool check under way, per run, so overlapping events don't repeat it. */
  private toolChecks = new Map<string, Promise<boolean>>();
  private sessionRun = new Map<string, { runId: string; stage: string }>();
  readonly store: Store;
  readonly backend: AgentBackend;
  readonly pipelines: PipelineRepo;
  readonly settings: SettingsStore;
  private catalog: ModelCatalog | null = null;
  private vocab: Vocabulary | null = null;
  private vocabRefreshing = false;
  private linkCache = new Map<string, { at: number; v: SiteLink }>();
  private pumping = false;
  private pumpAgain = false;
  private stopped = false;
  private readonly http: typeof fetch;
  /** Everything fetched from the site and the web, shared by every run. */
  readonly cache: HttpCache;
  /** Every source any article cited, preloaded or fetched, searchable. */
  readonly library: Library;
  /** Your own files to search (CSV and text), in <data>/corpus. */
  readonly corpus: Corpus;
  /** Books brought in from the Internet Archive (into the corpus). */
  readonly archive: ArchiveImports;
  /** Your maps (Workbench books, GeoTIFFs), in <data>/maps: every place lookup crops them. */
  readonly maps: MapLibrary;
  /** Maps being added (a book's scans take a while): progress, or what went wrong. */
  /** Look it all up again, per run: how far it is. */
  /** Library of Congress searches, in the background: a run doesn't wait on them. */
  readonly background: BackgroundQueue;
  readonly researchAgainJobs = new Map<string, { state: "working" | "done" | "failed"; done: number; total: number; current: string; message: string }>();
  readonly mapImports = new Map<string, { id: string; name: string; title: string; state: "working" | "done" | "failed"; message: string; mapId?: string; skipped?: { name: string; why: string }[] }>();
  /** The sources DecayHarness looks things up in (aerial photos, records, newspapers…). */
  readonly lookups: Lookups;
  private siteFetch: typeof fetch;

  /** A listing cut from its scan page (an Internet Archive book), what matched `marks` highlighted. */
  async listingCrop(fileId: string, unit: number, marks: string[]): Promise<Buffer | null> {
    const l = this.corpus.listing(fileId, unit);
    if (!l) return null;
    return cropListing(l, marks, (dir, scan) => this.archive.page(dir, scan));
  }

  constructor(private opts: EngineOptions) {
    this.settings = opts.settings ?? new SettingsStore();
    this.store = opts.store;
    this.backend = opts.backend;
    this.pipelines = opts.pipelines;
    this.http = opts.fetch ?? fetch;
    this.cache = new HttpCache(this.store.db, () => this.http, () => this.settings.get().cacheTtlHours ?? {});
    this.library = new Library(this.store.db);
    this.corpus = new Corpus(this.store.db, join(this.opts.dataDir, "corpus"));
    useCorpus(this.corpus);
    this.background = new BackgroundQueue((runId) => this.bus.emit({ type: "research", runId }));
    this.archive = new ArchiveImports(join(this.opts.dataDir, "corpus"), () => this.corpus.sync(), ((u: string | URL | Request, i?: RequestInit) => this.http(u, i)) as typeof fetch);
    this.maps = new MapLibrary(join(this.opts.dataDir, "maps"));
    useMaps(this.maps);
    useTopo(this.maps, ((u: string | URL | Request, i?: RequestInit) => this.http(u, i)) as typeof fetch);
    this.siteFetch = this.cache.fetcher("site");
    this.lookups = new Lookups({
      cache: this.cache,
      library: this.library,
      settings: this.settings,
      placeOf: (run) => this.placeFor(run),
      bundleOf: (run) => (run.workspace ? this.articleFiles(run).bundle : JSON.stringify(run.meta?.seed ?? {})),
    });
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
      toolsDropped: (where, why) => this.onToolsDropped(where, why),
      turnOver: (runId, stage) => {
        const l = this.live.get(runId);
        return !!l?.signal || this.store.openAsks(runId, "question").some((q) => q.stage === stage);
      },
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
    // Runs from before subjects were kept: their research joins their subjects, in the background.
    setTimeout(() => this.migrateSubjects(), 0);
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
    if (o.model && o.allStages) for (const id of ownModelStages(yaml)) overrides.push([["stages", id, "model"], o.model], [["stages", id, "variant"], o.variant]);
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
      ...(input.model ? { model: input.model, ...(input.variant ? { variant: input.variant } : {}), ...(input.allStages ? { allStages: true } : {}) } : {}),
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
    this.linkSubjects(run, pipeline);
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
    // A retry waiting for a slot keeps the pipeline it has been working with.
    if (run.workspace) return "current";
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
    patch: { pipelineId?: string; title?: string; issue?: string; model?: string | null; variant?: string | null; allStages?: boolean },
  ): Promise<Run> {
    const run = this.mustRun(runId);
    if (run.status !== "queued") throw new Error(`only queued runs can be changed (this one is ${run.status})`);
    if (run.workspace) return this.updateWaitingRetry(run, patch);
    const o: RunOverrides = { ...this.overridesOf(run) };
    if (patch.model !== undefined) {
      delete o.model;
      delete o.variant;
      delete o.allStages;
      if (patch.model) Object.assign(o, { model: patch.model, ...(patch.variant ? { variant: patch.variant } : {}), ...(patch.allStages ? { allStages: true } : {}) });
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
    if (patch.model !== undefined && ((o.model ?? null) !== (run.meta?.overrides?.model ?? null) || !!o.allStages !== !!run.meta?.overrides?.allStages))
      notes.push(o.model ? `Model: ${o.model}${o.variant ? ` (${o.variant})` : ""}${o.allStages ? ", for every agent stage" : ""}.` : "Model: the pipeline's.");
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

  /** A retry waiting for a slot has history: it keeps its pipeline, but its title, brief and model can change. */
  private async updateWaitingRetry(run: Run, patch: { pipelineId?: string; title?: string; issue?: string; model?: string | null; variant?: string | null; allStages?: boolean }): Promise<Run> {
    if (patch.pipelineId?.trim() && patch.pipelineId.trim() !== run.pipelineId) throw new Error("this run has already worked on its article, so it keeps its pipeline; re-run it to use another");
    let out = run;
    if (patch.model !== undefined) out = await this.switchModel(run.id, { model: patch.model, variant: patch.variant, allStages: patch.allStages });
    const title = patch.title !== undefined ? patch.title.trim() : run.title;
    if (!title) throw new Error("a run needs a title");
    const issue = patch.issue !== undefined ? patch.issue : run.issue;
    if (title !== run.title || issue !== run.issue) {
      out = this.setRun(run.id, { title, issue });
      this.log(run.id, { kind: "system", body: title !== run.title && issue !== run.issue ? "Title and issue edited." : title !== run.title ? "Title edited." : "Issue edited." });
    }
    return out;
  }

  /**
   * Put a run on another model (or back on its pipeline's): a queued run's
   * snapshot is rebuilt; a started one keeps its stages and history, and its
   * agents start fresh sessions on the new model from the next stage on.
   * `allStages` also replaces the models stages name for themselves.
   */
  async switchModel(runId: string, m: { model?: string | null; variant?: string | null; allStages?: boolean }): Promise<Run> {
    const run = this.mustRun(runId);
    if (run.status === "queued" && !run.workspace) return this.updateQueuedRun(runId, { model: m.model ?? null, variant: m.variant ?? null, allStages: m.allStages });
    if (run.status === "succeeded") throw new Error("the run has finished; re-run it to write the article again on another model");
    const model = m.model?.trim() || null;
    const variant = (model && m.variant?.trim()) || null;
    const allStages = !!(model && m.allStages);
    const yaml = this.remodel(run, model, variant, allStages);
    const { pipeline } = loadPipeline(yaml);
    if (!pipeline) throw new Error("the run's pipeline snapshot is invalid");
    await this.checkModels(pipeline);
    const o: RunOverrides = { ...this.overridesOf(run) };
    delete o.model;
    delete o.variant;
    delete o.allStages;
    if (model) Object.assign(o, { model, ...(variant ? { variant } : {}), ...(allStages ? { allStages } : {}) });
    const updated = this.setRun(runId, { pipelineYaml: yaml, meta: { ...run.meta, overrides: Object.keys(o).length ? o : undefined, modelSince: Date.now() } });
    const busy = this.live.has(runId);
    this.log(runId, {
      kind: "system",
      body: `${model ? `Model: ${model}${variant ? ` (${variant})` : ""}${allStages ? ", for every agent stage" : ""}.` : "Model: the pipeline's."} ${busy ? "Agents switch to it from the next stage." : "Its agents start fresh sessions on it."}`,
    });
    return updated;
  }

  /** A started run's snapshot on another model, or back on its pipeline's: stages and routes are untouched. */
  private remodel(run: Run, model: string | null, variant: string | null, allStages: boolean): string {
    const { doc } = loadPipeline(run.pipelineYaml);
    if (doc.errors.length) throw new Error("the run's pipeline snapshot is invalid");
    const own = ownModelStages(run.pipelineYaml);
    if (model) {
      setIn(doc, ["opencode", "model"], model);
      setIn(doc, ["opencode", "variant"], variant);
      if (allStages) for (const id of own) (setIn(doc, ["stages", id, "model"], model), setIn(doc, ["stages", id, "variant"], variant));
    } else {
      // Back to the pipeline's models, as its file has them (stages it no longer has keep theirs).
      let file: { opencode?: { model?: string; variant?: string }; stages?: Record<string, { model?: string; variant?: string }> } = {};
      try {
        file = (loadPipeline(this.pipelines.read(run.pipelineId)).doc.toJS() ?? {}) as typeof file;
      } catch {}
      setIn(doc, ["opencode", "model"], file.opencode?.model);
      setIn(doc, ["opencode", "variant"], file.opencode?.variant);
      if (run.meta?.overrides?.allStages)
        for (const id of own) {
          const f = file.stages?.[id];
          if (f) (setIn(doc, ["stages", id, "model"], f.model), setIn(doc, ["stages", id, "variant"], f.variant));
        }
    }
    const yaml = serialize(doc);
    const { pipeline, diagnostics } = loadPipeline(yaml);
    if (!pipeline || hasErrors(diagnostics)) throw new Error(`the pipeline has errors on that model: ${diagnostics.find((d) => d.severity === "error")?.message ?? "invalid"}`);
    return yaml;
  }

  /**
   * Pick a failed or cancelled run back up, keeping its article, conversation
   * and revisions: from the stage it stopped at (for a run that ended at a
   * failure end, the stage that sent it there), or from the start. Optionally
   * on another model. Its step, cost and visit limits start over. With every
   * slot taken it waits for one, unless `now`.
   */
  async retry(runId: string, opts: { model?: string | null; variant?: string | null; allStages?: boolean; fromStart?: boolean; now?: boolean } = {}): Promise<Run> {
    let run = this.mustRun(runId);
    if (!STOPPED.includes(run.status)) throw new Error(`only failed or cancelled runs can be retried (this one is ${run.status})`);
    if (this.live.has(runId)) throw new Error("the run is still stopping; try again in a moment");
    if (opts.model !== undefined) run = await this.switchModel(runId, opts);
    else await this.checkModels(this.pipelineOf(run));
    if (!run.workspace) {
      // Cancelled before it started: it goes back in the queue.
      this.setRun(runId, { status: "queued", error: null });
      this.log(runId, { kind: "system", body: "Queued. The article folder is created when the run starts." });
      return this.startRun(runId, { force: opts.now });
    }
    const p = this.pipelineOf(run);
    const stage = opts.fromStart ? startStage(p) : this.retryStage(run, p);
    const visitBase = Object.fromEntries(Object.keys(p.stages).map((id) => [id, this.store.visitCount(runId, id)] as const).filter(([, n]) => n > 0));
    this.store.discardOpenVisits(runId);
    const { autoStart: _, ...rest } = run.meta ?? {};
    const meta: RunMeta = { ...rest, visitBase, stepBase: run.steps, costBase: run.costUsd, retries: (run.meta?.retries ?? 0) + 1 };
    const where = p.stages[stage]?.title ?? stage;
    const running = this.store.runsWithStatus("running").length;
    const max = this.maxConcurrent();
    if (!opts.now && running >= max) {
      this.log(runId, { kind: "system", body: `Retrying from **${where}** when a slot is free (${running} of ${max} runs are working). Its limits start over.` });
      return this.setRun(runId, { status: "queued", stage, error: null, meta: { ...meta, autoStart: true } });
    }
    this.log(runId, { kind: "system", body: `Retrying from **${where}**. Its step, cost and visit limits start over.` });
    const updated = this.setRun(runId, { status: "running", stage, error: null, meta });
    await this.attachTools(updated);
    this.launch(runId);
    return updated;
  }

  /** Where a retry picks up: the stage the run stopped at, or for one that reached a failure end, the stage that sent it there. */
  private retryStage(run: Run, p: Pipeline): string {
    const at = run.stage ? p.stages[run.stage] : undefined;
    if (at && at.type !== "end") return run.stage!;
    const into = this.store
      .log(run.id)
      .reverse()
      .find((e) => e.kind === "transition" && (e.data as { to?: string } | null)?.to === run.stage);
    const from = (into?.data as { from?: string } | null)?.from;
    return from && p.stages[from] && p.stages[from]!.type !== "end" ? from : startStage(p);
  }

  /**
   * A fresh run of the same article (its subject, brief, starting bundle and
   * sources, on the current pipeline), optionally on another model. In a batch
   * it takes the old run's place, and the old run leaves the batch.
   */
  async rerun(runId: string, opts: { model?: string | null; variant?: string | null; allStages?: boolean; start?: boolean } = {}): Promise<Run> {
    const r = this.mustRun(runId);
    if (!TERMINAL.includes(r.status)) throw new Error(`cancel the run before re-running it (it is ${r.status})`);
    const o = this.overridesOf(r);
    const switched = opts.model !== undefined;
    const fresh = await this.createRun({
      pipelineId: r.pipelineId,
      title: r.title,
      issue: r.issue,
      model: switched ? opts.model || undefined : o.model,
      variant: switched ? (opts.model && opts.variant) || undefined : o.variant,
      allStages: switched ? !!opts.allStages : o.allStages,
      vars: o.vars,
      deferred: true,
      batchId: r.batchId,
      seed: r.meta?.seed,
      seedImages: r.meta?.seedImages,
      subjects: r.meta?.subjects,
      meta: r.meta?.sourceIds ? { sourceIds: r.meta.sourceIds } : null,
    });
    const batch = r.batchId ? this.store.getBatch(r.batchId) : undefined;
    if (batch) this.setRun(r.id, { batchId: null });
    this.log(r.id, { kind: "system", body: `Re-run as ${fresh.id}${batch ? `; this run left the batch "${batch.name}"` : ""}.` });
    this.log(fresh.id, { kind: "system", body: `A re-run of ${r.id} (${r.status}${r.error ? `: ${r.error}` : ""}).` });
    if (opts.start !== false) await this.startRun(fresh.id);
    return this.mustRun(fresh.id);
  }

  /**
   * Delete finished, failed, cancelled or queued runs: their conversations,
   * revisions and agents' records; with `files`, their article folders too.
   * With `stop`, runs still going (running, waiting for you, paused) are cancelled first and deleted too.
   */
  async deleteRuns(ids: string[], opts: { files?: boolean; stop?: boolean } = {}): Promise<{ deleted: string[]; skipped: { id: string; title: string; why: string }[]; foldersKept: string[] }> {
    const deleted: string[] = [];
    const skipped: { id: string; title: string; why: string }[] = [];
    const foldersKept: string[] = [];
    for (const id of new Set(ids)) {
      const run = this.store.getRun(id);
      if (!run) {
        skipped.push({ id, title: id, why: "not found" });
        continue;
      }
      if (opts.stop && ((!TERMINAL.includes(run.status) && run.status !== "queued") || this.live.has(id))) {
        try {
          await this.cancel(id);
        } catch (err) {
          skipped.push({ id, title: run.title, why: `couldn't stop it: ${(err as Error).message}` });
          continue;
        }
      }
      if ((!TERMINAL.includes(this.mustRun(id).status) && this.mustRun(id).status !== "queued") || this.live.has(id)) {
        skipped.push({ id, title: run.title, why: `it is ${run.status}; cancel it first` });
        continue;
      }
      if (run.workspace) {
        if (opts.files) rmSync(run.workspace, { recursive: true, force: true });
        else foldersKept.push(run.workspace);
      }
      // Its Library of Congress searches still queued are dropped, and its agents' saved conversations.
      this.background.dropRun(id);
      for (const s of this.store.sessions(id)) this.backend.forgetSession?.(s.sessionId);
      this.store.deleteRun(id);
      this.bus.emit({ type: "run-deleted", id });
      deleted.push(id);
    }
    return { deleted, skipped, foldersKept };
  }

  /** Gather runs into a new batch (they leave the ones they were in), to follow, retry, re-run or export them together. */
  collect(ids: string[], name?: string): { batch: Batch; moved: Run[] } {
    const runs = [...new Set(ids)].map((id) => this.store.getRun(id)).filter((r): r is Run => !!r);
    if (!runs.length) throw new Error("no runs to collect");
    const tally = new Map<string, number>();
    for (const r of runs) tally.set(r.pipelineId, (tally.get(r.pipelineId) ?? 0) + 1);
    const pipelineId = [...tally].sort((a, b) => b[1] - a[1])[0]![0];
    const now = Date.now();
    const batch = this.store.insertBatch({ id: newId(), name: name?.trim() || `${runs.length} collected run${runs.length === 1 ? "" : "s"}`, pipelineId, style: "parallel", notes: "", created: now, updated: now });
    this.bus.emit({ type: "batch", batch });
    const moved = runs.map((r) => {
      const from = r.batchId ? this.store.getBatch(r.batchId) : undefined;
      this.log(r.id, { kind: "system", body: `Collected into the batch "${batch.name}"${from ? ` (from "${from.name}")` : ""}.` });
      return this.setRun(r.id, { batchId: batch.id });
    });
    return { batch, moved };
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
    // A retry waiting for a slot already has its folder (even if its title changed since).
    const dir = run.workspace && existsSync(run.workspace) ? run.workspace : prepareArticle({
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

  /**
   * A person decides a gate, or answers an `ask` stage (`response`: which
   * button, what they typed, what they ticked; checked against the form).
   */
  decideGate(askId: string, approve: boolean, comment: string, response?: AskResponse): Ask {
    const ask = this.store.getAsk(askId);
    if (!ask || ask.kind !== "gate") throw new Error("no such gate");
    const l = this.live.get(ask.runId);
    if (!l?.gate || l.gate.askId !== askId) throw new Error("that gate is not waiting (is the run paused?)");
    const form = ask.data?.form as AskForm | undefined;
    if (form) {
      const r: AskResponse = { ...response };
      // Approve/reject from somewhere that knows only gates: the first button, or the last.
      r.choice ??= approve || form.choices.length < 2 ? form.choices[0]!.id : form.choices.at(-1)!.id;
      if (!form.choices.some((c) => c.id === r.choice)) throw new Error(`"${r.choice}" isn't one of the choices (${form.choices.map((c) => c.id).join(", ")})`);
      if (form.input?.required && !(r.text ?? "").trim()) throw new Error(`${form.input.label ?? form.input.var} is needed`);
      if (form.pick && r.picked && r.picked.length < form.pick.min) throw new Error(`tick at least ${form.pick.min}`);
      l.gate.wait.resolve({ approve: true, comment, response: r });
    } else l.gate.wait.resolve({ approve, comment });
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
    if (name === "sources") return this.searchSourcesTool(String(args.query ?? args.q ?? ""), args.kind ? String(args.kind) : undefined, Number(args.limit) || undefined);
    if (name === "source") return this.readSourceTool(String(args.id ?? ""), Number(args.offset ?? 0));
    if (name === "fetch") return this.fetchTool(run, String(args.url ?? ""), Number(args.offset ?? 0), args.refresh === true);
    if (name === "lookup") return this.lookupTool(run, args);
    if (name === "read") return readFileTool(run.workspace, args);
    if (name === "edit" || name === "write") {
      const live = this.live.get(runId);
      const st = live?.activeStage ? this.pipelineOf(run).stages[live.activeStage] : undefined;
      const perm = st?.type === "agent" ? stagePermissions(st) : "read_only";
      const denied = perm === "read_only" || perm === "no_edit" || (Array.isArray(perm) && perm.some((r) => r.action === "edit" && r.effect === "deny"));
      if (denied) return "This stage can't change the article: it reads and reports. Say what should change in your finish tool's summary or findings.";
      const out = name === "edit" ? editFileTool(run.workspace, args) : writeFileTool(run.workspace, args);
      return out;
    }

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

  /**
   * A researcher's answer goes into the source library, with the sources it
   * names, so the next article that asks the same thing finds it there.
   */
  private keepAnswer(run: Run, author: string, sig: { summary?: string; answer?: string; sources?: string[]; confidence?: string }) {
    try {
      const use = { runId: run.id, page: null };
      for (const line of sig.sources ?? []) {
        const url = /https?:\/\/[^\s)>\]]+/.exec(line)?.[0]?.replace(/[.,;]+$/, "");
        if (!url) continue;
        const title = line.replace(url, "").replace(/[<>()[\]]/g, " ").replace(/^[\s:–—-]+|[\s:–—-]+$/g, "").replace(/\s+/g, " ").trim();
        this.library.upsert({ title: title || url, kind: "web", url }, "answer", use);
      }
      this.library.upsert(
        {
          title: `Research: ${firstLine(sig.summary || run.title).slice(0, 160)}`,
          kind: "note",
          notes: `Answered by ${author} for "${run.title}"${sig.confidence ? ` (confidence: ${sig.confidence})` : ""}.`,
          text: `${sig.answer ?? ""}${sig.sources?.length ? `\n\nSources:\n${sig.sources.map((s) => `- ${s}`).join("\n")}` : ""}`,
          tags: ["research-answer"],
        },
        "answer",
        use,
      );
    } catch {}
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
      const maxSteps = stepLimit(p, run);
      if (run.steps - (run.meta?.stepBase ?? 0) >= maxSteps)
        return this.fail(runId, `this pipeline's step limit (${maxSteps}, set in limits.max_steps${p.limits.steps_per_subject ? " and steps_per_subject" : ""}) was reached; Retry carries on from here`);
      const cap = this.costCap(p);
      const spent = run.costUsd - (run.meta?.costBase ?? 0);
      if (cap && spent >= cap) return this.fail(runId, `cost limit ($${cap}) reached: spent $${spent.toFixed(2)}${run.meta?.costBase ? " since the last retry" : ""}`);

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
        case "ask":
          return await this.runAskStage(run, p, stageId, stage, visit, l);
        case "loop":
          return await this.runLoop(run, p, stageId, stage, l);
        case "lookup":
          return await this.runLookupStage(run, p, stageId, stage, visit, l);
        case "fill":
          return await this.runFillStage(run, p, stageId, stage, visit, l);
        case "vars":
          return await this.runVarsStage(run, p, stageId, stage, visit, l);
        case "branch":
          return await this.runBranchStage(run, p, stageId, stage, visit, l);
        case "compose":
          return await this.runComposeStage(run, p, stageId, stage, visit, l);
        case "research":
          return await this.runResearchStage(run, p, stageId, stage, visit, l);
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
    // The run switched models: a session keeps the model it was made with, so start a new one.
    if (session && run.meta?.modelSince && session.created < run.meta.modelSince) session = undefined;
    const firstTurn = !session;
    if (!session) {
      const sessionId = await this.backend.createSession({
        runId: run.id,
        stage: stageId,
        title: `${run.title} · ${title}${persistent ? "" : ` #${visit.n}`}`,
        directory: run.workspace,
        permissions: permissionRules(stagePermissions(stage)),
        role: stage.role,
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
    const changes = files?.exists ? this.changesFor(run, p, stageId, stage, firstTurn, files.bundle) : undefined;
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
      research: firstTurn ? this.researchBrief(run) : undefined,
      changes,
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
      await this.ensureTools(this.mustRun(run.id), stageId);
      const res = await this.backend.turn(sessionId, text, l.abort.signal);
      this.updateSession(sessionId, { state: res.ok ? "idle" : "error" });
      if (l.abort.signal.aborted) {
        await this.backend.interrupt(sessionId).catch(() => {});
        throw l.abort.signal.reason instanceof Stop ? l.abort.signal.reason : new Stop(l.stopReason ?? "pause");
      }
      last = res.lastText || last;
      if (l.signal) break;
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
      // Going idle can be the tools having dropped: put them back first, and tell the agent.
      text = nudge(stage, nudges, stage.nudges, await this.ensureTools(this.mustRun(run.id), stageId));
    }

    const sig = l.signal!;
    // What this stage has seen: its next turn (or the next review) gets the changes since.
    const now = readArticle(run.workspace);
    if (now.exists) this.store.setSeenBundle(run.id, stageId, now.bundle);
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
      this.keepAnswer(run, title, sig);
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
      kind: sig.forcedBy ? "comment" : stage.role === "worker" ? "submission" : "verdict",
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
      // Run variables, a list's values joined with "; " (DECAY_VARS has them as JSON).
      ...Object.fromEntries(Object.entries(run.meta?.vars?.[""] ?? {}).map(([k, v]) => [k, v.join("; ")])),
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
        DECAY_VARS: JSON.stringify(this.mustRun(run.id).meta?.vars?.[""] ?? {}),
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
    if (outcome === "pass" && stage.save) {
      const problem = await this.saveCommandOutput(run, p, stageId, stage, res.output, visit).catch((err: Error) => `Couldn't save its output: ${err.message}`);
      if (problem) {
        this.log(run.id, { kind: "system", stage: stageId, visit: visit.n, outcome: "error", body: problem });
        return "error";
      }
    }
    if (outcome === "pass" && stage.vars) {
      const ov = commandOutputVars(res.output, stage.save?.parse ?? "json", stage.save?.match);
      const base = this.stageVars(run, p, subjectsOf(run)[0]);
      const changes = this.applyRunVars(run, p, undefined, stage.vars, (k) => (k in ov ? ov[k] : base[k]));
      if (changes.length) this.log(run.id, { kind: "vars", stage: stageId, visit: visit.n, author: title, body: changes.join("; ") });
    }
    if (outcome === "fail") {
      const tail = res.output.trimEnd().slice(-3000);
      l.handoff = { kind: "command", todos: [], summary: `\`${cmd}\` ${status}.${tail ? `\n\n\`\`\`\n${tail}\n\`\`\`` : ""}`, findings: [] };
    }
    return outcome;
  }

  /**
   * Ask a person: the prompt, a box to type into, a list to tick, a button
   * for each way on. What they type and tick become run variables; the
   * button is the outcome.
   */
  private async runAskStage(run: Run, p: Pipeline, stageId: string, stage: AskStage, visit: Visit, l: LiveRun): Promise<string> {
    const title = stage.title ?? stageId;
    const { subject, index } = this.subjectHere(run, p, stageId);
    let page: BundlePage | undefined;
    try {
      page = this.articlePage(run, subject, index).page;
    } catch {}
    const vars = this.stageVars(run, p, subject, page);
    const look = (k: string) => vars[k];
    const choices = stage.choices ? Object.entries(stage.choices).map(([id, label]) => ({ id, label })) : [{ id: "answered", label: "Continue" }];
    const options = stage.pick ? unique((Array.isArray(stage.pick.from) ? stage.pick.from : [stage.pick.from]).flatMap((t) => expandValues(t, look)).filter(Boolean)) : [];
    const form: AskForm = {
      ...(stage.input
        ? {
            input: {
              var: stage.input.var,
              ...(stage.input.label ? { label: stage.input.label } : {}),
              ...(stage.input.placeholder ? { placeholder: stage.input.placeholder } : {}),
              value: stage.input.default ? expandValues(stage.input.default, look).join(stage.input.split === "lines" ? "\n" : " ") : "",
              required: stage.input.required,
              split: stage.input.split,
            },
          }
        : {}),
      ...(stage.pick ? { pick: { var: stage.pick.var, ...(stage.pick.label ? { label: stage.pick.label } : {}), options, ticked: stage.pick.ticked === "all" ? options : [], min: stage.pick.min } } : {}),
      choices,
    };
    const body = expandTemplate(stage.prompt, look);
    const ask =
      this.store.openAsks(run.id, "gate").find((a) => a.stage === stageId) ??
      this.store.addAsk({ id: newId(), runId: run.id, stage: stageId, kind: "gate", title, body, data: { visit: visit.n, form } });
    this.bus.emit({ type: "ask", ask });
    const wait = deferred<{ approve: boolean; comment: string; response?: AskResponse }>();
    l.gate = { askId: ask.id, wait };
    this.setRun(run.id, { status: "waiting" });
    const onAbort = () => wait.resolve({ approve: false, comment: "__aborted__" });
    l.abort.signal.addEventListener("abort", onAbort, { once: true });
    const decision = await wait.promise;
    l.abort.signal.removeEventListener("abort", onAbort);
    l.gate = undefined;
    if (decision.comment === "__aborted__") throw l.abort.signal.reason instanceof Stop ? l.abort.signal.reason : new Stop(l.stopReason ?? "pause");
    const r = decision.response ?? {};
    const outcome = l.signal?.forcedBy ? l.signal.outcome : (r.choice ?? choices[0]!.id);
    const label = choices.find((c) => c.id === outcome)?.label ?? outcome;
    // What they typed and ticked: run variables (as typed, never expanded as templates).
    const set: Record<string, string[]> = {};
    if (stage.input && r.text !== undefined) {
      const text = r.text.trim();
      set[stage.input.var] = stage.input.split === "lines" ? text.split(/\r?\n/).map((x) => x.trim()).filter(Boolean) : text ? [text] : [];
    }
    if (stage.pick && r.picked !== undefined) set[stage.pick.var] = r.picked.filter((x) => options.includes(x));
    if (Object.keys(set).length) this.setRunVariables(run.id, this.varScopeKey(run, subject), set, "human");
    const resolved = this.store.resolveAsk(ask.id, outcome);
    if (resolved) this.bus.emit({ type: "ask", ask: resolved });
    this.setRun(run.id, { status: "running" });
    const said = [
      stage.input && set[stage.input.var] ? `${stage.input.label ?? `\`${stage.input.var}\``}: ${set[stage.input.var]!.map((x) => `“${x}”`).join(", ") || "(nothing)"}` : "",
      stage.pick && set[stage.pick.var] ? `Ticked ${set[stage.pick.var]!.length} of ${options.length}${set[stage.pick.var]!.length < options.length ? ` (left out ${options.filter((o) => !set[stage.pick!.var]!.includes(o)).map((x) => `“${x}”`).join(", ")})` : ""}.` : "",
      decision.comment.trim(),
    ].filter(Boolean);
    this.log(run.id, { kind: "gate", stage: stageId, visit: visit.n, author: "human", outcome, body: [`**${label}**.`, ...said].join("\n\n") });
    if (decision.comment.trim()) l.handoff = { kind: "human", todos: [], summary: decision.comment.trim(), findings: [] };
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
      if (!st.items.length) st.items = subjectsOf(run).map((x, i) => ({ ...fresh(subjectItem(x), "list"), subject: i }));
    } else if (!st.items.length) {
      st.items = stage.items.map((x) => fresh(x, "list"));
    }
    const cap = itemLimit(stage, run);
    if (st.items.length > cap) {
      const keep = st.items.filter((i) => i.status !== "pending");
      const room = Math.max(0, cap - keep.length);
      const pending = st.items.filter((i) => i.status === "pending");
      if (pending.length > room) notes.push(`Only ${cap} items are allowed (max_items); ${pending.length - room} were dropped.`);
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
      this.setRun(run.id, { meta }); // so the conversation and UI show the item while it's briefed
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
        [...notes, `**${name}** · item ${it.n} of ${st.items.length}${it.source === "fix" ? " (fix)" : ""}: ${stage.items === "subjects" ? subjectLabel(run, it) : firstLine(it.text)}`].join(" ") +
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
    const cap = itemLimit(loop, run);
    const room = Math.max(0, cap - st.items.length);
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
        (add.length < texts.length ? ` ${texts.length - add.length} more didn't fit (max_items: ${cap} items in all).` : ""),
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
        role: "briefing",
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
      await this.ensureTools(this.mustRun(run.id), loopId);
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

  /**
   * The subjects a stage acts on, with their place in the run: inside a loop
   * over the subjects, the loop's current one (each subject researched in
   * turn); otherwise every subject, or none for `each: run`.
   */
  private scopeOf(run: Run, p: Pipeline, stageId: string, each?: string): { subject: Subject | undefined; index: number }[] {
    if (each === "run") return [{ subject: undefined, index: 0 }];
    const all = subjectsOf(run);
    const ctx = this.loopContext(this.mustRun(run.id), p, stageId);
    if (ctx?.stage.items === "subjects") {
      // The item's subject (older runs: the first whose text it is).
      const i = typeof ctx.item.subject === "number" && all[ctx.item.subject] ? ctx.item.subject : all.findIndex((x) => subjectItem(x) === ctx.item.text);
      if (i >= 0) return [{ subject: all[i], index: i }];
    }
    return all.map((subject, index) => ({ subject, index }));
  }

  /** The one subject a deciding stage (branch, ask) looks at: the loop's current one, or the first. */
  private subjectHere(run: Run, p: Pipeline, stageId: string): { subject: Subject; index: number } {
    const s = this.scopeOf(run, p, stageId)[0]!;
    return { subject: s.subject ?? subjectsOf(run)[0]!, index: s.index };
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
  async checkRun(run: Run, rules: Partial<CheckRules>, files?: { bundle: string; images: string }, links: "fetch" | "cached" = "fetch"): Promise<CheckReport> {
    const f = files ?? readArticle(run.workspace);
    const parsed = parseBundleText(f.bundle).bundle;
    return checkBundle({
      bundle: f.bundle,
      images: f.images,
      seed: run.meta?.seed,
      vocabulary: await this.vocabulary(),
      rules,
      subjects: run.meta?.subjects?.map((x) => x.name),
      siteLinks: parsed ? await this.siteLinks(parsed, links) : undefined,
    });
  }

  /** Look the bundle's outside links up on the Decaynet site (cached for ten minutes). */
  /**
   * Look the bundle's outside links up on the Decaynet site. "cached" answers
   * only from what's already known (and looks the rest up in the background,
   * for next time), so showing an article never waits on the site.
   */
  async siteLinks(bundle: Bundle, mode: "fetch" | "cached" = "fetch"): Promise<Record<string, SiteLink> | undefined> {
    const site = this.site();
    if (!site) return undefined;
    const targets = siteLinkTargets(bundle).slice(0, 40);
    const out: Record<string, SiteLink> = {};
    const missing: string[] = [];
    const norm = (x: unknown) => String(x ?? "").toLowerCase().replace(/&/g, " and ").replace(/[.,'’"()]/g, "").replace(/^the /, "").replace(/\s+/g, " ").trim();
    const one = async (t: string) => {
      const key = `${site}|${t}`;
      const hit = this.linkCache.get(key);
      if (hit && Date.now() - hit.at < VOCAB_TTL) return (out[t] = hit.v);
      const slug = /^\[\[(.+)\]\]$/.exec(t)?.[1];
      const q = slug ? slug.replace(/[-_]+/g, " ") : t;
      const url = `${site}/api/search?q=${encodeURIComponent(q)}&limit=6`;
      try {
        let rows: Record<string, unknown>[];
        const known = this.cache.peek(url, "site");
        if (known && known.status < 400) rows = JSON.parse(known.body);
        else if (mode === "cached") return void missing.push(t);
        else {
          const res = await this.siteFetch(url);
          if (!res.ok) return;
          rows = (await res.json()) as Record<string, unknown>[];
        }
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
    if (missing.length && !this.warming) {
      this.warming = true;
      void this.siteLinks({ pages: [{ name: "", links: missing.filter((t) => !t.startsWith("[[")).map((target) => ({ predicate: "part_of", target })), article: missing.filter((t) => t.startsWith("[[")).join(" ") }] }, "fetch")
        .catch(() => {})
        .finally(() => (this.warming = false));
    }
    return out;
  }
  private warming = false;

  // -------------------------------------------------------------------------
  // Where the subject is
  // -------------------------------------------------------------------------

  /** The run's place context (place.json in its folder), rebuilt from the bundle as it is now when asked. */
  async placeFor(run: Run, rebuild = false, at?: string[], subject?: Subject): Promise<Place | null> {
    if (!run.workspace) return null;
    // Another subject of a group: its own place, worked out each time (place.json is the first subject's).
    if (subject && subjectsOf(run).findIndex((x) => subjectKey(x) === subjectKey(subject)) > 0) {
      const files = this.articleFiles(run);
      return buildPlace({ site: this.site(), http: this.siteFetch, bundle: parseBundleText(files.bundle).bundle ?? run.meta?.seed ?? { pages: [] }, subject, at });
    }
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

  /** decay_lookup: an agent looks something up; the results also go into the dossier. */
  /** decay_lookup (and the MCP server's lookup): one source, several, or the list of them. */
  async lookupTool(run: Run | null, args: Record<string, unknown>): Promise<string> {
    const { source, sources, ...rest } = args;
    // One source, several (a list or "a, b"), or none / "list": the list of sources.
    const names = [source, sources]
      .flatMap((x) => (Array.isArray(x) ? x : typeof x === "string" ? x.split(/[,;]/) : []))
      .map((x) => String(x).trim())
      .filter(Boolean);
    const enabled = this.lookups.catalog().filter((x) => x.enabled);
    if (!names.length || names.some((n) => /^(list|help|sources|\?)$/i.test(n)))
      return `The sources \`${TOOL_NAMES.lookup}\` can query (set \`source\` to an id, or to a list of ids to run several at once; leave out q/lat/lon to use the subject's name and place):\n\n${describeSources(enabled)}`;
    const results = await Promise.all(names.slice(0, 8).map((n) => this.lookups.run(n, rest, run)));
    const out: string[] = [];
    for (const res of results) {
      if (run && res.items.length) this.lookups.dossier(run, `${res.title}: ${res.query}`, res.markdown);
      out.push(compactLookup(res));
    }
    const saved = run?.workspace && results.some((r) => r.items.length);
    return out.join("\n\n") + (saved ? `\n\n(Each result in full, with its whole text, is in ${DOSSIER_FILE}: read it with ${TOOL_NAMES.read}; library sources with ${TOOL_NAMES.source}.)` : "");
  }

  /**
   * A lookup stage: the source, for each subject (or once), with no agent;
   * with `for_each`, once per value of a run variable as well.
   * found: something came back; empty: nothing did; error: every lookup failed.
   * Results go to the Research tab and DOSSIER.md; the conversation gets them
   * in full (report: full, for agents) or a line (report: summary).
   * With `save`, what it found about the subject is also written into the
   * article; with `vars`, into run variables.
   */
  private async runLookupStage(run: Run, p: Pipeline, stageId: string, stage: LookupStage, visit: Visit, l: LiveRun): Promise<string> {
    const title = stage.title ?? stageId;
    if (l.signal?.forcedBy) return l.signal.outcome;
    const scope = this.scopeOf(run, p, stageId, stage.each);
    const many = subjectsOf(run).length > 1;
    const report = stage.report ?? (Object.values(p.stages).some((s) => s.type === "agent") ? "full" : "summary");
    const results: LookupOutcome[] = [];
    const sections: string[] = [];
    const summary: string[] = [];
    const saved: string[] = [];
    const varNotes: string[] = [];
    let changed = false;
    for (const { subject, index: i } of scope) {
      const who = many && subject ? subjectLabelOf(subject) : "";
      const base = this.stageVars(run, p, subject);
      const fe = stage.for_each;
      const terms: (string | undefined)[] = fe ? listOf(base[fe.var]).slice(0, fe.max) : [undefined];
      if (fe && !terms.length) {
        summary.push(`${who ? `**${who}**: ` : ""}\`${fe.var}\` has no values, so nothing was looked up.`);
        continue;
      }
      // Results by what they are, with the terms that found them: one entry however many terms found it.
      const merged = new Map<string, { item: FormattedItem; terms: string[] }>();
      let subjectFailed = 0;
      for (const term of terms) {
        const vars = term === undefined ? base : { ...base, [fe!.as]: term };
        const args = expandArgs(stage.args, vars);
        this.emitActivity(run.id, stageId, null, "prompt", `Round ${visit.n}${who ? ` · ${who}` : ""}${term ? ` · ${term}` : ""}`, `Looking up ${JSON.stringify(args)} in ${stage.source}`);
        const res = await this.lookups.run(stage.source, args, run, { subject, subjectIndex: i });
        results.push(res);
        if (res.error) subjectFailed++;
        this.emitActivity(run.id, stageId, null, "output", null, `${res.markdown}\n\n(${(res.ms / 1000).toFixed(1)} s)`);
        // Agents read the conversation: a short entry per result (the full text is in DOSSIER.md and the Research tab).
        sections.push((who ? `### ${who}${term ? ` · ${term}` : ""}\n\n` : term ? `### ${term}\n\n` : "") + compactLookup(res));
        for (const it of res.items) {
          const k = (it.url ?? `${it.title}|${(it.text ?? "").slice(0, 80)}`).toLowerCase();
          const have = merged.get(k);
          if (have) {
            if (term && !have.terms.includes(term)) have.terms.push(term);
          } else merged.set(k, { item: it, terms: term ? [term] : [] });
        }
        if (res.items.length) this.lookups.dossier(run, [title, who, term].filter(Boolean).join(" · "), res.markdown);
      }
      const items = [...merged.values()].map((m) => m.item);
      const failedNote = subjectFailed ? ` (${subjectFailed} of ${terms.length} failed: ${results.at(-1)?.error ?? "see the Research tab"})` : "";
      summary.push(
        `${who ? `**${who}**: ` : ""}${items.length ? `${items.length} result${items.length === 1 ? "" : "s"}` : "nothing found"}` +
          (fe ? ` for ${terms.length} value${terms.length === 1 ? "" : "s"} of \`${fe.var}\`` : "") +
          (items.length ? `: ${items.slice(0, 3).map((it) => `“${clipText(it.title, 70)}”`).join(", ")}${items.length > 3 ? "…" : ""}` : "") +
          failedNote,
      );
      if (!items.length) continue;
      this.addRunResearch(run, {
        stage: { id: stageId, title },
        source: stage.source,
        sourceTitle: results.at(-1)?.title ?? stage.source,
        subject: who || undefined,
        items: [...merged.values()].map((m) => ({ ...m, ...(typeof m.item.data?.score === "number" ? { score: m.item.data.score as number } : {}) })),
        about: {
          names: unique([subject?.name ?? "", ...listOf(base["page.names"]), ...listOf(base.names)].filter(Boolean)),
          // The addresses it went by, and the places a research flow gathered (a parcel's range, a range a listing gave).
          addresses: unique([subject?.address ?? "", ...listOf(base["page.addresses"]), ...listOf(base.addresses), ...listOf(base.places)].filter(Boolean)),
          partials: listOf(base.short_names),
          // Your files are of the town already; everything else should name it.
          ...(() => {
            const city = listOf(base["region.city"])[0] || subject?.address?.split(",")[1]?.trim();
            return stage.source !== "corpus" && city && !/^\d/.test(city) ? { city } : {};
          })(),
        },
      });
      // What later stages can use: ${stage_id.title}, ${stage_id.data.architect}, ${stage_id.all.title}…
      const used = pickItems(items, stage.save ?? { pick: "best", within: 30 }, subject);
      const best = itemVars(used[0] ?? items[0]!);
      const all = allItemVars(items);
      // ${at.…}: every result at the subject's address or one of the run's places (each parcel covering part of a range).
      const at = atAddress(items, unique([subject?.address ?? "", ...listOf(base.places)].filter(Boolean)));
      // ${here.…}: every result its point is in (the parcel the address point falls on).
      const here = atPoint(items);
      Object.assign(at, here);
      this.saveValues(run.id, subject, stageId, { ...best, ...all, ...at, count: String(items.length) });
      if (stage.vars) {
        const r = this.applyRunVars(run, p, subject, stage.vars, (k) => (k in best ? best[k] : k in all ? all[k] : k in at ? at[k] : /^(at|here)\./.test(k) ? [] : k === "count" ? String(items.length) : base[k]));
        if (r.length) varNotes.push(`${who ? `**${who}**: ` : ""}${r.join("; ")}`);
      }
      if (!stage.save) continue;
      try {
        const r = await this.saveLookup(run, p, stage, subject, i, items, used, base);
        if (r.changed) changed = true;
        if (r.note) saved.push(who ? `**${who}**: ${r.note}` : r.note);
      } catch (err) {
        saved.push(`${who ? `**${who}**: ` : ""}couldn't save: ${(err as Error).message}`);
      }
    }
    const found = results.reduce((n, r) => n + r.items.length, 0);
    const failed = results.filter((r) => r.error);
    const outcome = found ? "found" : results.length && failed.length === results.length ? "error" : "empty";
    const body =
      report === "full"
        ? truncateMiddle(sections.join("\n\n---\n\n"), 24_000) + (found ? `\n\n(In ${DOSSIER_FILE} and the Research tab, with everything else looked up for this article.)` : "")
        : `${summary.join("\n\n")}${found ? "\n\n(The results are in the Research tab and DOSSIER.md.)" : ""}`;
    this.log(run.id, {
      kind: "lookup",
      stage: stageId,
      visit: visit.n,
      author: title,
      outcome,
      body,
      data: { source: stage.source, found, failed: failed.length, lookups: results.length, report, ms: results.reduce((n, r) => n + r.ms, 0) },
    });
    if (varNotes.length) this.log(run.id, { kind: "vars", stage: stageId, visit: visit.n, author: title, body: varNotes.join("\n\n") });
    // What was consulted (so the digest can say which directories don't list the subject), and the digest.
    const fresh = this.store.getRun(run.id) ?? run;
    if (!fresh.meta?.consulted?.includes(stage.source)) this.setRun(run.id, { meta: { ...fresh.meta, consulted: [...(fresh.meta?.consulted ?? []), stage.source] } });
    this.writeDigest(run.id);
    if (stage.save) {
      this.log(run.id, { kind: "fill", stage: stageId, visit: visit.n, author: title, outcome: changed ? "done" : "unchanged", body: saved.length ? saved.join("\n\n") : "Nothing found to write into the article." });
      if (changed && p.article.revisions) this.snapshotRevision(run, `${title}: saved what it found`, stageId, visit.n, true);
    }
    return outcome;
  }

  /**
   * A branch stage: the first case listing the value (the subject's kind, by
   * default) is the outcome; `other` when none does. In a run of several
   * subjects, the first subject decides.
   */
  private async runBranchStage(run: Run, p: Pipeline, stageId: string, stage: BranchStage, visit: Visit, l: LiveRun): Promise<string> {
    const title = stage.title ?? stageId;
    if (l.signal?.forcedBy) return l.signal.outcome;
    const { subject, index } = this.subjectHere(run, p, stageId);
    let page: BundlePage | undefined;
    try {
      page = this.articlePage(run, subject, index).page;
    } catch {}
    const vars = this.stageVars(run, p, subject, page);
    const value = expandTemplate(stage.value, (k) => vars[k]).trim();
    const v = value.toLowerCase();
    const hit = Object.entries(stage.cases).find(([, values]) =>
      values.some((c) => {
        const re = /^\/(.+)\/([a-z]*)$/.exec(c.trim());
        if (re) {
          try {
            return new RegExp(re[1]!, re[2]!.includes("i") ? re[2] : `${re[2]}i`).test(value);
          } catch {
            return false;
          }
        }
        return c.trim().toLowerCase() === v;
      }),
    );
    const outcome = hit ? hit[0] : "other";
    const who = subject?.name ?? run.title;
    const body = value
      ? `${who}: \`${stage.value}\` is “${value}” → **${outcome}**${hit ? "" : ` (no case lists “${value}”)`}.`
      : `${who}: \`${stage.value}\` has no value → **other**.`;
    this.emitActivity(run.id, stageId, null, "output", null, body);
    this.log(run.id, { kind: "branch", stage: stageId, visit: visit.n, author: title, outcome, body });
    return outcome;
  }

  /**
   * A research stage: everything a person, an organization or a building
   * calls for, searched for each subject in scope (inside a loop over the
   * subjects, the current one). One checklist per subject goes to the
   * conversation; what was found goes to the Research tab and RESEARCH.md.
   */
  private async runResearchStage(run: Run, p: Pipeline, stageId: string, stage: ResearchStage, visit: Visit, l: LiveRun): Promise<string> {
    const title = stage.title ?? stageId;
    if (l.signal?.forcedBy) return l.signal.outcome;
    const scope = stage.each === "run" ? [{ subject: subjectsOf(run)[0], index: 0 }] : this.scopeOf(run, p, stageId);
    let looked = 0;
    let failed = 0;
    let changed = false;
    for (const { subject, index } of scope) {
      if (l.abort.signal.aborted) break;
      const r = await this.researchSubject(run, p, stageId, stage, subject ?? { name: run.title }, index);
      looked += r.looked;
      failed += r.failed;
      if (r.changed) changed = true;
      this.log(run.id, { kind: "lookup", stage: stageId, visit: visit.n, author: title, outcome: "done", body: r.card, data: { research: true, flow: r.flow, subject: subject ? subjectLabelOf(subject) : undefined, found: r.total } });
    }
    this.writeDigest(run.id);
    this.bus.emit({ type: "research", runId: run.id });
    if (changed && p.article.revisions) this.snapshotRevision(run, `${title}: saved what it found`, stageId, visit.n, true);
    return looked && failed === looked ? "error" : "done";
  }

  /**
   * Look it all up again: every subject's research run anew into the Research tab (from the cache
   * where it has the pages), saving nothing into the article. For a run whose results were lost, or
   * to fetch what the sources have now. In the background; `researchAgainJobs` says how far it is.
   */
  researchAgain(runId: string, opts: { onlyEmpty?: boolean } = {}): { subjects: number } {
    const run = this.mustRun(runId);
    if (!run.workspace || !existsSync(run.workspace)) throw new Error("the run has no article folder yet");
    // Waiting for you (or paused) is fine: no stage is running. Only a stage at work is in the way.
    if (this.live.has(runId) && run.status === "running") throw new Error("a stage is running; look things up again once it has stopped or is waiting for you");
    const busy = this.researchAgainJobs.get(runId);
    if (busy?.state === "working") throw new Error("it's already looking everything up again");
    const p = this.pipelineOf(run);
    const found = Object.entries(p.stages).find(([, st]) => st.type === "research") as [string, ResearchStage] | undefined;
    if (!found) throw new Error("this run's pipeline has no research stage to look things up again with");
    const [stageId, stage] = found;
    const all = subjectsOf(run);
    // As the stage does: one subject for a run-wide stage, otherwise each.
    const subjects = (all.length ? all : [{ name: run.title }]).slice(0, stage.each === "run" ? 1 : undefined).map((subject, index) => ({ subject, index }));
    const many = subjects.length > 1;
    const todo = opts.onlyEmpty ? subjects.filter(({ subject }) => !this.research(runId, many ? subjectLabelOf(subject) : undefined).length) : subjects;
    const job = { state: "working" as "working" | "done" | "failed", done: 0, total: todo.length, current: "", message: "" };
    this.researchAgainJobs.set(runId, job);
    // Nothing saved: the article and its revisions stay as they are.
    const collect = { ...stage, save: false } as ResearchStage;
    void (async () => {
      let results = 0;
      try {
        for (const { subject, index } of todo) {
          job.current = subject.name;
          this.bus.emit({ type: "research", runId });
          const r = await this.researchSubject(this.mustRun(runId), p, stageId, collect, subject, index);
          results += r.total;
          job.done++;
          this.writeDigest(runId);
          this.bus.emit({ type: "research", runId });
        }
        Object.assign(job, { state: "done", current: "", message: `Looked everything up again for ${todo.length} subject${todo.length === 1 ? "" : "s"}: ${results.toLocaleString("en-US")} results.` });
        this.log(runId, { kind: "system", body: `${job.message} Nothing was saved into the article; see the Research tab.` });
      } catch (err) {
        Object.assign(job, { state: "failed", current: "", message: (err as Error).message });
      }
      this.bus.emit({ type: "research", runId });
    })();
    return { subjects: todo.length };
  }

  /** Research one subject; returns its checklist. */
  private async researchSubject(
    run: Run,
    p: Pipeline,
    stageId: string,
    stage: ResearchStage,
    subject: Subject,
    index: number,
  ): Promise<{ card: string; flow: Flow; total: number; looked: number; failed: number; changed: boolean }> {
    const many = subjectsOf(run).length > 1;
    const who = many ? subjectLabelOf(subject) : undefined;
    let page: BundlePage | undefined;
    try {
      page = this.articlePage(run, subject, index).page;
    } catch {}
    const base = this.stageVars(run, p, subject, page);
    const city = (listOf(base["region.city"])[0] || subject.address?.split(",")[1]?.trim() || "").replace(/^\d.*$/, "");
    const flow = researchFlow(stage.kind, subject.kind || (page?.kind as string | undefined), subject.name);
    const skip = new Set<string>(stage.skip);
    const place = flow !== "person";
    const lines: CheckLine[] = [];
    const problems: string[] = [];
    const consulted = new Set<string>();
    let looked = 0;
    let failedLookups = 0;
    let changed = false;
    /** It couldn't be put on the map: the place sources say so once, not each. */
    let noPlace = false;

    // What it is called, and where.
    const own = ownNames([subject.name, ...listOf(base["page.names"])]);
    let { names, short } = searchNames(flow, own, city);
    const places = unique([subject.address ?? "", ...listOf(base["page.addresses"])].filter(Boolean));
    const clean = cleanSubjectName(subject.name);
    if (place && !places.length && guessShape(clean) === "address") places.push(clean);
    const addPlaces = (xs: string[]) => {
      for (const x of xs.map((v) => v.trim()).filter(Boolean)) if (!places.some((pl) => pl.split(",")[0]!.trim().toLowerCase() === x.split(",")[0]!.trim().toLowerCase())) places.push(x);
    };
    const about = (source: string) => ({
      names: unique([clean, ...own, ...names]).filter(Boolean),
      addresses: addressForms(places),
      partials: short,
      ...(source !== "corpus" && city ? { city } : {}),
    });
    const sourceTitle = (id: string) => (id === "corpus" ? "Your directories" : (sourceInfo(id)?.title ?? id));

    /** One source, once or once per term; its results recorded in the Research tab. */
    const search = async (label: string, source: string, terms: (string | undefined)[], args: (term?: string) => Record<string, unknown>, bg: { progress?: () => void; gone?: () => boolean } = {}) => {
      const merged = new Map<string, { item: FormattedItem; terms: string[]; score?: number }>();
      let errors = 0;
      let refused = "";
      let error = "";
      let sTitle = sourceTitle(source);
      for (const [n, term] of terms.entries()) {
        if (bg.gone?.()) break;
        // The source's first page of results, most relevant first (a stage's own limit when it gives one).
        const a = args(term);
        this.emitActivity(run.id, stageId, null, "prompt", `${subject.name} · ${label}${terms.length > 1 ? ` (${n + 1} of ${terms.length})` : ""}${term ? ` · ${term}` : ""}`, `Looking up ${JSON.stringify(a)} in ${source}`);
        // In the background nothing waits on it: a failing page is retried at length.
        const res = await this.lookups.run(source, a, run, { subject, subjectIndex: index, ...(bg.progress ? { patient: true } : {}) });
        bg.progress?.();
        sTitle = res.title || sTitle;
        if (res.refused) {
          refused = res.error ?? "it couldn't be searched";
          if (/needs a place/i.test(refused)) noPlace = true;
        }
        else if (res.error) {
          errors++;
          error = res.error;
        }
        for (const it of res.items) {
          const k = (it.url ?? `${it.title}|${(it.text ?? "").slice(0, 80)}`).toLowerCase();
          const have = merged.get(k);
          const score = typeof it.data?.score === "number" ? (it.data.score as number) : undefined;
          if (have) {
            if (term && !have.terms.includes(term)) have.terms.push(term);
          } else merged.set(k, { item: it, terms: term ? [term] : [], ...(score !== undefined ? { score } : {}) });
        }
        if (res.items.length) this.lookups.dossier(run, [label, who, term].filter(Boolean).join(" · "), res.markdown);
      }
      if (!refused) {
        consulted.add(source);
        looked++;
        if (terms.length && errors === terms.length) failedLookups++;
      }
      const items = [...merged.values()].map((m) => m.item);
      if (items.length && !bg.gone?.()) this.addRunResearch(run, { stage: { id: stageId, title: label }, source, sourceTitle: sTitle, ...(who ? { subject: who } : {}), items: [...merged.values()], about: about(source) });
      const failedAll = !!refused || (terms.length > 0 && errors === terms.length);
      if (failedAll && !/needs a place/i.test(refused)) problems.push(`${sTitle}: ${whyFailed(refused || error)}`);
      else if (errors) problems.push(`${sTitle}: ${errors} of ${terms.length} searches failed (${whyFailed(error)})`);
      return { items, merged, title: sTitle, failed: failedAll, why: whyFailed(refused || error), errors };
    };
    const saveFrom = async (source: string, items: FormattedItem[], save: Partial<LookupSave>) => {
      if (!stage.save || !items.length) return { used: pickItems(items, { pick: "best", within: save.within ?? 30 }, subject), note: "" };
      const full = { pick: "best", within: 30, auto: true, cite: true, ...save } as LookupSave;
      const used = pickItems(items, full, subject);
      try {
        const r = await this.saveLookup(run, p, { type: "lookup", source, save: full } as LookupStage, subject, index, items, used, base);
        if (r.changed) changed = true;
        const said = r.changed ? r.note.split("\n").find((x) => x.startsWith("From ") || x.startsWith("Added ")) : "";
        return { used, note: said ? said.replace(/^From \[[^\]]*\]\([^)]*\): /, "").replace(/\.$/, "") : "" };
      } catch (err) {
        return { used, note: `couldn't save: ${(err as Error).message}` };
      }
    };
    /**
     * A Library of Congress search, queued in the background (it takes 30 seconds or more a search, and
     * often asks to be left alone for a minute): its results go into the Research tab when it's done,
     * with a line in the conversation.
     */
    const later = (label: string, source: string, terms: (string | undefined)[], args: (term?: string) => Record<string, unknown>) => {
      this.background.add(run.id, `${label} for ${subject.name}`, terms.length, async (progress) => {
        const r = await search(label, source, terms, args, { progress, gone: () => !this.store.getRun(run.id) });
        // Deleted meanwhile: nothing to write to.
        if (!this.store.getRun(run.id)) return;
        const naming = this.research(run.id).filter((h) => h.source === source && (h.subject ?? undefined) === who && h.relevanceBy && h.relevanceBy !== "partial").length;
        this.writeDigest(run.id);
        this.log(run.id, {
          kind: "system",
          body: r.failed
            ? `${label} for ${subject.name} (in the background): couldn't be searched (${r.why}).`
            : `${label} for ${subject.name} (in the background): ${r.items.length ? `${r.items.length} result${r.items.length === 1 ? "" : "s"}${naming ? ` (${naming} name it or its address)` : ""}, in the Research tab` : "nothing found"}${r.errors && !r.failed ? `; ${r.errors} of ${terms.length} searches failed (${r.why})` : ""}.`,
        });
      });
      return `${label} searching in the background${terms.length > 1 ? ` (${terms.length} searches)` : ""}`;
    };
    const line = (label: string, r: { items: FormattedItem[]; failed: boolean; why: string }, text: string, none = "nothing found") =>
      lines.push(r.failed ? { status: "failed", label, text: r.why } : r.items.length ? { status: "done", label, text } : { status: "none", label, text: none });
    const quoteTitle = (it?: FormattedItem) => (it ? `“${clipText(it.title, 70)}”` : "");

    // ---- the building: the surveys, the parcels and their history, Wikidata
    if (flow === "building" && !skip.has("surveys")) {
      const before = lines.length;
      let failedBoth = 0;
      for (const [source, label] of [
        ["shaard", "Historic structures survey"],
        ["gary_heritage_survey", "Gary Black Heritage survey"],
      ] as const) {
        const r = await search(label, source, [undefined], () => ({}));
        const s = await saveFrom(source, r.items, {});
        const best = s.used[0];
        if (best) {
          const t = cleanSubjectName(String(best.title).split(/[,(]/)[0]!);
          if (ownNames([t]).length) {
            own.push(...ownNames([t]).filter((x) => !own.includes(x)));
            names = searchNames(flow, own, city).names;
          }
          if (typeof best.data?.address === "string") addPlaces([best.data.address]);
        }
        if (r.failed) failedBoth++;
        if (r.failed || r.items.length) line(label, r, `${best ? quoteTitle(best) : `${r.items.length} found, none clearly this one`}${s.note ? ` (saved: ${s.note})` : ""}`);
      }
      // Said, so "not in the surveys" is known rather than missing.
      if (lines.length === before && !failedBoth && !noPlace) lines.push({ status: "none", label: "Surveys", text: "neither the historic structures survey nor the heritage survey has it" });
    }
    if (flow === "building" && !skip.has("parcels")) {
      const r = await search("Parcel", "lake_county_parcels", [undefined], () => ({}));
      const at = r.items.filter((it) => places.some((pl) => sameAddress(String(it.data?.address ?? ""), pl)));
      const here = r.items.filter((it) => it.distance === 0);
      const s = await saveFrom("lake_county_parcels", r.items, {});
      addPlaces([...at, ...here].map((it) => String(it.data?.address ?? "")));
      const parts: string[] = [];
      if (at.length) parts.push(`${at.map((it) => String(it.data?.address ?? it.title)).join(", ")} covers the address`);
      const under = here.filter((h) => !at.includes(h));
      if (under.length) parts.push(`${under.map((it) => String(it.data?.address ?? it.title)).join(", ")} under the point`);
      if (!parts.length && r.items[0]) parts.push(`nearest is ${String(r.items[0].data?.address ?? r.items[0].title)}`);
      // The history of each: the covering parcel (by its centre) and the one the point is in.
      const hist: FormattedItem[] = [];
      let histFailed = "";
      const centres = at.filter((it) => it.data?.lat && it.data?.lon).slice(0, 2);
      for (const c of [...centres, undefined]) {
        const h = await search(c ? `Parcel history at ${String(c.data?.address ?? "the parcel")}` : "Parcel history where the point falls", "indiana_parcel_history", [undefined], () => (c ? { lat: c.data!.lat, lon: c.data!.lon } : {}));
        hist.push(...h.items);
        if (h.failed) histFailed = h.why;
      }
      addPlaces(hist.map((it) => String(it.data?.address ?? "")));
      const years = unique(hist.map((it) => String(it.date ?? "").slice(0, 4)).filter(Boolean)).sort();
      if (hist.length) parts.push(`history ${years.length > 1 ? `${years[0]}–${years.at(-1)}` : (years[0] ?? "")}${unique(hist.map((it) => String(it.data?.address ?? ""))).filter(Boolean).length > 1 ? ` (${few(unique(hist.map((it) => String(it.data?.address ?? ""))).filter(Boolean), 4)})` : ""}`);
      else if (histFailed) parts.push(`history: ${histFailed}`);
      if (!noPlace) line("Parcel", r, `${parts.join("; ")}${s.note ? ` (saved: ${s.note})` : ""}`);
    }
    if (flow !== "person" && !skip.has("wikidata") && !own.length) lines.push({ status: "none", label: "Wikidata", text: "not searched: its name only says what kind of place it is" });
    if (flow !== "person" && !skip.has("wikidata") && own.length) {
      const r = await search("Wikidata", "wikidata", [undefined], () => ({ q: `${own[0]}${city ? ` ${city}` : ""}` }));
      const s = await saveFrom("wikidata", r.items, { within: 300 });
      const best = s.used[0];
      const street = best?.data?.["street address"];
      if (Array.isArray(street)) addPlaces(street.map(String));
      if (r.failed || best) line("Wikidata", r, `${quoteTitle(best)}${s.note ? ` (saved: ${s.note})` : ""}`);
    }

    // ---- your directories: every printed form of the name; each number of each address, round again for new ranges
    const houses: string[] = [];
    let dirLine: (() => void) | null = null;
    if (!skip.has("directories")) {
      const shape = flow === "person" ? "person" : flow === "organization" ? "business" : "auto";
      const byName = names.length ? await search("Your directories, by name", "corpus", names.slice(0, 16), (q) => ({ q, match: shape, limit: 100 })) : null;
      const byShort = short.length ? await search("Your directories, by shorter names", "corpus", short.slice(0, 6), (q) => ({ q, match: "business", min_score: 0.9, limit: 100 })) : null;
      // An organization: the addresses its own listings give.
      if (flow === "organization" && byName) addPlaces([...byName.merged.values()].filter((m) => (m.score ?? 0) >= 0.85).map((m) => String(m.item.data?.address ?? "")));
      let atAddresses: Awaited<ReturnType<typeof search>> | null = null;
      if (place) {
        // Round again while listings give new numbers (908-12 Bway → 910, 912): three rounds, 60 house numbers at most.
        for (let round = 0; round < 3; round++) {
          const fresh = applyFilters(places, ["expand"]).filter((h) => !houses.includes(h)).slice(0, 60 - houses.length);
          if (!fresh.length) break;
          houses.push(...fresh);
          const r = await search("Your directories, at each address", "corpus", fresh, (q) => ({ q, match: "address", min_score: 0.9, limit: 200 }));
          atAddresses = atAddresses ? { ...r, items: [...atAddresses.items, ...r.items], merged: new Map([...atAddresses.merged, ...r.merged]) } : r;
          // A listing that gives a range (908-12 Bway): its numbers are searched too.
          const ranges = applyFilters([...r.merged.values()].filter((m) => (m.score ?? 0) >= 0.9).map((m) => String(m.item.data?.address ?? "")).filter(Boolean), ["ranges"]);
          const before = places.length;
          addPlaces(ranges);
          if (places.length === before || houses.length >= 60) break;
        }
      }
      const searchedAny = byName || byShort || atAddresses;
      // Said at the end, once the run knows the directories were searched (the editions that don't list it).
      if (searchedAny) {
        const at = lines.length;
        dirLine = () => {
        const d = this.researchDigest(run.id, who);
        const listed = unique(d.timeline.map((t) => t.year));
        const editions = d.searched.directories;
        const what = [names.length ? "by name" : "", houses.length ? `at ${rangeSummary(houses)}` : ""].filter(Boolean).join(" and ");
        const all = [byName, byShort, atAddresses].filter((x): x is NonNullable<typeof x> => !!x);
        const failedAll = all.every((x) => x.failed);
        lines.splice(at, 0,
          failedAll
            ? { status: "failed", label: "Your directories", text: all[0]!.why }
            : d.timeline.length
              ? {
                  status: "done",
                  label: "Your directories",
                  text:
                    `${d.timeline.length} listing${d.timeline.length === 1 ? "" : "s"} in ${listed.length}${editions ? ` of ${editions}` : ""} edition${(editions || listed.length) === 1 ? "" : "s"} (${listed.length > 1 ? `${listed[0]}–${listed.at(-1)}` : listed[0]}), ${what}` +
                    (d.notListed.length ? `; not listed in ${few(d.notListed.map((e) => e.year), 6)}` : "") +
                    (d.maybe.length ? `; ${d.maybe.length} possible match${d.maybe.length === 1 ? "" : "es"} to check` : ""),
                }
              : { status: "none", label: "Your directories", text: `nothing ${what}${editions ? ` in ${editions} edition${editions === 1 ? "" : "s"}` : ""}${d.maybe.length ? `; ${d.maybe.length} possible match${d.maybe.length === 1 ? "" : "es"} to check` : ""}` },
        );
        };
      } else if (!names.length && !houses.length) lines.push({ status: "none", label: "Your directories", text: "no name or address to search by" });
    }

    // ---- the newspapers and the archives: the names as printed in a paper, the addresses as given
    const phrases = searchPhrases(flow, own, names, places, short, city).slice(0, 12);
    if (phrases.length && !skip.has("newspapers")) {
      const parts: string[] = [];
      const r = await search("Hoosier State Chronicles", "hoosier_chronicles", phrases, (q) => ({ q }));
      parts.push(r.failed ? `${r.title} ✗ ${r.why}` : `${r.title} ${r.items.length}`);
      // Chronicling America (the Library of Congress) in the background: the run carries on.
      parts.push(later("Chronicling America", "loc_newspapers", phrases, (q) => ({ q, state: stage.state })));
      const n = r.items.length;
      const naming = this.research(run.id).filter((h) => h.source === "hoosier_chronicles" && (h.subject ?? undefined) === who && (h.relevanceBy === "name" || h.relevanceBy === "both" || h.relevanceBy === "address")).length;
      lines.push({ status: n ? "done" : "pending", label: "Newspapers", text: `${n ? `${n} so far (${naming} name it or its address)` : "nothing yet"} · ${parts.join(" · ")}` });
    }
    if (phrases.length && !skip.has("archives")) {
      const r = await search("Internet Archive", "internet_archive", phrases.slice(0, 8), (q) => ({ q: `${q}${city ? ` ${city}` : ""}` }));
      line("Internet Archive", r, `${r.items.length}: ${few(r.items.slice(0, 3).map((it) => quoteTitle(it)), 3)}`);
      // HathiTrust's full text (directories, county histories), and DPLA (Indiana Memory) when there's a key for it.
      const h = await search("HathiTrust", "hathitrust", phrases.slice(0, 4), (q) => ({ q: `${q}${city ? ` ${city}` : ""}` }));
      line("HathiTrust", h, `${h.items.length}: ${few(h.items.slice(0, 3).map((it) => quoteTitle(it)), 3)}`, "nothing found");
      if (this.settings.key("dpla")) {
        const dp = await search("DPLA", "dpla", phrases.slice(0, 6), (q) => ({ q: `${q}${city ? ` ${city}` : ""}` }));
        line("DPLA (Indiana Memory)", dp, `${dp.items.length}: ${few(dp.items.slice(0, 3).map((it) => quoteTitle(it)), 3)}`, "nothing found");
      }
    }

    // ---- the place: maps, aerials, photographs (not when it couldn't be placed)
    if (place && !noPlace && !skip.has("maps")) {
      const parts: string[] = [];
      const rs = [];
      const mine: FormattedItem[] = [];
      for (const [source, label] of [
        ["sanborn", "Sanborn atlases"],
        ["allmaps", "Historic maps"],
        ["openhistoricalmap", "OpenHistoricalMap"],
      ] as const) {
        // The Library of Congress's atlases in the background; your own Sanborn books at once.
        if (source === "sanborn") parts.push(later(label, source, [undefined], () => ({ mine: "skip" })));
        const r = await search(label, source, [undefined], () => (source === "sanborn" ? { mine: "only" } : {}));
        rs.push(r);
        // Your own maps first, by name; then the others by source, historic maps by scale.
        const yours = r.items.filter((it) => it.data?.yours);
        mine.push(...yours);
        const rest = r.items.filter((it) => !it.data?.yours);
        if (!rest.length) continue;
        const town = rest.filter((it) => it.data?.scale === "town").length;
        const scaled = rest.some((it) => typeof it.data?.scale === "string");
        parts.push(`${label} ${rest.length.toLocaleString("en-US")}${scaled && town < rest.length ? ` (${town} of the town or smaller; ${(rest.length - town).toLocaleString("en-US")} larger, folded by scale in the Research tab)` : ""}`);
      }
      // USGS topographic maps, every edition, cropped: alongside the rest (the National Map's search can take a minute
      // when it times out), adding to the Research tab when they come; not in the Library of Congress's queue.
      void search("USGS topographic maps", "usgs_topo", [undefined], () => ({}), { gone: () => !this.store.getRun(run.id) })
        .then(() => {
          if (!this.store.getRun(run.id)) return;
          this.writeDigest(run.id);
          this.bus.emit({ type: "research", runId: run.id });
        })
        .catch(() => {});
      parts.push("USGS topographic maps coming in alongside");
      if (mine.length) parts.unshift(`**your maps ${mine.length}** (${few(mine.map((it) => it.title), 4)})`);
      const n = rs.reduce((k, r) => k + r.items.length, 0);
      if (!noPlace) lines.push(rs.every((r) => r.failed) ? { status: "failed", label: "Maps", text: rs[0]!.why } : { status: n ? "done" : "pending", label: "Maps", text: n ? parts.join(" · ") : `none of the place yet · ${parts.join(" · ")}` });
    }
    if (place && !noPlace && !skip.has("register")) {
      const r = await search("National Register", "nrhp", [undefined], () => ({ radius: 600 }));
      line("National Register", r, `${r.items.length}: ${few(r.items.slice(0, 3).map((it) => `${it.title.replace(/ \(National Register.*$/, "")}${it.distance !== undefined ? ` (${it.distance} m)` : ""}`), 3)}`, "no listing nearby");
    }
    if (place && !noPlace && !skip.has("aerials")) {
      const rs = [await search("Aerial photos (IndianaMap)", "indiana_aerials", [undefined], () => ({})), await search("Aerial photos (NAIP)", "naip", [undefined], () => ({}))];
      const years = unique(rs.flatMap((r) => r.items.map((it) => String(it.date ?? "").slice(0, 4))).filter(Boolean)).sort();
      const n = rs.reduce((k, r) => k + r.items.length, 0);
      lines.push(rs.every((r) => r.failed) ? { status: "failed", label: "Aerials", text: rs[0]!.why } : { status: n ? "done" : "none", label: "Aerials", text: n ? `${n}: ${few(years, 12)}` : "none of the place" });
    }
    if (place && !noPlace && !skip.has("photos")) {
      const r = await search("Photographs", "commons", [undefined], () => ({ radius: 150 }));
      const s = await saveFrom("commons", r.items, { images: 4, pick: "all" });
      line("Photographs", r, `${r.items.length}${s.note ? ` (${s.note.replace(/^Added/, "added")})` : ""}`, "none nearby");
    }

    if (noPlace) {
      const why = "it couldn't be put on the map (no shape, and its address didn't geocode), so the parcels, maps, aerials and photographs weren't searched";
      lines.push({ status: "failed", label: "The place", text: `${why}. Give it an address or a footprint and run Research again.` });
      problems.push(`the place: ${why}`);
    }
    // What it searched, kept with the subject (the Variables panel, the readback); no log lines.
    this.putVars(run, subject, {
      flow: [flow],
      names,
      short_names: short,
      places,
      addresses: addressForms(places),
      house_addresses: houses,
      search_terms: phrases,
    });
    const m = this.mustRun(run.id).meta ?? {};
    const key = this.varScopeKey(run, subject);
    this.setRun(run.id, {
      meta: {
        ...m,
        consulted: unique([...(m.consulted ?? []), ...consulted]),
        researched: { ...m.researched, [key]: { flow, problems, consulted: [...consulted] } },
      },
    });
    (dirLine as (() => void) | null)?.();
    this.writeDigest(run.id);
    const total = this.research(run.id).filter((h) => (h.subject ?? undefined) === who).length;
    return { card: checklist(subjectLabelOf(subject), flow, lines, total), flow, total, looked, failed: failedLookups, changed };
  }

  /** Set a subject's variables quietly (a research stage's: what it searched). */
  private putVars(run: Run, subject: Subject | undefined, values: Record<string, string[]>) {
    const key = this.varScopeKey(run, subject);
    const m = this.mustRun(run.id).meta ?? {};
    this.setRun(run.id, { meta: { ...m, vars: { ...m.vars, [key]: { ...m.vars?.[key], ...Object.fromEntries(Object.entries(values).map(([k, v]) => [k, unique(v.filter(Boolean))])) } } } });
    this.bus.emit({ type: "vars", runId: run.id });
  }

  /** A vars stage: set run variables from templates. */
  private async runVarsStage(run: Run, p: Pipeline, stageId: string, stage: VarsStage, visit: Visit, l: LiveRun): Promise<string> {
    const title = stage.title ?? stageId;
    if (l.signal?.forcedBy) return l.signal.outcome;
    const scope = this.scopeOf(run, p, stageId, stage.each);
    const subjects = scope.map((x) => x.subject);
    const before = stage.if_new ? listOf(this.stageVars(run, p, subjects[0])[stage.if_new]) : [];
    const notes: string[] = [];
    for (const { subject, index } of scope) {
      let page: BundlePage | undefined;
      try {
        page = this.articlePage(run, subject, index).page;
      } catch {}
      const vars = this.stageVars(run, p, subject, page);
      const r = this.applyRunVars(run, p, subject, stage.set, (k) => vars[k]);
      const who = subjects.length > 1 && subject ? `**${subject.name}**: ` : "";
      notes.push(`${who}${r.length ? r.join("; ") : "no change"}`);
    }
    const after = this.stageVars(run, p, subjects[0]);
    const empty = stage.if_empty ? !listOf(after[stage.if_empty]).length : false;
    // `new`: the variable gained values this time round (an address range a listing turned up).
    const gained = stage.if_new ? listOf(after[stage.if_new]).filter((v) => !before.some((b) => b.toLowerCase() === v.toLowerCase())) : [];
    const outcome = empty ? "empty" : gained.length ? "new" : "done";
    const body =
      notes.join("\n\n") +
      (empty ? `\n\n\`${stage.if_empty}\` is empty.` : "") +
      (stage.if_new ? (gained.length ? `\n\n\`${stage.if_new}\` has ${gained.length} new: ${gained.slice(0, 8).map((g) => `“${g}”`).join(", ")}${gained.length > 8 ? "…" : ""}, so round again.` : `\n\nNothing new in \`${stage.if_new}\`.`) : "");
    this.emitActivity(run.id, stageId, null, "output", null, body);
    this.log(run.id, { kind: "vars", stage: stageId, visit: visit.n, author: title, outcome, body });
    return outcome;
  }

  /** Apply a vars block in a subject's scope (the run's, in a run of one subject); returns what changed. */
  private applyRunVars(run: Run, p: Pipeline, subject: Subject | undefined, block: VarsBlock, vars: VarLookup): string[] {
    const key = this.varScopeKey(run, subject);
    const meta = this.mustRun(run.id).meta ?? {};
    const scope = meta.vars?.[key] ?? {};
    const r = applyVars(scope, block, vars);
    if (r.changes.length) {
      const m = this.mustRun(run.id).meta ?? {};
      this.setRun(run.id, { meta: { ...m, vars: { ...m.vars, [key]: r.scope } } });
      this.bus.emit({ type: "vars", runId: run.id });
    }
    return r.changes;
  }

  /** Where a subject's variables live: the run's scope, or its own in a run of several subjects. */
  private varScopeKey(run: Run, subject: Subject | undefined): string {
    return subject && subjectsOf(run).length > 1 ? subjectKey(subject) : "";
  }

  /** A run's variables, by scope (for the Variables panel). */
  runVariables(runId: string): Record<string, Record<string, string[]>> {
    return this.mustRun(runId).meta?.vars ?? {};
  }

  /** Set or remove variables by hand: `null` removes one. */
  setRunVariables(runId: string, scope: string, values: Record<string, string[] | null>, author = "human"): Record<string, Record<string, string[]>> {
    const run = this.mustRun(runId);
    const meta = run.meta ?? {};
    const cur = { ...meta.vars?.[scope] };
    const changes: string[] = [];
    for (const [k, v] of Object.entries(values)) {
      if (!VAR_NAME.test(k)) throw new Error(`"${k}" isn't a variable name (letters, digits and _)`);
      if (v === null) {
        if (k in cur) changes.push(`\`${k}\` removed`);
        delete cur[k];
        continue;
      }
      const list = unique(v.map(String)).slice(0, 1000);
      if (list.join("\n") !== (cur[k] ?? []).join("\n")) changes.push(`\`${k}\` (${list.length}): ${list.slice(0, 6).map((x) => JSON.stringify(x)).join(", ")}${list.length > 6 ? "…" : ""}`);
      cur[k] = list;
    }
    if (!changes.length) return meta.vars ?? {};
    const vars = { ...meta.vars, [scope]: cur };
    this.setRun(runId, { meta: { ...meta, vars } });
    this.log(runId, { kind: "vars", author, body: `${scope ? `**${scope}**: ` : ""}${changes.join("; ")}` });
    this.bus.emit({ type: "vars", runId });
    return vars;
  }

  /** A lookup's results written into a subject's page (and its photographs into images.md). */
  private async saveLookup(run: Run, p: Pipeline, stage: LookupStage, subject: Subject | undefined, i: number, items: FormattedItem[], used: FormattedItem[], vars: Record<string, VarValue>): Promise<{ changed: boolean; note: string }> {
    const save = stage.save!;
    const notes: string[] = [];
    let changed = false;
    const v = await this.vocabulary();
    const { page } = this.articlePage(run, subject, i);
    const kind = String(page.kind ?? subject?.kind ?? "") || undefined;
    for (const item of used) {
      const iv = itemVars(item);
      const auto = save.auto ? withVocabulary(autoHydration(stage.source, item, kind), v) : emptyHydration();
      const h = mergeHydrations(resolveFill(save, (k) => iv[k] ?? vars[k]), auto);
      // "765-95 Broadway" (a parcel's range) is the "791 Broadway" the page already has.
      const have = addressesOf(page).map((a) => String(a.raw ?? "")).filter(Boolean);
      h.addresses = h.addresses.filter((r) => !have.some((a) => sameAddress(String(r.raw), a) || sameAddress(a, String(r.raw))));
      if (save.cite) {
        h.source = itemSource(item);
        if (item.cite?.detail) h.sourceDetail = item.cite.detail;
      }
      const r = this.hydrate(run, subject, i, h, save.overwrite);
      if (r.changes.length) {
        changed = true;
        notes.push(`From [${item.title}](${item.url ?? ""}): ${r.changes.join("; ")}.`);
      }
    }
    // Photographs: the ones found (a photo search is about the subject already), or only those picked.
    const max = save.images ?? (save.auto ? 3 : 0);
    if (max && photoSource(stage.source) && run.workspace) {
      const file = join(run.workspace, IMAGES_FILE);
      const raw = existsSync(file) ? readFileSync(file, "utf8") : "";
      const comments = raw.match(/<!--[\s\S]*?-->/g)?.join("\n") ?? "";
      const r = addImages(stripTemplate(raw), save.pick === "best" ? items : used, max);
      if (r.added) {
        writeFileSync(file, `${comments ? `${comments}\n\n` : ""}${r.images}`);
        changed = true;
        notes.push(`Added ${r.added} photograph${r.added === 1 ? "" : "s"} to ${IMAGES_FILE}.`);
      }
    }
    if (!used.length) notes.push(`None of the ${items.length} result${items.length === 1 ? "" : "s"} is clearly about ${subject?.name ?? run.title}, so nothing was written${save.pick === "best" ? ` (pick: best wants one that names it, is at its address, or lies within ${save.within} m)` : ""}.`);
    else if (!changed) notes.push("The article already had everything it found.");
    return { changed, note: notes.join("\n") };
  }

  /**
   * A command's output written into the article: "save output as fact". Its
   * values are kept for later templates (${stage_id.output}, ${stage_id.json.x}).
   */
  private async saveCommandOutput(run: Run, p: Pipeline, stageId: string, stage: CommandStage, output: string, visit: Visit): Promise<string | null> {
    const save = stage.save!;
    const title = stage.title ?? stageId;
    const text = output.trim();
    const ov: Record<string, string> = { output: text.length > 4000 ? text.slice(0, 4000) : text };
    if (save.parse === "lines") text.split(/\r?\n/).forEach((line, n) => (ov[`line.${n + 1}`] = line.trim()));
    if (save.parse === "json") {
      try {
        Object.assign(ov, flatVars({ json: JSON.parse(text) as unknown }));
      } catch {
        return `${title}'s output isn't JSON (save.parse: json), so nothing was saved.`;
      }
    }
    if (save.match) {
      let re: RegExp;
      try {
        re = new RegExp(save.match, "m");
      } catch (err) {
        return `save.match isn't a valid regular expression: ${(err as Error).message}`;
      }
      const m = re.exec(text);
      if (m) m.forEach((g, n) => g !== undefined && (ov[`match.${n}`] = g));
    }
    this.saveValues(run.id, undefined, stageId, ov);
    const subject = subjectsOf(run)[0];
    const vars = this.stageVars(run, p, subject);
    const h = resolveFill(save, (k) => ov[k] ?? vars[k]);
    if (save.source) h.source = { key: save.source.title, title: save.source.title, kind: save.source.kind ?? "website", ...(save.source.url ? { url: save.source.url } : {}), ...(save.source.notes ? { notes: save.source.notes } : {}) };
    const r = this.hydrate(run, subject, 0, h, save.overwrite);
    this.log(run.id, { kind: "fill", stage: stageId, visit: visit.n, author: title, outcome: r.changes.length ? "done" : "unchanged", body: r.changes.length ? `Saved into the article: ${r.changes.join("; ")}.` : save.match && ov["match.0"] === undefined ? `The output didn't match \`${save.match}\`, so nothing was saved.` : "Nothing new to save: the article already had it." });
    if (r.changes.length && p.article.revisions) this.snapshotRevision(run, `${title}: saved its output`, stageId, visit.n, true);
    return null;
  }

  /** A fill stage: fields, rows and tags from templates, and with `place`, the streets and district from the map. */
  private async runFillStage(run: Run, p: Pipeline, stageId: string, stage: FillStage, visit: Visit, l: LiveRun): Promise<string> {
    const title = stage.title ?? stageId;
    if (l.signal?.forcedBy) return l.signal.outcome;
    const scope = this.scopeOf(run, p, stageId, stage.each);
    const subjects = scope.map((x) => x.subject);
    const notes: string[] = [];
    let changed = false;
    for (const { subject, index: i } of scope) {
      const { page } = this.articlePage(run, subject, i);
      const h = resolveFill(stage, (k) => this.stageVars(run, p, subject, page)[k]);
      if (stage.place) h.links.push(...(await this.placeLinks(run, page, subject)));
      const r = this.hydrate(run, subject, i, h, stage.overwrite);
      if (r.changes.length) changed = true;
      const who = subjects.length > 1 ? `**${subject?.name ?? pageName(page)}**: ` : "";
      notes.push(`${who}${r.changes.length ? `${r.changes.join("; ")}.` : "nothing new."}`);
    }
    const outcome = changed ? "done" : "unchanged";
    this.emitActivity(run.id, stageId, null, "output", null, notes.join("\n"));
    this.log(run.id, { kind: "fill", stage: stageId, visit: visit.n, author: title, outcome, body: notes.join("\n\n") });
    if (changed && p.article.revisions) this.snapshotRevision(run, `${title}: filled in details`, stageId, visit.n, true);
    return outcome;
  }

  /** Where the subject is, as links: the streets it fronts (located_on) and the districts it lies in (located_in), from the site's map. */
  private async placeLinks(run: Run, page: BundlePage, subject?: Subject): Promise<Row[]> {
    const place = await this.placeFor(run, false, undefined, subject).catch(() => null);
    const today = place?.snapshots[0];
    if (!today) return [];
    const kind = String(page.kind ?? "");
    const rows: Row[] = [];
    if (!["person", "organization", "event", "media", "street", "district"].includes(kind))
      for (const s of today.streets.filter((x) => x.distance <= 40).slice(0, 2)) rows.push({ predicate: "located_on", target: s.slug ?? s.name, target_kind: "street" });
    for (const d of today.here.filter((x) => x.kind === "district")) rows.push({ predicate: "located_in", target: d.slug ?? d.name, target_kind: "district" });
    return rows;
  }

  /** A compose stage: a skeleton article from each page's details. */
  private async runComposeStage(run: Run, p: Pipeline, stageId: string, stage: ComposeStage, visit: Visit, l: LiveRun): Promise<string> {
    const title = stage.title ?? stageId;
    if (l.signal?.forcedBy) return l.signal.outcome;
    const scope = this.scopeOf(run, p, stageId, stage.each);
    const v = await this.vocabulary();
    const region = this.settings.get().region;
    const notes: string[] = [];
    let written = 0;
    for (const { subject, index: i } of scope) {
      const { bundle, index, page } = this.articlePage(run, subject, i);
      const name = pageName(page);
      const key = name.toLowerCase();
      const meta = this.mustRun(run.id).meta ?? {};
      const art = articleOf(page);
      const body = art.body.trim();
      const mine = !!body && meta.composed?.[key] === hashText(body);
      if (body && (stage.overwrite === "empty" || (stage.overwrite === "composed" && !mine))) {
        notes.push(`**${name}** already has an article${stage.overwrite === "composed" ? " that someone else wrote or changed" : ""}, so it was left as it is.`);
        continue;
      }
      const vars = this.stageVars(run, p, subject, page);
      const c = composeArticle(page, { vocabulary: v, region, provenance: meta.provenance?.[key], template: stage.template, vars: (k) => vars[k] });
      const b = structuredClone(bundle);
      const pg = b.pages[index] as BundlePage & Record<string, unknown>;
      const status = art.status ?? stage.status;
      const summary = stage.summary && !String(pg.summary ?? "").trim() ? c.summary : undefined;
      if (c.body === body && art.status === status && !summary) {
        notes.push(`**${name}**: unchanged.`);
        continue;
      }
      pg.article = { ...(pg.article && typeof pg.article === "object" ? pg.article : {}), body: c.body, ...(status ? { status } : {}) };
      delete pg.body;
      delete pg.text;
      if (summary) pg.summary = summary;
      writeFileSync(join(run.workspace, BUNDLE_FILE), `${JSON.stringify(b, null, 2)}\n`);
      const m = this.mustRun(run.id).meta ?? {};
      this.setRun(run.id, { meta: { ...m, composed: { ...m.composed, [key]: hashText(c.body) } } });
      written++;
      notes.push(`**${name}** (${c.body.split(/\s+/).filter(Boolean).length} words)\n\n${c.body}`);
    }
    const outcome = written ? "written" : "unchanged";
    this.emitActivity(run.id, stageId, null, "output", null, notes.join("\n\n---\n\n"));
    this.log(run.id, { kind: "compose", stage: stageId, visit: visit.n, author: title, outcome, body: truncateMiddle(notes.join("\n\n---\n\n"), 24_000) });
    if (written && p.article.revisions) this.snapshotRevision(run, `${title}: wrote a skeleton article`, stageId, visit.n, true);
    return outcome;
  }

  /**
   * Template variables at a subject: what earlier stages saved
   * (${stage_id.field}, the subject's own over the run's), the page's fields
   * (${page.name}…), pipeline vars, the run, the region and the subject.
   */
  private stageVars(run: Run, p: Pipeline, subject: Subject | undefined, page?: BundlePage): Record<string, VarValue> {
    const region = this.settings.get().region;
    const meta = this.mustRun(run.id).meta ?? {};
    const values = meta.values ?? {};
    const out: Record<string, VarValue> = {};
    for (const scope of ["", subjectKey(subject)]) for (const [st, fields] of Object.entries(values[scope] ?? {})) for (const [k, v] of Object.entries(fields)) out[`${st}.${k}`] = v;
    if (page)
      Object.assign(out, flatVars({ page: { name: pageName(page), kind: page.kind, from: page.from, until: page.until, summary: page.summary } }), {
        // Every name and address the page has, as lists: ${page.names:variants}.
        "page.names": unique([pageName(page), ...namesOf(page).map((n) => String(n.name ?? ""))].filter((x) => x && x !== "(unnamed page)")),
        "page.addresses": unique(addressesOf(page).map((a) => String(a.raw ?? "")).filter(Boolean)),
      });
    // Run variables: the run's, then the subject's own (in a run of several).
    const runVars: Record<string, string[]> = { ...meta.vars?.[""], ...(subject ? meta.vars?.[this.varScopeKey(run, subject)] : {}) };
    return {
      ...out,
      ...p.vars,
      ...runVars,
      "run.title": run.title,
      region,
      // "Gary, Indiana" → Gary, Indiana.
      "region.city": region?.split(",")[0]?.trim(),
      "region.state": region?.split(",")[1]?.trim(),
      "subject.name": subject?.name ?? run.title,
      "subject.kind": subject?.kind,
      // What its name looks like: person, business or address (for a branch when the kind isn't known).
      "subject.shape": guessShape(subject?.name ?? run.title),
      "subject.address": subject?.address,
      // "791 Broadway, Gary, IN" → Gary.
      "subject.city": subject?.address?.split(",")[1]?.trim() || undefined,
      "subject.notes": subject?.notes,
      year: String(new Date().getFullYear()),
      today: new Date().toISOString().slice(0, 10),
    };
  }

  /** Keep a stage's values for later templates (per subject; a run-wide stage's for every subject). */
  private saveValues(runId: string, subject: Subject | undefined, stageId: string, vals: Record<string, string | string[]>) {
    const meta = this.mustRun(runId).meta ?? {};
    const kept: Record<string, string | string[]> = {};
    const trim = (v: string) => (v.length > 4000 ? v.slice(0, 4000) : v);
    for (const [k, v] of Object.entries(vals).slice(0, 400)) kept[k] = Array.isArray(v) ? v.slice(0, 200).map(trim) : trim(v);
    const key = subjectKey(subject);
    this.setRun(runId, { meta: { ...meta, values: { ...meta.values, [key]: { ...meta.values?.[key], [stageId]: kept } } } });
  }

  /** The bundle (the article folder's, else the seed, else a starter page) and the page a subject's details go into. */
  private articlePage(run: Run, subject: Subject | undefined, i: number): { bundle: Bundle; index: number; page: BundlePage } {
    const files = readArticle(run.workspace);
    let bundle: Bundle;
    if (files.exists) {
      const parsed = parseBundleText(files.bundle);
      if (!parsed.bundle) throw new Error(`${BUNDLE_FILE} isn't a valid bundle (${parsed.error}), so nothing can be written into it`);
      bundle = parsed.bundle;
    } else bundle = asBundle(structuredClone(run.meta?.seed ?? { pages: [] }));
    if (!bundle.pages.length) bundle = { ...starterBundle(subjectsOf(run)), ...bundle, pages: starterBundle(subjectsOf(run)).pages };
    const index = pageForSubject(bundle, subject?.name, i);
    return { bundle, index, page: bundle.pages[index]! };
  }

  /** Merge details into a subject's page and write the bundle; remembers where the page's dates came from. */
  private hydrate(run: Run, subject: Subject | undefined, i: number, h: Hydration, overwrite: boolean, addSource = false): { changes: string[]; sourceKey?: string } {
    if (!run.workspace) throw new Error("the run has no article folder");
    const { bundle, index } = this.articlePage(run, subject, i);
    const protect = this.mustRun(run.id).meta?.handEdited?.[pageName(bundle.pages[index]!).toLowerCase()];
    const r = applyHydration(bundle, index, h, { overwrite, protect, addSource });
    if (!r.changes.length) return { changes: [], sourceKey: r.sourceKey };
    writeFileSync(join(run.workspace, BUNDLE_FILE), `${JSON.stringify(r.bundle, null, 2)}\n`);
    if (r.sourceKey && (r.changes.some((c) => c.startsWith("from:")) || r.changes.some((c) => c.startsWith("until:")))) {
      const key = pageName(r.bundle.pages[index]!).toLowerCase();
      const meta = this.mustRun(run.id).meta ?? {};
      const prov = { ...meta.provenance?.[key] };
      if (r.changes.some((c) => c.startsWith("from:"))) prov.from = r.sourceKey;
      if (r.changes.some((c) => c.startsWith("until:"))) prov.until = r.sourceKey;
      this.setRun(run.id, { meta: { ...meta, provenance: { ...meta.provenance, [key]: prov } } });
    }
    return { changes: r.changes, sourceKey: r.sourceKey };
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
    const cache = join(this.opts.dataDir, "vocabulary.json");
    // Stale while it refreshes: what's known (in memory, or saved) is answered at once.
    if (!refresh) {
      if (!this.vocab || this.vocab.origin !== url) {
        try {
          const saved = JSON.parse(readFileSync(cache, "utf8")) as { url: string; raw: unknown };
          if (saved.url === url) this.vocab = { ...fromDecaynet(saved.raw, url), fetched: 0 };
        } catch {}
      }
      if (this.vocab?.origin === url) {
        if (Date.now() - (this.vocab.fetched ?? 0) >= VOCAB_TTL && !this.vocabRefreshing) {
          this.vocabRefreshing = true;
          void this.vocabulary(true).finally(() => (this.vocabRefreshing = false));
        }
        return this.vocab;
      }
    }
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
      const r = await this.backend.attachTools(run.workspace, `${base}/mcp/${run.id}`);
      if (r?.warning && !this.toolsShared.has(run.id)) {
        this.toolsShared.add(run.id);
        this.log(run.id, { kind: "system", outcome: "error", body: r.warning });
      }
    } catch (err) {
      this.log(run.id, { kind: "system", body: `Could not register DecayHarness tools with ${this.backend.name}: ${(err as Error).message}` });
    }
  }

  /** Add a map (a Workbench book zip, or a zip of GeoTIFFs with world files) to Your maps, in the background. */
  importMap(bytes: Uint8Array, name: string, meta: MapMeta): string {
    const id = Math.random().toString(36).slice(2, 10);
    const job: Engine["mapImports"] extends Map<string, infer J> ? J : never = { id, name, title: meta.title, state: "working", message: "Reading the zip…" };
    this.mapImports.set(id, job);
    void this.maps
      .importZip(bytes, name, meta, (m) => (job.message = m))
      .then((entry) => Object.assign(job, { state: "done", mapId: entry.id, skipped: entry.skipped, message: `Added ${entry.sheets.length} sheet${entry.sheets.length === 1 ? "" : "s"}${entry.skipped.length ? `; ${entry.skipped.length} couldn't be used` : ""}.` }))
      .catch((err) => Object.assign(job, { state: "failed", message: (err as Error).message }));
    return id;
  }

  /**
   * Add a map from a link: downloaded onto this machine (resuming after a drop), then added as an
   * upload is. With `replace`, the download becomes that map's sheets (Download again).
   */
  importMapFromLink(link: string, meta: MapMeta | null, replace?: string): string {
    const old = replace ? this.maps.get(replace) : undefined;
    if (replace && !old) throw new Error(`no map ${replace}`);
    const url = directLink(link);
    const title = old?.title ?? meta?.title?.trim();
    if (!title) throw new Error("give the map a title");
    const id = Math.random().toString(36).slice(2, 10);
    const name = linkName(link) || linkName(url) || `${title}.zip`;
    const job: Engine["mapImports"] extends Map<string, infer J> ? J : never = { id, name, title, state: "working", message: "Downloading…" };
    this.mapImports.set(id, job);
    const dir = join(this.opts.dataDir, "maps", "downloads");
    // One download file per link, so trying again carries on from where it stopped.
    const zip = join(dir, `link-${createHash("sha1").update(url).digest("hex").slice(0, 16)}.zip`);
    void (async () => {
      try {
        mkdirSync(dir, { recursive: true });
        await download(((u: string | URL | Request, i?: RequestInit) => this.http(u, i)) as typeof fetch, url, zip, {
          zip: true,
          progress: (_p, got, total) => (job.message = `Downloading… ${mb(got)}${total ? ` of ${mb(total)}` : ""}`),
        });
        job.message = "Reading the zip…";
        const entry = await this.maps.importZip(new Uint8Array(readFileSync(zip)), name, old ?? meta!, (m) => (job.message = m), { replace, url: link.trim() });
        rmSync(zip, { force: true });
        const n = `${entry.sheets.length} sheet${entry.sheets.length === 1 ? "" : "s"}`;
        Object.assign(job, { state: "done", mapId: entry.id, skipped: entry.skipped, message: `${replace ? "Replaced with" : "Added"} ${n}${entry.skipped.length ? `; ${entry.skipped.length} couldn't be used` : ""}.` });
      } catch (err) {
        Object.assign(job, { state: "failed", message: (err as Error).message });
      }
    })();
    return id;
  }

  /**
   * Check the run's DecayHarness tools are still attached and connected, and
   * put them back if not, saying so. True when they had dropped.
   */
  private ensureTools(run: Run, stage?: string): Promise<boolean> {
    const base = this.opts.mcpBaseUrl?.();
    if (!base || !this.backend.ensureTools || !run.workspace) return Promise.resolve(false);
    const going = this.toolChecks.get(run.id);
    if (going) return going;
    const check = (async () => {
      try {
        const r = await this.backend.ensureTools!(run.workspace, `${base}/mcp/${run.id}`);
        if (!r.repaired) return false;
        this.log(run.id, { kind: "system", stage, body: `The DecayHarness tools had dropped (${r.was ?? "missing"}); reconnected them.` });
        return true;
      } catch (err) {
        this.log(run.id, { kind: "system", stage, outcome: "error", body: `Couldn't check the DecayHarness tools with ${this.backend.name}: ${(err as Error).message}` });
        return false;
      } finally {
        this.toolChecks.delete(run.id);
      }
    })();
    this.toolChecks.set(run.id, check);
    return check;
  }

  /** The backend says a run's tools may have dropped: check now, for a run that's going. */
  private onToolsDropped(where: { directory?: string; runId?: string }, _why: string) {
    for (const [id, l] of this.live) {
      const run = this.store.getRun(id);
      if (!run || (where.runId ? id !== where.runId : run.workspace !== where.directory)) continue;
      void this.ensureTools(run, l.activeStage ?? undefined);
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
    this.updateSession(s.sessionId, { state: s.state, costUsd: s.costUsd, tokens: s.tokens, usage: s.usage, title: s.title });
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
    if (!input.items.length) throw new Error("a batch needs at least one article");
    const packIds = input.sources?.length ? (await this.preload(input.sources)).map((x) => x.id) : [];
    const pack = packIds.length ? { sourceIds: packIds } : {};
    const batch = this.store.insertBatch({ id: newId(), name, pipelineId: input.pipelineId, style, notes: input.notes?.trim() ?? "", created: now, updated: now });
    this.bus.emit({ type: "batch", batch });
    const runs: Run[] = [];
    const errors: string[] = [];
    const notes = batch.notes ? `\n\n## Notes for this batch\n\n${batch.notes}` : "";
    if (style !== "parallel") {
      const groups: { name: string; items: number[] }[] =
        style === "together"
          ? [{ name, items: input.items.map((_, i) => i) }]
          : input.groups?.length
            ? checkGroups(input.groups, input.items.length)
            : groupItems(input.items, { maxSize: input.groupSize });
      for (const g of groups) {
        const its = g.items.map((i) => input.items[i]!);
        const seeds = its.filter((it) => it.seed).map((it) => it.seed);
        const list = its.map((it, k) => `### ${k + 1}. ${it.title}\n\n${it.issue?.trim() || "_(No brief.)_"}`).join("\n\n");
        const title = style === "together" ? name : g.name || its[0]!.title;
        try {
          runs.push(
            await this.createRun({
              pipelineId: input.pipelineId,
              title,
              issue: `Write ${its.length === 1 ? "this Decaynet article" : `these ${its.length} Decaynet articles, one page each, in this one bundle. They belong together: link them to each other where they're related, and keep shared names and dates consistent`}.\n\n${list}${notes}`,
              model: input.model,
              variant: input.variant,
              deferred: true,
              batchId: batch.id,
              subjects: its.map((it) => it.subject ?? { name: it.title }),
              seed: seeds.length ? mergeBundles(seeds).bundle : undefined,
              meta: packIds.length ? pack : null,
            }),
          );
        } catch (err) {
          errors.push(`${title}: ${(err as Error).message}`);
        }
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
  async rerunFailed(batchId: string, start = true, opts: { model?: string | null; variant?: string | null; allStages?: boolean } = {}): Promise<Run[]> {
    if (!this.store.getBatch(batchId)) throw new Error("batch not found");
    const out: Run[] = [];
    for (const r of this.store.runsInBatch(batchId)) if (STOPPED.includes(r.status)) out.push(await this.rerun(r.id, { ...opts, start: false }));
    if (start) await this.startBatch(batchId);
    return out.map((r) => this.mustRun(r.id));
  }

  /** Retry every failed or cancelled run of a batch in place (see retry). */
  async retryBatch(batchId: string, opts: { model?: string | null; variant?: string | null; allStages?: boolean; fromStart?: boolean } = {}): Promise<{ retried: Run[]; errors: string[] }> {
    if (!this.store.getBatch(batchId)) throw new Error("batch not found");
    const retried: Run[] = [];
    const errors: string[] = [];
    for (const r of this.store.runsInBatch(batchId)) {
      if (!STOPPED.includes(r.status)) continue;
      try {
        retried.push(await this.retry(r.id, opts));
      } catch (err) {
        errors.push(`${r.title}: ${(err as Error).message}`);
      }
    }
    return { retried, errors };
  }

  /** The same action on many runs; what couldn't be done is reported per run, the rest goes ahead. */
  async bulk(
    ids: string[],
    action: BulkAction,
    opts: { model?: string | null; variant?: string | null; allStages?: boolean; fromStart?: boolean; files?: boolean; stop?: boolean; name?: string } = {},
  ): Promise<{ done: Run[]; deleted: string[]; errors: { id: string; title: string; error: string }[]; batch?: Batch }> {
    const unique = [...new Set(ids)];
    if (!unique.length) throw new Error("no runs given");
    if (action === "delete") {
      const res = await this.deleteRuns(unique, { files: opts.files, stop: opts.stop });
      return { done: [], deleted: res.deleted, errors: res.skipped.map((s) => ({ id: s.id, title: s.title, error: s.why })) };
    }
    if (action === "collect") {
      const { batch, moved } = this.collect(unique, opts.name);
      return { done: moved, deleted: [], errors: [], batch };
    }
    const done: Run[] = [];
    const errors: { id: string; title: string; error: string }[] = [];
    for (const id of unique) {
      const run = this.store.getRun(id);
      try {
        if (!run) throw new Error("not found");
        done.push(
          action === "retry" ? await this.retry(id, opts)
          : action === "rerun" ? await this.rerun(id, opts)
          : action === "model" ? await this.switchModel(id, opts)
          : await this.cancel(id),
        );
      } catch (err) {
        errors.push({ id, title: run?.title ?? id, error: (err as Error).message });
      }
    }
    return { done, deleted: [], errors };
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
  /**
   * What changed in the bundle since this stage last saw it, instead of the
   * whole bundle: on its later turns, and for a fresh reviewer coming back to
   * it. Undefined (send it whole) when it's new to the stage or most of it changed.
   */
  private changesFor(run: Run, p: Pipeline, stageId: string, stage: AgentStage, firstTurn: boolean, bundle: string): PromptInput["changes"] {
    const seen = this.store.seenBundle(run.id, stageId);
    if (seen === undefined) return undefined;
    const fresh = firstTurn && stage.role === "reviewer" && stageContext(p, stage) === "fresh";
    if (firstTurn && !fresh) return undefined;
    let lines: string[];
    try {
      lines = diffJson(JSON.parse(seen), JSON.parse(bundle));
    } catch {
      return undefined;
    }
    const text = lines.join("\n");
    // Mostly rewritten: the whole bundle is clearer than a long list of changes.
    if (text.length > Math.max(4_000, bundle.length * 0.6)) return undefined;
    if (!fresh) return { text, since: "turn" };
    const last = [...this.store.log(run.id)].reverse().find((e) => e.kind === "verdict" && e.stage === stageId);
    return { text, since: "review", findings: (last?.data?.findings as Finding[] | undefined) ?? [] };
  }

  /** RESEARCH.md, for an agent's first turn: what the no-AI research found. */
  private researchBrief(run: Run): string | undefined {
    if (!run.workspace) return undefined;
    try {
      const t = readFileSync(join(run.workspace, "RESEARCH.md"), "utf8").trim();
      if (!t) return undefined;
      return t.length > 8_000 ? `${t.slice(0, 8_000)}\n\n[… the rest of RESEARCH.md (${t.length.toLocaleString("en-US")} characters): read it with ${TOOL_NAMES.read}.]` : t;
    } catch {
      return undefined;
    }
  }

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

  searchSourcesTool(query: string, kind?: string, limit?: number): string {
    const hits = this.library.search(query, { limit: limit ?? 15, kind });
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
      // What the person changed by hand: stages that fill the page in leave it alone from now on.
      const before = parseBundleText(readArticle(run.workspace).bundle).bundle;
      if (before) this.markHandEdited(runId, handEditedFields(before, parsed.bundle));
      writeFileSync(join(run.workspace, BUNDLE_FILE), files.bundle.endsWith("\n") ? files.bundle : files.bundle + "\n");
    }
    if (files.images !== undefined) writeFileSync(join(run.workspace, IMAGES_FILE), files.images.trim() ? files.images.trim() + "\n" : "");
    this.snapshotRevision(run, note?.trim() || "Edited by hand", "human", null);
    return this.mustRun(runId);
  }

  // Subjects ----------------------------------------------------------------

  /** Keep a run's subjects across runs (an article run's, a research run's; not a question's). */
  linkSubjects(run: Run, p: Pipeline = this.pipelineOf(run)) {
    const writes = Object.values(p.stages).some((s) => (s.type === "agent" ? s.role === "worker" : ["research", "lookup", "fill", "compose"].includes(s.type)));
    if (!writes && !run.meta?.subjects?.length) return;
    for (const s of subjectsOf(run)) {
      const rec = this.store.ensureSubject({ name: s.name, kind: s.kind, address: s.address });
      this.store.linkRunSubject(run.id, rec.id, subjectLabelOf(s));
    }
  }

  /** The subject a run's result was found for. */
  private subjectIdOf(run: Run, label: string | undefined): string | undefined {
    const links = this.store.runSubjects(run.id);
    if (!links.length) return undefined;
    if (!label) return links.length === 1 ? links[0]!.subjectId : links.find((l) => l.label === subjectLabelOf(subjectsOf(run)[0]!))?.subjectId;
    return links.find((l) => l.label.toLowerCase() === label.toLowerCase())?.subjectId;
  }

  /** Add to a run's research, and to its subject's (which outlives the run). */
  private addRunResearch(run: Run, found: Parameters<typeof addResearch>[1]) {
    const { touched } = addResearchHits(run.workspace, found);
    const sid = this.subjectIdOf(run, found.subject);
    if (sid && touched.length)
      this.store.addSubjectHits(
        sid,
        touched.map((h) => ({ key: subjectHitKey(h.source, h.item), hit: { ...h, subject: undefined, runs: [run.id] } })),
      );
  }

  /** Each result with what was marked about it for its subject; wrong matches count as dismissed. */
  private withMarks(run: Run, hits: ResearchHit[]): ResearchHit[] {
    const marks = new Map<string, Map<string, SubjectMark>>();
    const of = (label: string | undefined) => {
      const sid = this.subjectIdOf(run, label);
      if (!sid) return undefined;
      if (!marks.has(sid)) marks.set(sid, this.store.marks(sid));
      return marks.get(sid);
    };
    return hits.map((h) => {
      const m = of(h.subject)?.get(subjectHitKey(h.source, h.item));
      return m ? { ...h, mark: m, ...(m === "wrong" ? { dismissed: true } : {}) } : h;
    });
  }

  /** Mark a result for its subject: every run about the subject sees it. */
  markResearch(runId: string, hitId: string, mark: SubjectMark | null): ResearchHit {
    const run = this.mustRun(runId);
    const hit = (run.workspace ? readResearch(run.workspace) : []).find((h) => h.id === hitId);
    if (!hit) throw new Error(`no research result ${hitId}`);
    const sid = this.subjectIdOf(run, hit.subject);
    if (sid) {
      this.store.setMark(sid, subjectHitKey(hit.source, hit.item), mark);
      this.refreshSubjectRuns(sid);
    }
    // Without a subject (a question run), wrong is this run's dismissal.
    const h = updateResearch(run.workspace, hitId, (x) => (x.dismissed = mark === "wrong"));
    this.writeDigest(runId);
    this.bus.emit({ type: "research", runId });
    return this.withMarks(run, [h])[0]!;
  }

  /** Mark a subject's result from the subject's page. */
  markSubjectHit(subjectId: string, key: string, mark: SubjectMark | null) {
    if (!this.store.subject(subjectId)) throw new Error("subject not found");
    this.store.setMark(subjectId, key, mark);
    this.refreshSubjectRuns(subjectId);
  }

  /** Every run about a subject: its digest (RESEARCH.md) and Research tab again. */
  private refreshSubjectRuns(subjectId: string) {
    for (const id of this.store.subjectRuns(subjectId)) {
      if (!this.store.getRun(id)) continue;
      this.writeDigest(id);
      this.bus.emit({ type: "research", runId: id });
    }
  }

  /** A subject with everything known about it: its results (with marks), digest and runs. */
  subjectDetail(id: string) {
    const subject = this.store.subject(id);
    if (!subject) throw new Error("subject not found");
    const marks = this.store.marks(id);
    const hits: (ResearchHit & { key: string })[] = this.store.subjectHits(id).map(({ key, hit }) => {
      const m = marks.get(key);
      return { ...(hit as ResearchHit), key, ...(m ? { mark: m, ...(m === "wrong" ? { dismissed: true } : {}) } : {}) };
    });
    const runs = this.store
      .subjectRuns(id)
      .map((r) => this.store.getRun(r))
      .filter((r): r is Run => !!r)
      .sort((a, b) => b.created - a.created);
    return { subject, hits, digest: buildDigest(hits, [], {}), runs };
  }

  /** Copy the research of runs from before subjects were kept into their subjects (once per run). */
  migrateSubjects() {
    for (const run of this.store.listRuns(100_000)) {
      if (run.meta?.subjectsKept || !run.workspace) continue;
      try {
        if (!this.store.runSubjects(run.id).length) this.linkSubjects(run);
        const hits = readResearch(run.workspace);
        const by = new Map<string, { key: string; hit: unknown }[]>();
        for (const h of hits) {
          const sid = this.subjectIdOf(run, h.subject);
          if (!sid) continue;
          if (!by.has(sid)) by.set(sid, []);
          by.get(sid)!.push({ key: subjectHitKey(h.source, h.item), hit: { ...h, subject: undefined, runs: [run.id] } });
          // A result dismissed in the run was a wrong match for its subject.
          if (h.dismissed) this.store.setMark(sid, subjectHitKey(h.source, h.item), "wrong");
        }
        for (const [sid, list] of by) this.store.addSubjectHits(sid, list);
        this.store.updateRun(run.id, { meta: { ...(run.meta ?? {}), subjectsKept: true } });
      } catch (err) {
        console.warn(`couldn't keep the research of ${run.title} with its subjects: ${(err as Error).message}`);
      }
    }
  }

  /** What lookups found for a run (the Research tab); with `subject`, that subject's only. */
  research(runId: string, subject?: string): ResearchHit[] {
    const run = this.mustRun(runId);
    const all = this.withMarks(run, run.workspace ? readResearch(run.workspace) : []);
    if (subject === undefined) return all;
    const want = subject.toLowerCase();
    return all.filter((h) => (h.subject ?? "").toLowerCase() === want);
  }

  /**
   * What to read first of a run's research: the directories' timeline (and
   * the editions that don't list the subject), the strongest few results of
   * each source, what the place sources have.
   */
  researchDigest(runId: string, subjectName?: string): Digest {
    const run = this.mustRun(runId);
    const subjects = subjectsOf(run);
    const many = subjects.length > 1;
    // In a run of several, each subject's own: the one named, or the first.
    const subject = many ? (subjects.find((x) => subjectLabelOf(x).toLowerCase() === (subjectName ?? "").toLowerCase()) ?? subjects[0]!) : subjects[0];
    const all = this.withMarks(run, run.workspace ? readResearch(run.workspace) : []);
    const hits = many ? all.filter((h) => (h.subject ?? "").toLowerCase() === subjectLabelOf(subject!).toLowerCase()) : all;
    // Editions only when the corpus was searched: "not listed" means looked and not found.
    const editions = run.meta?.consulted?.includes("corpus")
      ? [
          ...new Map(
            this.corpus
              .list()
              .filter((f) => f.meta.kind === "directory" && f.meta.published && !/^ads\.csv$/i.test(f.name))
              .map((f) => [`${f.meta.published}|${f.meta.title}`, { title: f.meta.title, year: /\d{4}/.exec(f.meta.published!)?.[0] ?? f.meta.published! }]),
          ).values(),
        ]
      : [];
    const key = subject ? this.varScopeKey(run, subject) : "";
    const vars = { ...(run.meta?.vars?.[""] ?? {}), ...(run.meta?.vars?.[key] ?? {}) };
    const researched = run.meta?.researched?.[key];
    return buildDigest(hits, editions, {
      flow: researched?.flow ?? vars.flow?.[0],
      vars,
      consulted: researched?.consulted ?? run.meta?.consulted,
      problems: researched?.problems,
      ...(many && subject ? { subject: subjectLabelOf(subject) } : {}),
    });
  }

  /** Every subject's digest, in order (one for a run of one). */
  researchDigests(runId: string): Digest[] {
    const run = this.mustRun(runId);
    const subjects = subjectsOf(run);
    return subjects.length > 1 ? subjects.map((x) => this.researchDigest(runId, subjectLabelOf(x))) : [this.researchDigest(runId)];
  }

  /** RESEARCH.md: the digest, in the article folder. */
  private writeDigest(runId: string): void {
    const run = this.store.getRun(runId);
    if (!run?.workspace || !existsSync(run.workspace)) return;
    try {
      writeFileSync(join(run.workspace, DIGEST_FILE), runDigestMarkdown(run.title, this.researchDigests(runId)));
    } catch {}
  }

  /**
   * A person uses (or puts aside) a research result: cite it (its source goes
   * into the bundle), add it as a name, an address or a fact of the page it was
   * found for (cited), or dismiss and restore it. Each change to the article
   * is a revision.
   */
  researchAction(runId: string, hitId: string, action: "cite" | "name" | "address" | "fact" | "dismiss" | "restore", opts: { value?: string; key?: string; from?: string; until?: string } = {}): { hit: ResearchHit; changes: string[]; cite?: string } {
    const run = this.mustRun(runId);
    if (!run.workspace) throw new Error("the run has no article folder");
    const hit = readResearch(run.workspace).find((h) => h.id === hitId);
    if (!hit) throw new Error(`no research result ${hitId}`);
    // Dismissing is saying it's a wrong match for the subject: every run about it hides it.
    if (action === "dismiss" || action === "restore") return { hit: this.markResearch(runId, hitId, action === "dismiss" ? "wrong" : null), changes: [] };
    const subjects = subjectsOf(run);
    const si = Math.max(0, hit.subject ? subjects.findIndex((x) => subjectLabelOf(x).toLowerCase() === hit.subject!.toLowerCase()) : 0);
    const subject = subjects[si];
    const d = (hit.item.data ?? {}) as Record<string, unknown>;
    const h = emptyHydration();
    h.source = itemSource(hit.item);
    if (hit.item.cite?.detail) h.sourceDetail = hit.item.cite.detail;
    const when = { ...(opts.from ? { from: opts.from } : {}), ...(opts.until ? { until: opts.until } : {}) };
    if (action === "name") {
      const name = (opts.value ?? String(d.name ?? hit.item.title)).trim();
      if (!name) throw new Error("no name to add");
      h.names.push({ name, ...when });
    } else if (action === "address") {
      const raw = (opts.value ?? String(d.address ?? "")).trim();
      if (!raw) throw new Error("this result has no address; give one");
      h.addresses.push({ raw, ...when });
    } else if (action === "fact") {
      if (!opts.key || !opts.value) throw new Error("a fact needs a key and a value");
      h.facts.push({ key: opts.key, value: opts.value, ...when });
    }
    const r = this.hydrate(run, subject, si, h, false, true);
    const cite = r.sourceKey ? `[cite:${r.sourceKey}${hit.item.cite?.detail ? `|${hit.item.cite.detail}` : ""}]` : undefined;
    const done = updateResearch(run.workspace, hitId, (x) => {
      if (r.sourceKey) x.cited = r.sourceKey;
      if (action !== "cite" && r.changes.length) x.used = unique([...(x.used ?? []), ...r.changes.filter((c) => !c.startsWith("source "))]);
    });
    if (r.changes.length) this.snapshotRevision(this.mustRun(runId), `From the Research tab: ${r.changes.join("; ")}`, "human", null);
    // In the article now: used, for the subject (unless someone already marked it).
    const sid = this.subjectIdOf(run, hit.subject);
    if (sid && !this.store.marks(sid).has(subjectHitKey(hit.source, hit.item))) this.store.setMark(sid, subjectHitKey(hit.source, hit.item), "used");
    this.writeDigest(runId);
      this.bus.emit({ type: "research", runId });
    return { hit: done, changes: r.changes, ...(cite ? { cite } : {}) };
  }

  private markHandEdited(runId: string, edited: Record<string, string[]>) {
    if (!Object.keys(edited).length) return;
    const meta = this.mustRun(runId).meta ?? {};
    const hand = { ...meta.handEdited };
    for (const [page, fields] of Object.entries(edited)) hand[page] = unique([...(hand[page] ?? []), ...fields]);
    this.setRun(runId, { meta: { ...meta, handEdited: hand } });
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
    this.settings.update(patch);
    const settings = this.settings.public();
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

  /** Refuse to start a run whose models no backend has (instead of failing mid-run). */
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
        problems.push(`${id}: model "${model}" isn't available (add its provider in Settings › Models${this.backend.name === "native" ? ", or start OpenCode for its models" : ""})${near.length ? ` (did you mean ${near.join(", ")}?)` : ""}`);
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
    const spent = run.costUsd - (run.meta?.costBase ?? 0);
    if (!cap || spent < cap) return;
    l.costHalted = true;
    l.stopReason = "cancel";
    l.abort.abort();
    void l.loop.then(() => this.fail(runId, `cost limit ($${cap}) reached: spent $${spent.toFixed(2)}${run.meta?.costBase ? " since the last retry" : ""}`));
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

  private updateSession(sessionId: string, patch: Partial<{ state: any; seenLogId: number; costUsd: number; tokens: number; usage: TokenUsage; title: string }>) {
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

/** Groups given by hand: every article exactly once. */
function checkGroups(groups: { name?: string; items: number[] }[], n: number): { name: string; items: number[] }[] {
  const seen = new Set<number>();
  const out = groups
    .map((g) => ({ name: (g.name ?? "").trim(), items: g.items.map(Number) }))
    .filter((g) => g.items.length);
  for (const g of out)
    for (const i of g.items) {
      if (!Number.isInteger(i) || i < 0 || i >= n) throw new Error(`group "${g.name}" has article ${i}, but there are ${n}`);
      if (seen.has(i)) throw new Error(`article ${i} is in two groups`);
      seen.add(i);
    }
  if (seen.size !== n) throw new Error(`${n - seen.size} article${n - seen.size === 1 ? " is" : "s are"} in no group`);
  return out;
}

/** How many stage executions a run may take: no limit unless the pipeline sets max_steps. */
export function stepLimit(p: Pipeline, run: Run): number {
  if (p.limits.max_steps === undefined) return Infinity;
  return p.limits.max_steps + (p.limits.steps_per_subject ?? 0) * Math.max(0, subjectsOf(run).length - 1);
}

/** How many items a loop takes: every subject (for items: subjects), plus max_items of fixes. */
function itemLimit(loop: LoopStage, run: Run): number {
  return loop.items === "subjects" ? subjectsOf(run).length + loop.max_items : loop.max_items;
}

/** Where a subject's saved values are kept: its name, lower-cased ("" for the run). */
const subjectKey = (s: Subject | undefined) => (s ? subjectLabelOf(s).trim().toLowerCase() : "");
/** A variable's values as a list. */
const listOf = (v: VarValue): string[] => (v === undefined ? [] : Array.isArray(v) ? v : [v]).map(String).filter((x) => x.trim() !== "");
const clipText = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);

/** A short hash of an article body (to tell whether anyone changed what a compose stage wrote). */
const hashText = (s: string) => Bun.hash(s.trim()).toString(36);

/** A run's subjects: the ones it was given, or its title. */
function subjectsOf(run: Run): Subject[] {
  return withIds(run.meta?.subjects?.length ? run.meta.subjects : [{ name: run.title }]);
}

/**
 * Subjects that share a name told apart: by their address, then by number
 * ("Office Building · 900-910 Broadway", "Office Building (2)"). A run whose
 * names all differ is left as it is (its variables and research are keyed
 * by name).
 */
export function withIds(subjects: Subject[]): Subject[] {
  const norm = (x: string) => x.trim().toLowerCase();
  const count = (key: (s: Subject) => string) => {
    const m = new Map<string, number>();
    for (const s of subjects) m.set(key(s), (m.get(key(s)) ?? 0) + 1);
    return m;
  };
  const byName = count((s) => norm(s.name));
  if ([...byName.values()].every((n) => n === 1) && subjects.every((s) => !s.id)) return subjects;
  const where = (s: Subject) => (s.address ?? "").split(",")[0]!.trim();
  const labels = subjects.map((s) => (s.id ? s.id : byName.get(norm(s.name))! > 1 && where(s) ? `${s.name} · ${where(s)}` : s.name));
  const byLabel = new Map<string, number>();
  for (const l of labels) byLabel.set(norm(l), (byLabel.get(norm(l)) ?? 0) + 1);
  const seen = new Map<string, number>();
  return subjects.map((s, i) => {
    let label = labels[i]!;
    if (byLabel.get(norm(label))! > 1) {
      const n = (seen.get(norm(label)) ?? 0) + 1;
      seen.set(norm(label), n);
      if (n > 1) label = `${label} (${n})`;
    }
    return label === s.name ? s : { ...s, id: label };
  });
}

/** A subject's label where it must be unique: its id, else its name. */
const subjectLabelOf = (s: Subject) => s.id ?? s.name;

/** A subjects loop's item as the subject it stands for: "**Palace Theater** (building), 791 Broadway". */
function subjectLabel(run: Run, it: LoopItem): string {
  const all = subjectsOf(run);
  const s = typeof it.subject === "number" && all[it.subject] ? all[it.subject] : all.find((x) => subjectItem(x) === it.text);
  return s ? `**${s.name}**${s.kind ? ` (${s.kind})` : ""}${s.address ? `, ${s.address}` : ""}` : firstLine(it.text);
}

function subjectItem(s: Subject): string {
  return `Write the page for **${s.name}**${s.kind ? ` (${s.kind})` : ""}${s.address ? ` at ${s.address}` : ""}${s.notes ? `. Known so far: ${s.notes}` : ""}.`;
}

export type BulkAction = "retry" | "rerun" | "model" | "cancel" | "delete" | "collect";
export const BULK_ACTIONS: readonly BulkAction[] = ["retry", "rerun", "model", "cancel", "delete", "collect"];

/** Agent stages of a pipeline that name their own model. */
function ownModelStages(yaml: string): string[] {
  const stages = ((loadPipeline(yaml).doc.toJS() ?? {}) as { stages?: Record<string, { model?: unknown } | null> }).stages ?? {};
  return Object.entries(stages)
    .filter(([, st]) => st && typeof st === "object" && st.model)
    .map(([id]) => id);
}

/** Sortable, URL-safe id: time prefix + randomness. */
export function newId(): string {
  const t = Date.now().toString(36).padStart(9, "0");
  const r = crypto.getRandomValues(new Uint8Array(6));
  return t + Array.from(r, (b) => (b % 36).toString(36)).join("");
}

export { formatFindings };

/** A command's output as template values: ${output}; with json, ${json.…}; with lines, ${line.N}; with match, ${match.N}. JSON is tried whatever `parse` says, when the output is JSON. */
function commandOutputVars(output: string, parse: "text" | "json" | "lines", match?: string): Record<string, VarValue> {
  const text = output.trim();
  const ov: Record<string, VarValue> = { output: text.length > 4000 ? text.slice(0, 4000) : text };
  const lines = text.split(/\r?\n/).map((x) => x.trim()).filter(Boolean);
  ov.lines = lines.slice(0, 1000);
  lines.forEach((line, n) => (ov[`line.${n + 1}`] = line));
  try {
    const j = JSON.parse(text) as unknown;
    Object.assign(ov, flatVars({ json: j }));
    // A JSON list of strings, or an object's lists, as lists: ${json} / ${json.names}.
    if (Array.isArray(j)) ov.json = j.filter((x) => typeof x !== "object").map(String);
    else if (j && typeof j === "object") for (const [k, v] of Object.entries(j as Record<string, unknown>)) if (Array.isArray(v)) ov[`json.${k}`] = v.filter((x) => typeof x !== "object").map(String);
  } catch {
    if (parse === "json") ov.json = undefined;
  }
  if (match) {
    try {
      const all = [...text.matchAll(new RegExp(match, "gm"))];
      all[0]?.forEach((g, n) => g !== undefined && (ov[`match.${n}`] = g));
      ov.matches = all.map((m) => m[1] ?? m[0]);
    } catch {}
  }
  return ov;
}
