/** SQLite persistence for runs and everything that happens in them. */
import { Database } from "bun:sqlite";
import type { Activity, AgentSession, Ask, Batch, LogEntry, Revision, RevisionSummary, Run, RunDetail, RunStatus, SubjectMark, SubjectRecord, TokenUsage, Visit } from "../core/types";

const SCHEMA = `
PRAGMA journal_mode = WAL;
PRAGMA foreign_keys = ON;
CREATE TABLE IF NOT EXISTS runs (
  id TEXT PRIMARY KEY,
  pipeline_id TEXT NOT NULL,
  pipeline_name TEXT NOT NULL,
  pipeline_yaml TEXT NOT NULL,
  title TEXT NOT NULL,
  issue TEXT NOT NULL,
  status TEXT NOT NULL,
  stage TEXT,
  steps INTEGER NOT NULL DEFAULT 0,
  cost_usd REAL NOT NULL DEFAULT 0,
  workspace TEXT NOT NULL,
  error TEXT,
  created INTEGER NOT NULL,
  updated INTEGER NOT NULL,
  batch_id TEXT,
  meta TEXT
);
CREATE INDEX IF NOT EXISTS runs_batch ON runs(batch_id);
CREATE TABLE IF NOT EXISTS log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
  ts INTEGER NOT NULL,
  kind TEXT NOT NULL,
  stage TEXT,
  visit INTEGER,
  author TEXT NOT NULL,
  outcome TEXT,
  body TEXT NOT NULL,
  data TEXT
);
CREATE INDEX IF NOT EXISTS log_run ON log(run_id, id);
CREATE TABLE IF NOT EXISTS visits (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
  stage TEXT NOT NULL,
  n INTEGER NOT NULL,
  started INTEGER NOT NULL,
  ended INTEGER,
  outcome TEXT,
  session_id TEXT
);
CREATE INDEX IF NOT EXISTS visits_run ON visits(run_id, id);
CREATE TABLE IF NOT EXISTS sessions (
  session_id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
  stage TEXT NOT NULL,
  parent_id TEXT,
  model TEXT,
  title TEXT NOT NULL,
  state TEXT NOT NULL,
  seen_log_id INTEGER NOT NULL DEFAULT 0,
  cost_usd REAL NOT NULL DEFAULT 0,
  tokens INTEGER NOT NULL DEFAULT 0,
  created INTEGER NOT NULL,
  updated INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS sessions_run ON sessions(run_id);
CREATE TABLE IF NOT EXISTS subjects (
  id TEXT PRIMARY KEY,
  norm TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  kind TEXT,
  address TEXT,
  names TEXT,
  notes TEXT,
  created INTEGER NOT NULL,
  updated INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS run_subjects (
  run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
  subject_id TEXT NOT NULL REFERENCES subjects(id) ON DELETE CASCADE,
  label TEXT NOT NULL,
  PRIMARY KEY (run_id, subject_id)
);
CREATE INDEX IF NOT EXISTS run_subjects_subject ON run_subjects(subject_id);
CREATE TABLE IF NOT EXISTS subject_hits (
  subject_id TEXT NOT NULL REFERENCES subjects(id) ON DELETE CASCADE,
  key TEXT NOT NULL,
  hit TEXT NOT NULL,
  first INTEGER NOT NULL,
  last INTEGER NOT NULL,
  PRIMARY KEY (subject_id, key)
);
CREATE TABLE IF NOT EXISTS subject_marks (
  subject_id TEXT NOT NULL REFERENCES subjects(id) ON DELETE CASCADE,
  key TEXT NOT NULL,
  mark TEXT NOT NULL,
  at INTEGER NOT NULL,
  PRIMARY KEY (subject_id, key)
);
CREATE TABLE IF NOT EXISTS seen_bundles (
  run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
  stage TEXT NOT NULL,
  bundle TEXT NOT NULL,
  updated INTEGER NOT NULL,
  PRIMARY KEY (run_id, stage)
);
CREATE TABLE IF NOT EXISTS activity (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
  stage TEXT NOT NULL,
  session_id TEXT,
  ts INTEGER NOT NULL,
  kind TEXT NOT NULL,
  title TEXT,
  body TEXT NOT NULL,
  data TEXT
);
CREATE INDEX IF NOT EXISTS activity_run ON activity(run_id, stage, id);
CREATE TABLE IF NOT EXISTS revisions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
  n INTEGER NOT NULL,
  stage TEXT,
  visit INTEGER,
  ts INTEGER NOT NULL,
  summary TEXT NOT NULL,
  bundle TEXT NOT NULL,
  images TEXT NOT NULL,
  words INTEGER NOT NULL DEFAULT 0,
  sources INTEGER NOT NULL DEFAULT 0,
  image_count INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS revisions_run ON revisions(run_id, n);
CREATE TABLE IF NOT EXISTS library (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  kind TEXT,
  author TEXT,
  publisher TEXT,
  published TEXT,
  url TEXT,
  url_norm TEXT,
  title_norm TEXT NOT NULL,
  archive_url TEXT,
  repository TEXT,
  call_number TEXT,
  notes TEXT,
  text TEXT,
  origin TEXT NOT NULL,
  tags TEXT,
  created INTEGER NOT NULL,
  updated INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS library_url ON library(url_norm);
CREATE INDEX IF NOT EXISTS library_title ON library(title_norm);
CREATE VIRTUAL TABLE IF NOT EXISTS library_fts USING fts5(title, notes, text, publisher, author, url, content='library', content_rowid='rowid');
CREATE TRIGGER IF NOT EXISTS library_ai AFTER INSERT ON library BEGIN
  INSERT INTO library_fts(rowid, title, notes, text, publisher, author, url) VALUES (new.rowid, new.title, new.notes, new.text, new.publisher, new.author, new.url);
END;
CREATE TRIGGER IF NOT EXISTS library_ad AFTER DELETE ON library BEGIN
  INSERT INTO library_fts(library_fts, rowid, title, notes, text, publisher, author, url) VALUES ('delete', old.rowid, old.title, old.notes, old.text, old.publisher, old.author, old.url);
END;
CREATE TRIGGER IF NOT EXISTS library_au AFTER UPDATE ON library BEGIN
  INSERT INTO library_fts(library_fts, rowid, title, notes, text, publisher, author, url) VALUES ('delete', old.rowid, old.title, old.notes, old.text, old.publisher, old.author, old.url);
  INSERT INTO library_fts(rowid, title, notes, text, publisher, author, url) VALUES (new.rowid, new.title, new.notes, new.text, new.publisher, new.author, new.url);
END;
CREATE TABLE IF NOT EXISTS library_uses (
  source_id TEXT NOT NULL REFERENCES library(id) ON DELETE CASCADE,
  run_id TEXT NOT NULL,
  page TEXT,
  ts INTEGER NOT NULL,
  PRIMARY KEY (source_id, run_id)
);
CREATE TABLE IF NOT EXISTS cache (
  key TEXT PRIMARY KEY,
  kind TEXT NOT NULL,
  url TEXT NOT NULL,
  status INTEGER NOT NULL,
  content_type TEXT,
  body TEXT NOT NULL,
  bytes INTEGER NOT NULL,
  fetched INTEGER NOT NULL,
  hits INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS cache_kind ON cache(kind, fetched);
CREATE TABLE IF NOT EXISTS batches (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  pipeline_id TEXT NOT NULL,
  style TEXT NOT NULL DEFAULT 'parallel',
  notes TEXT NOT NULL DEFAULT '',
  created INTEGER NOT NULL,
  updated INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS asks (
  id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
  stage TEXT NOT NULL,
  kind TEXT NOT NULL,
  title TEXT NOT NULL,
  body TEXT NOT NULL,
  data TEXT,
  created INTEGER NOT NULL,
  resolved INTEGER,
  answer TEXT
);
`;

