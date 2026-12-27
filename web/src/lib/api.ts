import type { SourceInfo } from "$core/lookups";
import type { CheckReport } from "$core/checks";
import type { Diagnostic } from "$core/graph";
import type {
  Activity,
  Ask,
  AskResponse,
  Batch,
  BatchDetail,
  BatchStyle,
  ModelCatalog,
  PipelineSummary,
  Run,
  RunDetail,
  RunListItem,
  Settings,
  Subject,
  SubjectMark,
  SubjectRecord,
} from "$core/types";
import type { Vocabulary } from "$core/vocabulary";
import type { Place } from "$core/place";

import { auth } from "./auth.svelte";

export type BatchSummary = Batch & { total: number; counts: Record<string, number>; costUsd: number };

export interface ArticleFiles {
  bundle: string;
  images: string;
  revision: number | null;
  source: "folder" | "revision" | "seed" | "none";
  report: Omit<CheckReport, "bundle"> | null;
}

export interface LibrarySource {
  id: string;
  title: string;
  kind: string | null;
  author: string | null;
  publisher: string | null;
  published: string | null;
  url: string | null;
  notes: string | null;
  textLength: number;
  origin: string;
  tags: string[];
  created: number;
  updated: number;
  uses: number;
}
/** A lookup's result kept for a run (the Research tab). */
/** A Library of Congress search running (or queued) in the background. */
export interface BackgroundJob {
  id: string;
  label: string;
  total: number;
  done: number;
  state: "queued" | "working";
}
export interface ResearchAgain {
  state: "working" | "done" | "failed";
  done: number;
  total: number;
  current: string;
  message: string;
}

export interface ResearchHit {
  id: string;
  stages: { id: string; title: string }[];
  source: string;
  sourceTitle: string;
  subject?: string;
  terms: string[];
  item: { title: string; date?: string; url?: string; image?: string; license?: string; author?: string; publisher?: string; text?: string; kind?: string; distance?: number; data?: Record<string, unknown>; cite?: { title: string; detail?: string } };
  score?: number;
  relevance?: number;
  relevanceWhy?: string;
  relevanceBy?: "name" | "address" | "both" | "partial";
  first: number;
  last: number;
  dismissed?: boolean;
  cited?: string;
  used?: string[];
  /** What was marked about it for its subject (in every run about the subject). */
  mark?: SubjectMark;
  /** On a subject's page: its key there, and the runs that found it. */
  key?: string;
  runs?: string[];
}
export interface SubjectSummary extends SubjectRecord {
  hits: number;
  runs: number;
  marked: number;
}
export interface SubjectDetail {
  subject: SubjectRecord;
  hits: ResearchHit[];
  digest: ResearchDigest;
  runs: RunListItem[];
}
export interface CorpusLink {
  path: string;
  collection: string;
}
export interface TimelineRow {
  year: string;
  edition: string;
  listing: string;
  name?: string;
  address?: string;
  page?: string;
  section?: string;
  image?: string;
  by: "name" | "address" | "both" | "partial";
  number?: string;
  also?: boolean;
  why?: string;
  /** The search terms that found it: highlighted in the listing. */
  marks?: string[];
  hit: string;
}
export interface ResearchDigest {
  subject?: string;
  flow?: "person" | "organization" | "building";
  searched: { names: string[]; short: string[]; addresses: { address: string; numbers: number[] }[]; sources: string[]; directories: number; span?: [string, string]; problems?: string[]; lines: string[] };
  timeline: TimelineRow[];
  more: Record<string, number>;
  notListed: { title: string; year: string }[];
  maybe: TimelineRow[];
  aerials: ResearchHit[];
  first: ResearchHit[];
  /** Every crop of your own maps at the place, first. */
  yours?: ResearchHit[];
  place: ResearchHit[];
  total: number;
  rest: number;
}
export type RunVars = Record<string, Record<string, string[]>>;
export interface CorpusMeta {
  title: string;
  kind?: string;
  publisher?: string;
  published?: string;
  url?: string;
  notes?: string;
  image?: string;
  columns?: Partial<Record<"name" | "surname" | "given" | "address" | "number" | "street" | "occupation" | "year" | "page" | "note" | "kind", string>>;
  names?: "person" | "business" | "auto";
  units?: "lines" | "paragraphs" | "listings";
  polkadot?: boolean;
  archive?: boolean;
}
export interface ArchiveJob {
  identifier: string;
  state: "fetching" | "downloading" | "reading" | "indexing" | "done" | "failed";
  progress: number;
  message: string;
  error?: string;
  file?: string;
}
export interface CorpusFile {
  id: string;
  collection: string;
  path: string;
  name: string;
  type: "table" | "text";
  size: number;
  units: number;
  meta: CorpusMeta;
  described: boolean;
  columns?: string[];
  indexed: number;
  linked?: boolean;
}
export interface CorpusHit {
  file: CorpusFile;
  unit: number;
  page?: string;
  year?: string;
  name?: string;
  address?: string;
  text: string;
  row?: Record<string, string>;
  image?: string;
  /** A scanned book's listing: cropped from its page (corpusListing). */
  scan?: number;
  score: number;
  why: string;
}