type Row = Record<string, any>;
const json = (v: unknown) => (v == null ? null : JSON.stringify(v));
const parse = (v: string | null) => (v == null ? null : JSON.parse(v));

const toRun = (r: Row): Run => ({
  id: r.id,
  pipelineId: r.pipeline_id,
  pipelineName: r.pipeline_name,
  pipelineYaml: r.pipeline_yaml,
  title: r.title,
  issue: r.issue,
  status: r.status,
  stage: r.stage,
  steps: r.steps,
  costUsd: r.cost_usd,
  workspace: r.workspace,
  error: r.error,
  created: r.created,
  updated: r.updated,
  batchId: r.batch_id ?? null,
  meta: parse(r.meta ?? null),
});
const toRevision = (r: Row): RevisionSummary => ({
  id: r.id,
  runId: r.run_id,
  n: r.n,
  stage: r.stage,
  visit: r.visit,
  ts: r.ts,
  summary: r.summary,
  words: r.words,
  sources: r.sources,
  imageCount: r.image_count,
});
const toBatch = (r: Row): Batch => ({ id: r.id, name: r.name, pipelineId: r.pipeline_id, style: r.style ?? "parallel", notes: r.notes, created: r.created, updated: r.updated });
const toLog = (r: Row): LogEntry => ({
  id: r.id,
  runId: r.run_id,
  ts: r.ts,
  kind: r.kind,
  stage: r.stage,
  visit: r.visit,
  author: r.author,
  outcome: r.outcome,
  body: r.body,
  data: parse(r.data),
});
const toVisit = (r: Row): Visit => ({
  id: r.id,
  runId: r.run_id,
  stage: r.stage,
  n: r.n,
  started: r.started,
  ended: r.ended,
  outcome: r.outcome,
  sessionId: r.session_id,
});
const toSession = (r: Row): AgentSession => ({
  sessionId: r.session_id,
  runId: r.run_id,
  stage: r.stage,
  parentId: r.parent_id,
  model: r.model ?? null,
  title: r.title,
  state: r.state,
  seenLogId: r.seen_log_id,
  costUsd: r.cost_usd,
  tokens: r.tokens,
  usage: r.usage ? JSON.parse(r.usage) : null,
  created: r.created,
  updated: r.updated,
});
const toSubject = (r: Row): SubjectRecord => ({
  id: r.id,
  name: r.name,
  ...(r.kind ? { kind: r.kind } : {}),
  ...(r.address ? { address: r.address } : {}),
  names: r.names ? JSON.parse(r.names) : [],
  ...(r.notes ? { notes: r.notes } : {}),
  created: r.created,
  updated: r.updated,
});

/** What makes two subjects the same: the name, and the street address without the town. */
export function subjectNorm(s: { name: string; address?: string }): string {
  const n = (x: string) => x.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();
  return `${n(s.name)}|${n((s.address ?? "").split(",")[0] ?? "")}`;
}

/** The same result found again: its stages, terms and best scores together. */
function mergeHit(a: Record<string, any>, b: Record<string, any>): Record<string, any> {
  const out = { ...a, ...b };
  out.terms = [...new Set([...(a.terms ?? []), ...(b.terms ?? [])])];
  out.stages = [...(a.stages ?? []), ...(b.stages ?? []).filter((s: { id: string }) => !(a.stages ?? []).some((x: { id: string }) => x.id === s.id))];
  out.runs = [...new Set([...(a.runs ?? []), ...(b.runs ?? [])])];
  for (const k of ["relevance", "score"]) if (a[k] !== undefined || b[k] !== undefined) out[k] = Math.max(a[k] ?? -1, b[k] ?? -1);
  if (a.cited && !b.cited) out.cited = a.cited;
  if (a.used || b.used) out.used = [...new Set([...(a.used ?? []), ...(b.used ?? [])])];
  return out;
}

const toActivity = (r: Row): Activity => ({
  id: r.id,
  runId: r.run_id,
  stage: r.stage,
  sessionId: r.session_id,
  ts: r.ts,
  kind: r.kind,
  title: r.title,
  body: r.body,
  data: parse(r.data),
});
const toAsk = (r: Row): Ask => ({
  id: r.id,
  runId: r.run_id,
  stage: r.stage,
  kind: r.kind,
  title: r.title,
  body: r.body,
  data: parse(r.data),
  created: r.created,
  resolved: r.resolved,
  answer: r.answer,
});

export class Store {
  readonly db: Database;

  constructor(path = ":memory:") {
    this.db = new Database(path, { create: true });
    this.db.exec(SCHEMA);
    this.migrate();
  }

  /** Columns added after the first release. */
  private migrate() {
    const columns = (table: string) => (this.db.query(`PRAGMA table_info(${table})`).all() as { name: string }[]).map((c) => c.name);
    if (!columns("sessions").includes("model")) this.db.exec("ALTER TABLE sessions ADD COLUMN model TEXT");
    if (!columns("sessions").includes("usage")) this.db.exec("ALTER TABLE sessions ADD COLUMN usage TEXT");
  }

  close() {
    this.db.close();
  }