export interface LibraryHit {
  source: LibrarySource;
  snippet: string;
  usedBy: { runId: string; title: string; page: string | null }[];
}
export interface LibraryStats {
  sources: number;
  withText: number;
  textBytes: number;
  byOrigin: Record<string, number>;
  byKind: Record<string, number>;
}
export interface CacheStats {
  kind: "site" | "web";
  entries: number;
  bytes: number;
  hits: number;
  oldest: number | null;
  newest: number | null;
  ttlHours: number;
}
export interface CacheEntry {
  url: string;
  kind: string;
  status: number;
  contentType: string | null;
  bytes: number;
  fetched: number;
  hits: number;
}

export interface BatchDraft {
  title: string;
  brief: string;
  subject?: Subject;
  seeded: boolean;
}

export interface SourceStatus extends SourceInfo {
  enabled: boolean;
  keySet?: boolean;
}

export interface LookupResult {
  source: string;
  title: string;
  query: string;
  items: { title: string; date?: string; url?: string; image?: string; license?: string; author?: string; text?: string; distance?: number; libraryId?: string }[];
  notes: string[];
  error?: string;
  refused?: boolean;
  markdown: string;
  ms: number;
}

export interface BatchGroup {
  name: string;
  items: number[];
  reasons: string[];
}

export type BulkAction = "retry" | "rerun" | "model" | "cancel" | "delete" | "collect";
/** How to bring back a stopped run: from where (retry) and on which model (model undefined: keep it; null: the pipeline's). */
export interface RecoverOptions {
  model?: string | null;
  variant?: string | null;
  allStages?: boolean;
  fromStart?: boolean;
}
export interface BulkResult {
  done: RunListItem[];
  deleted: string[];
  errors: { id: string; title: string; error: string }[];
  batch?: Batch;
}

async function call<T>(path: string, init?: RequestInit & { json?: unknown }): Promise<T> {
  const res = await fetch(`/api${path}`, {
    ...init,
    headers: { "content-type": "application/json", ...(init?.headers ?? {}) },
    body: init?.json !== undefined ? JSON.stringify(init.json) : init?.body,
  });
  const text = await res.text();
  let body: any = null;
  try {
    body = text ? JSON.parse(text) : null;
  } catch {
    body = { error: text.slice(0, 200) };
  }
  if (res.status === 401) auth.needed = true;
  if (!res.ok) throw new Error(body?.error ?? `${res.status} ${res.statusText}`);
  return body as T;
}