  // runs ---------------------------------------------------------------
  insertRun(run: Run): Run {
    this.db
      .query(
        `INSERT INTO runs (id, pipeline_id, pipeline_name, pipeline_yaml, title, issue, status, stage, steps, cost_usd, workspace, error, created, updated, batch_id, meta)
         VALUES ($id, $pipelineId, $pipelineName, $pipelineYaml, $title, $issue, $status, $stage, $steps, $costUsd, $workspace, $error, $created, $updated, $batchId, $meta)`,
      )
      .run(prefix({ ...run, meta: run.meta ? JSON.stringify(run.meta) : null }));
    return run;
  }

  updateRun(id: string, patch: Partial<Omit<Run, "id">>): Run {
    const cols: Record<string, string> = {
      status: "status",
      stage: "stage",
      steps: "steps",
      costUsd: "cost_usd",
      workspace: "workspace",
      error: "error",
      title: "title",
      issue: "issue",
      pipelineId: "pipeline_id",
      pipelineName: "pipeline_name",
      pipelineYaml: "pipeline_yaml",
      batchId: "batch_id",
      meta: "meta",
    };
    const sets: string[] = ["updated = $updated"];
    const params: Record<string, unknown> = { $id: id, $updated: Date.now() };
    for (const [k, v] of Object.entries(patch)) {
      const col = cols[k];
      if (!col) continue;
      sets.push(`${col} = $${k}`);
      params[`$${k}`] = k === "meta" ? (v == null ? null : JSON.stringify(v)) : v;
    }
    this.db.query(`UPDATE runs SET ${sets.join(", ")} WHERE id = $id`).run(params as any);
    return this.getRun(id)!;
  }

  getRun(id: string): Run | undefined {
    const r = this.db.query("SELECT * FROM runs WHERE id = ?").get(id) as Row | null;
    return r ? toRun(r) : undefined;
  }

  listRuns(limit = 100): Run[] {
    return (this.db.query("SELECT * FROM runs ORDER BY created DESC LIMIT ?").all(limit) as Row[]).map(toRun);
  }

  runsWithStatus(...status: RunStatus[]): Run[] {
    const q = `SELECT * FROM runs WHERE status IN (${status.map(() => "?").join(",")})`;
    return (this.db.query(q).all(...status) as Row[]).map(toRun);
  }

  deleteRun(id: string) {
    this.db.query("DELETE FROM runs WHERE id = ?").run(id);
  }

  detail(id: string): RunDetail | undefined {
    const run = this.getRun(id);
    if (!run) return undefined;
    return {
      run,
      log: this.log(id),
      visits: (this.db.query("SELECT * FROM visits WHERE run_id = ? ORDER BY id").all(id) as Row[]).map(toVisit),
      sessions: this.sessions(id),
      asks: (this.db.query("SELECT * FROM asks WHERE run_id = ? ORDER BY created").all(id) as Row[]).map(toAsk),
      revisions: this.revisions(id),
      batch: run.batchId ? (this.getBatch(run.batchId) ?? null) : null,
    };
  }

  runsInBatch(batchId: string): Run[] {
    return (this.db.query("SELECT * FROM runs WHERE batch_id = ? ORDER BY created").all(batchId) as Row[]).map(toRun);
  }

  /** Queued runs waiting for a free slot, oldest first. */
  waitingForSlot(): Run[] {
    return (this.db.query("SELECT * FROM runs WHERE status = 'queued' ORDER BY created").all() as Row[]).map(toRun).filter((r) => r.meta?.autoStart);
  }

  // revisions ----------------------------------------------------------
  addRevision(r: Omit<Revision, "id" | "n" | "ts">): RevisionSummary {
    const n = ((this.db.query("SELECT MAX(n) AS m FROM revisions WHERE run_id = ?").get(r.runId) as Row).m ?? 0) + 1;
    const row = this.db
      .query(
        `INSERT INTO revisions (run_id, n, stage, visit, ts, summary, bundle, images, words, sources, image_count)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING *`,
      )
      .get(r.runId, n, r.stage, r.visit, Date.now(), r.summary, r.bundle, r.images, r.words, r.sources, r.imageCount) as Row;
    return toRevision(row);
  }

  revisions(runId: string): RevisionSummary[] {
    return (this.db.query("SELECT id, run_id, n, stage, visit, ts, summary, words, sources, image_count FROM revisions WHERE run_id = ? ORDER BY n").all(runId) as Row[]).map(toRevision);
  }