export type MapKind = "sanborn" | "map" | "aerial";
export interface MapMeta {
  title: string;
  year?: string;
  kind: MapKind;
  description?: string;
  citation?: string;
  license?: string;
}
export interface MapEntry extends MapMeta {
  id: string;
  source: "workbench" | "geotiff" | "county";
  file?: string;
  url?: string;
  added: string;
  updated?: string;
  sheets: { id: string; name: string; depicts?: string; width: number; height: number; cropOf?: string }[];
  skipped: { name: string; why: string }[];
  bbox: [number, number, number, number];
}
export interface MapImport {
  id: string;
  name: string;
  title: string;
  state: "working" | "done" | "failed";
  message: string;
  mapId?: string;
  skipped?: { name: string; why: string }[];
}
export const api = {
  info: () => call<{ version: string; backend: string; pipelinesDir: string; maxConcurrent: number; running: number }>("/info"),
  pipelines: () => call<PipelineSummary[]>("/pipelines"),
  pipeline: (id: string) => call<{ id: string; yaml: string; diagnostics: Diagnostic[]; bundled?: "same" | "changed" }>(`/pipelines/${encodeURIComponent(id)}`),
  resetPipeline: (id: string) => call<{ id: string; yaml: string; diagnostics: Diagnostic[] }>(`/pipelines/${encodeURIComponent(id)}/reset`, { method: "POST", json: {} }),
  savePipeline: (id: string, yaml: string, create = false) =>
    call<{ id: string; diagnostics: Diagnostic[] }>(`/pipelines/${encodeURIComponent(id)}`, { method: "PUT", json: { yaml, create } }),
  deletePipeline: (id: string) => call(`/pipelines/${encodeURIComponent(id)}`, { method: "DELETE" }),
  runs: () => call<RunListItem[]>("/runs"),
  run: (id: string) => call<RunDetail>(`/runs/${id}`),
  createRun: (b: { pipelineId: string; title: string; brief: string; model?: string; variant?: string; deferred?: boolean; seed?: string; subject?: Subject; batchId?: string; slug?: string; sources?: string[] }) =>
    call<Run>("/runs", { method: "POST", json: b }),
  startRun: (id: string, now = false) => call<Run>(`/runs/${id}/start${now ? "?now=1" : ""}`, { method: "POST", json: {} }),
  /** Change a queued run: refresh ({}), switch pipeline, edit title/brief/model. */
  updateRun: (id: string, patch: { pipelineId?: string; title?: string; brief?: string; model?: string | null; variant?: string | null }) =>
    call<Run>(`/runs/${id}`, { method: "PATCH", json: patch }),
  article: (id: string, rev?: number) => call<ArticleFiles>(`/runs/${id}/article${rev !== undefined ? `?rev=${rev}` : ""}`),
  saveArticle: (id: string, b: { bundle?: string; images?: string; note?: string }) => call<Run>(`/runs/${id}/article`, { method: "PUT", json: b }),
  editPage: (id: string, b: Record<string, unknown>) => call<{ changed: string[]; notes: string[]; run: Run }>(`/runs/${id}/page`, { method: "PATCH", json: b }),
  place: (id: string, refresh = false) => call<Place | null>(`/runs/${id}/place${refresh ? "?refresh=1" : ""}`),
  placeFor: (bundle: unknown) => call<Place>("/place", { method: "POST", json: { bundle } }),
  check: (bundle: unknown, images?: string) => call<Omit<CheckReport, "bundle">>("/check", { method: "POST", json: { bundle, images } }),
  siteBundle: (slug: string) => call<unknown>(`/site/bundle?slug=${encodeURIComponent(slug)}`),
  vocabulary: (refresh = false) => call<Vocabulary>(`/vocabulary${refresh ? "?refresh=1" : ""}`),
  batches: () => call<BatchSummary[]>("/batches"),
  batch: (id: string) => call<BatchDetail>(`/batches/${id}`),
  previewBatch: (b: { subjects?: string; bundle?: string; instructions?: string; groupSize?: number }) =>
    call<{ items: BatchDraft[]; groups?: BatchGroup[] }>("/batches/preview", { method: "POST", json: b }),
  createBatch: (b: {
    name: string;
    pipelineId: string;
    style: BatchStyle;
    notes?: string;
    model?: string;
    variant?: string;
    subjects?: string;
    bundle?: string;
    instructions?: string;
    start: boolean;
    sources?: string[];
    groupSize?: number;
    groups?: { name: string; items: number[] }[];
  }) =>
    call<{ batch: Batch; runs: RunListItem[]; errors: string[] }>("/batches", { method: "POST", json: b }),
  updateBatch: (id: string, b: { name?: string; notes?: string }) => call<Batch>(`/batches/${id}`, { method: "PATCH", json: b }),
  /** runs: delete every run in it too, stopping those still going; files: and their article folders. */
  deleteBatch: (id: string, runs = false, files = false) => call(`/batches/${id}${runs ? `?runs=1${files ? "&files=1" : ""}` : ""}`, { method: "DELETE" }),
  batchAction: (id: string, action: "start" | "cancel" | "rerun" | "retry", opts: RecoverOptions = {}) => call<unknown>(`/batches/${id}/${action}`, { method: "POST", json: opts }),
  /** Delete a batch's failed and cancelled runs (files: their folders too). */
  deleteStopped: (id: string, files = false) => call<{ deleted: string[]; skipped: { id: string; title: string; why: string }[]; foldersKept: string[] }>(`/batches/${id}/delete-stopped`, { method: "POST", json: { files } }),
  exportReport: (q: string) => call<{ pages: number; sources: number; notes: string[]; skipped: { runId: string; title: string; why: string }[] }>(`/export/bundle.json?${q}&report=1`),
  library: (q: { q?: string; kind?: string; origin?: string; limit?: number } = {}) => {
    const p = new URLSearchParams(Object.entries(q).filter(([, v]) => v !== undefined && v !== "").map(([k, v]) => [k, String(v)]));
    return call<{ hits: LibraryHit[]; stats: LibraryStats }>(`/library?${p}`);
  },
  librarySource: (id: string) => call<{ source: LibrarySource; text: string; total: number; usedBy: LibraryHit["usedBy"]; asSource: Record<string, unknown> }>(`/library/${encodeURIComponent(id)}`),
  preload: (b: { urls?: string[]; sources?: Record<string, unknown>[]; bundle?: string; tags?: string[] }) =>
    call<{ added: LibrarySource[]; fromBundle: number; stats: LibraryStats }>("/library", { method: "POST", json: b }),
  removeSource: (id: string) => call(`/library/${encodeURIComponent(id)}`, { method: "DELETE" }),
  clearLibrary: (origin?: string) => call<{ removed: number }>("/library/clear", { method: "POST", json: { origin } }),
  cache: (q: { kind?: string; q?: string; limit?: number } = {}) => {
    const p = new URLSearchParams(Object.entries(q).filter(([, v]) => v !== undefined && v !== "").map(([k, v]) => [k, String(v)]));
    return call<{ stats: CacheStats[]; entries: CacheEntry[] }>(`/cache?${p}`);
  },
  clearCache: (b: { kind?: string; olderThanHours?: number; url?: string; expired?: boolean }) => call<{ removed: number }>("/cache/clear", { method: "POST", json: b }),
  research: (id: string, subject?: string) =>
    call<{
      hits: ResearchHit[];
      digest: ResearchDigest;
      total: number;
      again: ResearchAgain | null;
      background?: BackgroundJob[];
      subjects: { id: string; name: string; flow?: string; summary: string; results?: number }[];
    }>(`/runs/${id}/research${subject ? `?subject=${encodeURIComponent(subject)}` : ""}`),
  /** Look it all up again: every subject's research anew (or only those with nothing kept), saving nothing into the article. */
  researchAgain: (id: string, onlyEmpty = false) => call<{ subjects: number }>(`/runs/${id}/research/refresh`, { method: "POST", json: { onlyEmpty } }),
  researchMarkdown: async (id: string): Promise<string> => {
    const r = await fetch(`/api/runs/${id}/research.md`);
    if (r.status === 401) auth.needed = true;
    if (!r.ok) throw new Error(`couldn't read RESEARCH.md (${r.status})`);
    return r.text();
  },
  /** Mark a result for its subject: relevant (read first), wrong (a wrong match: hidden in every run about it), used, or null. */
  markResearch: (id: string, hit: string, mark: SubjectMark | null) => call<ResearchHit>(`/runs/${id}/research/${encodeURIComponent(hit)}/mark`, { method: "POST", json: { mark } }),
  subjects: (q = "") => call<SubjectSummary[]>(`/subjects${q ? `?q=${encodeURIComponent(q)}` : ""}`),
  subject: (id: string) => call<SubjectDetail>(`/subjects/${encodeURIComponent(id)}`),
  updateSubject: (id: string, patch: { name?: string; kind?: string | null; address?: string | null; names?: string[]; notes?: string | null }) =>
    call<SubjectRecord>(`/subjects/${encodeURIComponent(id)}`, { method: "PATCH", json: patch }),
  markSubjectHit: (id: string, key: string, mark: SubjectMark | null) => call(`/subjects/${encodeURIComponent(id)}/marks`, { method: "POST", json: { key, mark } }),
  subjectRun: (id: string, b: { pipelineId: string; model?: string; variant?: string; brief?: string }) => call<Run>(`/subjects/${encodeURIComponent(id)}/runs`, { method: "POST", json: b }),
  researchAction: (id: string, hit: string, b: { action: "cite" | "name" | "address" | "fact" | "dismiss" | "restore"; value?: string; key?: string; from?: string; until?: string }) =>
    call<{ hit: ResearchHit; changes: string[]; cite?: string }>(`/runs/${id}/research/${encodeURIComponent(hit)}`, { method: "POST", json: b }),
  vars: (id: string) => call<{ vars: RunVars }>(`/runs/${id}/vars`),
  setVars: (id: string, scope: string, vars: Record<string, string[] | null>) => call<{ vars: RunVars }>(`/runs/${id}/vars`, { method: "PUT", json: { scope, vars } }),
  maps: () => call<{ maps: MapEntry[]; imports: MapImport[] }>("/maps"),
  /** The zip goes as the body (not JSON); what it is goes in the query. */
  addMap: (file: Blob, name: string, meta: MapMeta) => {
    const p = new URLSearchParams({ name });
    for (const [k, v] of Object.entries(meta)) if (v) p.set(k, String(v));
    return call<{ import: string }>(`/maps?${p}`, { method: "POST", headers: { "content-type": "application/zip" }, body: file });
  },
  /** This machine downloads the zip from the link. */
  addMapFromLink: (url: string, meta: MapMeta) => call<{ import: string }>("/maps/link", { method: "POST", json: { url, ...meta } }),
  refreshMap: (id: string) => call<{ import: string }>(`/maps/${encodeURIComponent(id)}/refresh`, { method: "POST", json: {} }),
  updateMap: (id: string, meta: Partial<MapMeta>) => call<MapEntry>(`/maps/${encodeURIComponent(id)}`, { method: "PATCH", json: meta }),
  removeMap: (id: string) => call<{ removed: boolean }>(`/maps/${encodeURIComponent(id)}`, { method: "DELETE" }),
  corpus: () => call<{ files: CorpusFile[]; stats: { files: number; units: number; collections: string[] } }>("/corpus"),
  addCorpusFile: (b: { collection?: string; name: string; content: string; meta?: Partial<CorpusMeta> }) => call<CorpusFile>("/corpus", { method: "POST", json: b }),
  describeCorpusFile: (id: string, meta: Partial<CorpusMeta>) => call<CorpusFile>(`/corpus/${encodeURIComponent(id)}`, { method: "PUT", json: meta }),
  corpusLinks: () => call<{ links: CorpusLink[] }>("/corpus/links"),
  linkCorpusFolder: (path: string, collection?: string) => call<CorpusLink>("/corpus/links", { method: "POST", json: { path, collection } }),
  unlinkCorpusFolder: (path: string) => call<{ removed: boolean }>("/corpus/links", { method: "DELETE", json: { path } }),
  archiveJobs: () => call<{ jobs: ArchiveJob[] }>("/corpus/archive"),
  addFromArchive: (b: { link: string; collection?: string; title?: string; published?: string; kind?: string }) => call<ArchiveJob>("/corpus/archive", { method: "POST", json: b }),
  corpusListing: (id: string, unit: number, marks: string[] = []) => `/api/corpus/${encodeURIComponent(id)}/listing/${unit}.jpg${marks.length ? `?mark=${encodeURIComponent(marks.join("|"))}` : ""}`,
  corpusAsset: (id: string, path: string) => `/api/corpus/${encodeURIComponent(id)}/asset?path=${encodeURIComponent(path)}`,
  removeCorpusFile: (id: string) => call<{ removed: boolean }>(`/corpus/${encodeURIComponent(id)}`, { method: "DELETE" }),
  searchCorpus: (q: { q: string; collection?: string; match?: string; from?: number; to?: number; min_score?: number }) => {
    const p = new URLSearchParams(Object.entries(q).filter(([, v]) => v !== undefined && v !== "").map(([k, v]) => [k, String(v)]));
    return call<{ hits: CorpusHit[] }>(`/corpus/search?${p}`);
  },
  models: (refresh = false) => call<ModelCatalog>(`/models${refresh ? "?refresh=1" : ""}`),
  sources: () => call<SourceStatus[]>("/sources"),
  lookup: (b: { source: string; runId?: string; save?: boolean } & Record<string, unknown>) => call<LookupResult>("/lookup", { method: "POST", json: b }),
  settings: () => call<Settings>("/settings"),
  updateSettings: (s: Record<string, unknown>) => call<Settings>("/settings", { method: "PUT", json: s }),
  deleteRun: (id: string, files = false) => call<{ ok: boolean; folderKept: string | null }>(`/runs/${id}${files ? "?files=1" : ""}`, { method: "DELETE" }),
  activity: (id: string, q: { stage?: string; session?: string; before?: number; limit?: number }) => {
    const p = new URLSearchParams(Object.entries(q).filter(([, v]) => v !== undefined).map(([k, v]) => [k, String(v)]));
    return call<Activity[]>(`/runs/${id}/activity?${p}`);
  },
  pause: (id: string, hard = false) => call<Run>(`/runs/${id}/pause`, { method: "POST", json: { hard } }),
  resume: (id: string) => call<Run>(`/runs/${id}/resume`, { method: "POST", json: {} }),
  cancel: (id: string) => call<Run>(`/runs/${id}/cancel`, { method: "POST", json: {} }),
  /** Pick a failed or cancelled run up where it stopped (or from the start), optionally on another model. */
  retry: (id: string, opts: RecoverOptions & { now?: boolean } = {}) => call<Run>(`/runs/${id}/retry`, { method: "POST", json: opts }),
  /** A fresh run of the same article. */
  rerun: (id: string, opts: RecoverOptions & { start?: boolean } = {}) => call<Run>(`/runs/${id}/rerun`, { method: "POST", json: opts }),
  switchModel: (id: string, m: { model: string | null; variant?: string | null; allStages?: boolean }) => call<Run>(`/runs/${id}/model`, { method: "POST", json: m }),
  bulk: (ids: string[], action: BulkAction, opts: RecoverOptions & { files?: boolean; stop?: boolean; name?: string } = {}) =>
    call<BulkResult>("/runs/bulk", { method: "POST", json: { ids, action, ...opts } }),
  comment: (id: string, body: string) => call(`/runs/${id}/comment`, { method: "POST", json: { body } }),
  force: (id: string, outcome: string, comment: string) => call(`/runs/${id}/force`, { method: "POST", json: { outcome, comment } }),
  gate: (askId: string, approve: boolean, comment: string, response?: AskResponse) => call<Ask>(`/asks/${askId}/gate`, { method: "POST", json: { approve, comment, ...(response ? { response } : {}) } }),
  answer: (askId: string, answer: string) => call<Ask>(`/asks/${askId}/answer`, { method: "POST", json: { answer } }),
  permission: (askId: string, allow: boolean) => call<Ask>(`/asks/${askId}/permission`, { method: "POST", json: { allow } }),
};