  /** One revision with its files; the latest when n is omitted. */
  revision(runId: string, n?: number): Revision | undefined {
    const r = (n === undefined
      ? this.db.query("SELECT * FROM revisions WHERE run_id = ? ORDER BY n DESC LIMIT 1").get(runId)
      : this.db.query("SELECT * FROM revisions WHERE run_id = ? AND n = ?").get(runId, n)) as Row | null;
    return r ? { ...toRevision(r), bundle: r.bundle, images: r.images } : undefined;
  }

  // batches ------------------------------------------------------------
  insertBatch(b: Batch): Batch {
    this.db.query("INSERT INTO batches (id, name, pipeline_id, style, notes, created, updated) VALUES (?, ?, ?, ?, ?, ?, ?)").run(b.id, b.name, b.pipelineId, b.style, b.notes, b.created, b.updated);
    return b;
  }

  updateBatch(id: string, patch: Partial<Pick<Batch, "name" | "notes" | "pipelineId">>): Batch | undefined {
    const b = this.getBatch(id);
    if (!b) return undefined;
    const next = { ...b, ...Object.fromEntries(Object.entries(patch).filter(([, v]) => v !== undefined)), updated: Date.now() };
    this.db.query("UPDATE batches SET name = ?, notes = ?, pipeline_id = ?, updated = ? WHERE id = ?").run(next.name, next.notes, next.pipelineId, next.updated, id);
    return next;
  }

  getBatch(id: string): Batch | undefined {
    const r = this.db.query("SELECT * FROM batches WHERE id = ?").get(id) as Row | null;
    return r ? toBatch(r) : undefined;
  }

  listBatches(): Batch[] {
    return (this.db.query("SELECT * FROM batches ORDER BY created DESC").all() as Row[]).map(toBatch);
  }

  deleteBatch(id: string) {
    this.db.query("UPDATE runs SET batch_id = NULL WHERE batch_id = ?").run(id);
    this.db.query("DELETE FROM batches WHERE id = ?").run(id);
  }

  // log ----------------------------------------------------------------
  appendLog(e: Omit<LogEntry, "id" | "ts"> & { ts?: number }): LogEntry {
    const r = this.db
      .query(
        `INSERT INTO log (run_id, ts, kind, stage, visit, author, outcome, body, data)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING *`,
      )
      .get(e.runId, e.ts ?? Date.now(), e.kind, e.stage, e.visit, e.author, e.outcome, e.body, json(e.data)) as Row;
    return toLog(r);
  }

  /** Newest log entry of a kind (e.g. the current plan). */
  latestLog(runId: string, kind: LogEntry["kind"]): LogEntry | null {
    const r = this.db.query("SELECT * FROM log WHERE run_id = ? AND kind = ? ORDER BY id DESC LIMIT 1").get(runId, kind) as Row | null;
    return r ? toLog(r) : null;
  }

  /** Rewrite a log entry's body (the issue of a queued run that was edited). */
  updateLogBody(id: number, body: string) {
    this.db.query("UPDATE log SET body = ? WHERE id = ?").run(body, id);
  }

  log(runId: string, afterId = 0): LogEntry[] {
    return (this.db.query("SELECT * FROM log WHERE run_id = ? AND id > ? ORDER BY id").all(runId, afterId) as Row[]).map(toLog);
  }

  // visits -------------------------------------------------------------
  startVisit(runId: string, stage: string, sessionId: string | null = null): Visit {
    const n = (this.db.query("SELECT COUNT(*) AS c FROM visits WHERE run_id = ? AND stage = ?").get(runId, stage) as Row).c + 1;
    const r = this.db
      .query("INSERT INTO visits (run_id, stage, n, started, session_id) VALUES (?, ?, ?, ?, ?) RETURNING *")
      .get(runId, stage, n, Date.now(), sessionId) as Row;
    return toVisit(r);
  }

  visits(runId: string): Visit[] {
    return (this.db.query("SELECT * FROM visits WHERE run_id = ? ORDER BY id").all(runId) as Row[]).map(toVisit);
  }

  /** Completed visits (an interrupted visit is retried, so it does not count). */
  visitCount(runId: string, stage: string): number {
    return (this.db.query("SELECT COUNT(*) AS c FROM visits WHERE run_id = ? AND stage = ? AND outcome IS NOT NULL").get(runId, stage) as Row).c;
  }

  updateVisit(id: number, patch: { ended?: number; outcome?: string | null; sessionId?: string }): Visit {
    const r = this.db
      .query(
        `UPDATE visits SET ended = COALESCE(?, ended), outcome = COALESCE(?, outcome), session_id = COALESCE(?, session_id)
         WHERE id = ? RETURNING *`,
      )
      .get(patch.ended ?? null, patch.outcome ?? null, patch.sessionId ?? null, id) as Row;
    return toVisit(r);
  }

  /** Drop an unfinished visit so a resumed run re-executes the stage with the same visit number. */
  discardOpenVisits(runId: string) {
    this.db.query("DELETE FROM visits WHERE run_id = ? AND outcome IS NULL").run(runId);
  }

  // sessions -----------------------------------------------------------
  upsertSession(s: AgentSession): AgentSession {
    this.db
      .query(
        `INSERT INTO sessions (session_id, run_id, stage, parent_id, model, title, state, seen_log_id, cost_usd, tokens, usage, created, updated)
         VALUES ($sessionId, $runId, $stage, $parentId, $model, $title, $state, $seenLogId, $costUsd, $tokens, $usage, $created, $updated)
         ON CONFLICT(session_id) DO UPDATE SET state = excluded.state, seen_log_id = excluded.seen_log_id,
           cost_usd = excluded.cost_usd, tokens = excluded.tokens, usage = excluded.usage, title = excluded.title, updated = excluded.updated`,
      )
      .run(prefix({ ...s, usage: s.usage ? JSON.stringify(s.usage) : null }));
    return s;
  }

  getSession(sessionId: string): AgentSession | undefined {
    const r = this.db.query("SELECT * FROM sessions WHERE session_id = ?").get(sessionId) as Row | null;
    return r ? toSession(r) : undefined;
  }

  // subjects -----------------------------------------------------------
  /** The subject with this name and address, made if it's new. */
  ensureSubject(s: { name: string; kind?: string; address?: string }): SubjectRecord {
    const norm = subjectNorm(s);
    const have = this.db.query("SELECT * FROM subjects WHERE norm = ?").get(norm) as Row | null;
    if (have) {
      // A kind or address learned later fills in what wasn't known.
      if ((!have.kind && s.kind) || (!have.address && s.address)) {
        this.db.query("UPDATE subjects SET kind = COALESCE(kind, ?), address = COALESCE(address, ?), updated = ? WHERE id = ?").run(s.kind ?? null, s.address ?? null, Date.now(), have.id);
        return this.subject(have.id)!;
      }
      return toSubject(have);
    }
    const now = Date.now();
    const id = `sub_${Bun.hash(norm).toString(36)}`;
    this.db
      .query("INSERT INTO subjects (id, norm, name, kind, address, names, notes, created, updated) VALUES (?, ?, ?, ?, ?, NULL, NULL, ?, ?) ON CONFLICT(id) DO NOTHING")
      .run(id, norm, s.name.trim(), s.kind ?? null, s.address?.trim() || null, now, now);
    return this.subject(id)!;
  }

  subject(id: string): SubjectRecord | undefined {
    const r = this.db.query("SELECT * FROM subjects WHERE id = ?").get(id) as Row | null;
    return r ? toSubject(r) : undefined;
  }

  /** Subjects, newest activity first, with how much is known about each. */
  listSubjects(q = ""): (SubjectRecord & { hits: number; runs: number; marked: number })[] {
    const like = `%${q.trim().toLowerCase()}%`;
    return (
      this.db
        .query(
          `SELECT s.*, (SELECT COUNT(*) FROM subject_hits h WHERE h.subject_id = s.id) AS hit_count,
             (SELECT COUNT(*) FROM run_subjects r WHERE r.subject_id = s.id) AS run_count,
             (SELECT COUNT(*) FROM subject_marks m WHERE m.subject_id = s.id) AS mark_count
           FROM subjects s WHERE ? = '%%' OR lower(s.name) LIKE ? OR lower(COALESCE(s.address, '')) LIKE ? OR lower(COALESCE(s.names, '')) LIKE ?
           ORDER BY s.updated DESC LIMIT 1000`,
        )
        .all(like, like, like, like) as Row[]
    ).map((r) => ({ ...toSubject(r), hits: r.hit_count, runs: r.run_count, marked: r.mark_count }));
  }

  updateSubject(id: string, patch: { name?: string; kind?: string | null; address?: string | null; names?: string[]; notes?: string | null }): SubjectRecord {
    const s = this.subject(id);
    if (!s) throw new Error("subject not found");
    const next = { ...s, ...Object.fromEntries(Object.entries(patch).filter(([, v]) => v !== undefined)) } as SubjectRecord;
    this.db
      .query("UPDATE subjects SET name = ?, kind = ?, address = ?, names = ?, notes = ?, updated = ? WHERE id = ?")
      .run(next.name, next.kind ?? null, next.address ?? null, next.names?.length ? JSON.stringify(next.names) : null, next.notes ?? null, Date.now(), id);
    return this.subject(id)!;
  }

  deleteSubject(id: string) {
    this.db.query("DELETE FROM subjects WHERE id = ?").run(id);
  }

  linkRunSubject(runId: string, subjectId: string, label: string) {
    this.db.query("INSERT INTO run_subjects (run_id, subject_id, label) VALUES (?, ?, ?) ON CONFLICT DO UPDATE SET label = excluded.label").run(runId, subjectId, label);
  }

  /** A run's subjects by label (the name the run's research is filed under). */
  runSubjects(runId: string): { subjectId: string; label: string }[] {
    return (this.db.query("SELECT subject_id, label FROM run_subjects WHERE run_id = ?").all(runId) as Row[]).map((r) => ({ subjectId: r.subject_id, label: r.label }));
  }

  subjectRuns(subjectId: string): string[] {
    return (this.db.query("SELECT run_id FROM run_subjects WHERE subject_id = ?").all(subjectId) as Row[]).map((r) => r.run_id);
  }

  /** Keep results for a subject (merging with what's there by key). */
  addSubjectHits(subjectId: string, hits: { key: string; hit: unknown }[]) {
    if (!hits.length) return;
    const now = Date.now();
    const get = this.db.query("SELECT hit FROM subject_hits WHERE subject_id = ? AND key = ?");
    const put = this.db.query(
      "INSERT INTO subject_hits (subject_id, key, hit, first, last) VALUES (?, ?, ?, ?, ?) ON CONFLICT(subject_id, key) DO UPDATE SET hit = excluded.hit, last = excluded.last",
    );
    this.db.transaction(() => {
      for (const h of hits) {
        const old = get.get(subjectId, h.key) as { hit: string } | null;
        const merged = old ? mergeHit(JSON.parse(old.hit), h.hit as Record<string, any>) : h.hit;
        put.run(subjectId, h.key, JSON.stringify(merged), now, now);
      }
      this.db.query("UPDATE subjects SET updated = ? WHERE id = ?").run(now, subjectId);
    })();
  }

  subjectHits(subjectId: string): { key: string; hit: any; first: number; last: number }[] {
    return (this.db.query("SELECT key, hit, first, last FROM subject_hits WHERE subject_id = ? ORDER BY first").all(subjectId) as Row[]).map((r) => ({
      key: r.key,
      hit: JSON.parse(r.hit),
      first: r.first,
      last: r.last,
    }));
  }

  marks(subjectId: string): Map<string, SubjectMark> {
    return new Map((this.db.query("SELECT key, mark FROM subject_marks WHERE subject_id = ?").all(subjectId) as Row[]).map((r) => [r.key, r.mark as SubjectMark]));
  }

  setMark(subjectId: string, key: string, mark: SubjectMark | null) {
    if (mark) this.db.query("INSERT INTO subject_marks (subject_id, key, mark, at) VALUES (?, ?, ?, ?) ON CONFLICT DO UPDATE SET mark = excluded.mark, at = excluded.at").run(subjectId, key, mark, Date.now());
    else this.db.query("DELETE FROM subject_marks WHERE subject_id = ? AND key = ?").run(subjectId, key);
    this.db.query("UPDATE subjects SET updated = ? WHERE id = ?").run(Date.now(), subjectId);
  }

  /** The bundle as a stage last saw it (at the end of its last turn). */
  seenBundle(runId: string, stage: string): string | undefined {
    const r = this.db.query("SELECT bundle FROM seen_bundles WHERE run_id = ? AND stage = ?").get(runId, stage) as { bundle: string } | null;
    return r?.bundle;
  }

  setSeenBundle(runId: string, stage: string, bundle: string) {
    this.db
      .query("INSERT INTO seen_bundles (run_id, stage, bundle, updated) VALUES (?, ?, ?, ?) ON CONFLICT(run_id, stage) DO UPDATE SET bundle = excluded.bundle, updated = excluded.updated")
      .run(runId, stage, bundle, Date.now());
  }

  /** The usage of every agent session in these runs, added up. */
  usageOf(runIds: string[]): TokenUsage {
    const sum: TokenUsage = { requests: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
    for (const id of runIds)
      for (const s of this.sessions(id)) for (const k of Object.keys(sum) as (keyof TokenUsage)[]) sum[k] += s.usage?.[k] ?? 0;
    return sum;
  }

  sessions(runId: string): AgentSession[] {
    return (this.db.query("SELECT * FROM sessions WHERE run_id = ? ORDER BY created").all(runId) as Row[]).map(toSession);
  }

  /** The newest top-level session for a stage (the persistent one). */
  stageSession(runId: string, stage: string): AgentSession | undefined {
    const r = this.db
      .query("SELECT * FROM sessions WHERE run_id = ? AND stage = ? AND parent_id IS NULL ORDER BY created DESC LIMIT 1")
      .get(runId, stage) as Row | null;
    return r ? toSession(r) : undefined;
  }

  // activity -----------------------------------------------------------
  addActivity(a: Omit<Activity, "id" | "ts"> & { ts?: number }): Activity {
    const r = this.db
      .query(
        `INSERT INTO activity (run_id, stage, session_id, ts, kind, title, body, data)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?) RETURNING *`,
      )
      .get(a.runId, a.stage, a.sessionId, a.ts ?? Date.now(), a.kind, a.title, a.body, json(a.data)) as Row;
    return toActivity(r);
  }

  activity(runId: string, opts: { stage?: string; sessionId?: string; before?: number; limit?: number } = {}): Activity[] {
    const where = ["run_id = $run"];
    const p: Record<string, unknown> = { $run: runId, $limit: opts.limit ?? 400 };
    if (opts.stage) (where.push("stage = $stage"), (p.$stage = opts.stage));
    if (opts.sessionId) (where.push("session_id = $sid"), (p.$sid = opts.sessionId));
    if (opts.before) (where.push("id < $before"), (p.$before = opts.before));
    const rows = this.db
      .query(`SELECT * FROM activity WHERE ${where.join(" AND ")} ORDER BY id DESC LIMIT $limit`)
      .all(p as any) as Row[];
    return rows.reverse().map(toActivity);
  }

  // asks ---------------------------------------------------------------
  addAsk(a: Omit<Ask, "created" | "resolved" | "answer">): Ask {
    const r = this.db
      .query("INSERT INTO asks (id, run_id, stage, kind, title, body, data, created) VALUES (?, ?, ?, ?, ?, ?, ?, ?) RETURNING *")
      .get(a.id, a.runId, a.stage, a.kind, a.title, a.body, json(a.data), Date.now()) as Row;
    return toAsk(r);
  }

  resolveAsk(id: string, answer: string): Ask | undefined {
    const r = this.db.query("UPDATE asks SET resolved = ?, answer = ? WHERE id = ? AND resolved IS NULL RETURNING *").get(Date.now(), answer, id) as Row | null;
    return r ? toAsk(r) : undefined;
  }

  getAsk(id: string): Ask | undefined {
    const r = this.db.query("SELECT * FROM asks WHERE id = ?").get(id) as Row | null;
    return r ? toAsk(r) : undefined;
  }

  asks(runId: string, kind: Ask["kind"]): Ask[] {
    return (this.db.query("SELECT * FROM asks WHERE run_id = ? AND kind = ? ORDER BY created").all(runId, kind) as Row[]).map(toAsk);
  }

  mergeAskData(id: string, patch: Record<string, unknown>): Ask | undefined {
    const ask = this.getAsk(id);
    if (!ask) return undefined;
    this.db.query("UPDATE asks SET data = ? WHERE id = ?").run(json({ ...(ask.data ?? {}), ...patch }), id);
    return this.getAsk(id);
  }

  openAsks(runId: string, kind?: Ask["kind"]): Ask[] {
    const rows = kind
      ? this.db.query("SELECT * FROM asks WHERE run_id = ? AND kind = ? AND resolved IS NULL ORDER BY created").all(runId, kind)
      : this.db.query("SELECT * FROM asks WHERE run_id = ? AND resolved IS NULL ORDER BY created").all(runId);
    return (rows as Row[]).map(toAsk);
  }
}

function prefix(o: object): any {
  return Object.fromEntries(Object.entries(o).map(([k, v]) => [`$${k}`, v ?? null]));
}
