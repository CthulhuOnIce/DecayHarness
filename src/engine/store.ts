/** SQLite persistence for runs and everything that happens in them. */
import { Database } from "bun:sqlite";
import type {
  Activity,
  AgentSession,
  Ask,
  LogEntry,
  MergeEvent,
  MergeJob,
  Sequence,
  Run,
  RunDetail,
  RunStatus,
  Visit,
} from "../core/types";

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
  repo TEXT NOT NULL,
  workspace TEXT NOT NULL,
  branch TEXT,
  base_commit TEXT,
  error TEXT,
  created INTEGER NOT NULL,
  updated INTEGER NOT NULL
);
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
CREATE TABLE IF NOT EXISTS merges (
  id TEXT PRIMARY KEY,
  data TEXT NOT NULL,
  created INTEGER NOT NULL,
  updated INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS sequences (
  id TEXT PRIMARY KEY,
  data TEXT NOT NULL,
  created INTEGER NOT NULL,
  updated INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS merge_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  merge_id TEXT NOT NULL REFERENCES merges(id) ON DELETE CASCADE,
  ts INTEGER NOT NULL,
  kind TEXT NOT NULL,
  title TEXT,
  body TEXT NOT NULL,
  data TEXT
);
CREATE INDEX IF NOT EXISTS merge_events_merge ON merge_events(merge_id, id);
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
  repo: r.repo,
  workspace: r.workspace,
  branch: r.branch,
  baseCommit: r.base_commit,
  error: r.error,
  created: r.created,
  updated: r.updated,
  kind: r.kind ?? "run",
  sequenceId: r.sequence_id ?? null,
  phase: r.phase ?? null,
  baseRef: r.base_ref ?? null,
  meta: parse(r.meta ?? null),
});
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
  created: r.created,
  updated: r.updated,
});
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
    const runCols = columns("runs");
    const add = (name: string, def: string) => {
      if (!runCols.includes(name)) this.db.exec(`ALTER TABLE runs ADD COLUMN ${name} ${def}`);
    };
    add("kind", "TEXT NOT NULL DEFAULT 'run'");
    add("sequence_id", "TEXT");
    add("phase", "INTEGER");
    add("base_ref", "TEXT");
    add("meta", "TEXT");
    this.db.exec("CREATE INDEX IF NOT EXISTS runs_sequence ON runs(sequence_id)");
  }

  close() {
    this.db.close();
  }

  // runs ---------------------------------------------------------------
  insertRun(run: Run): Run {
    this.db
      .query(
        `INSERT INTO runs (id, pipeline_id, pipeline_name, pipeline_yaml, title, issue, status, stage, steps, cost_usd, repo, workspace, branch, base_commit, error, created, updated, kind, sequence_id, phase, base_ref, meta)
         VALUES ($id, $pipelineId, $pipelineName, $pipelineYaml, $title, $issue, $status, $stage, $steps, $costUsd, $repo, $workspace, $branch, $baseCommit, $error, $created, $updated, $kind, $sequenceId, $phase, $baseRef, $meta)`,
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
      branch: "branch",
      baseCommit: "base_commit",
      error: "error",
      title: "title",
      issue: "issue",
      repo: "repo",
      pipelineId: "pipeline_id",
      pipelineName: "pipeline_name",
      pipelineYaml: "pipeline_yaml",
      sequenceId: "sequence_id",
      phase: "phase",
      baseRef: "base_ref",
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
    };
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
        `INSERT INTO sessions (session_id, run_id, stage, parent_id, model, title, state, seen_log_id, cost_usd, tokens, created, updated)
         VALUES ($sessionId, $runId, $stage, $parentId, $model, $title, $state, $seenLogId, $costUsd, $tokens, $created, $updated)
         ON CONFLICT(session_id) DO UPDATE SET state = excluded.state, seen_log_id = excluded.seen_log_id,
           cost_usd = excluded.cost_usd, tokens = excluded.tokens, title = excluded.title, updated = excluded.updated`,
      )
      .run(prefix(s));
    return s;
  }

  getSession(sessionId: string): AgentSession | undefined {
    const r = this.db.query("SELECT * FROM sessions WHERE session_id = ?").get(sessionId) as Row | null;
    return r ? toSession(r) : undefined;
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

  // merges -------------------------------------------------------------
  saveMerge(m: MergeJob): MergeJob {
    m.updated = Date.now();
    this.db
      .query("INSERT INTO merges (id, data, created, updated) VALUES (?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET data = excluded.data, updated = excluded.updated")
      .run(m.id, JSON.stringify(m), m.created, m.updated);
    return m;
  }

  getMerge(id: string): MergeJob | undefined {
    const r = this.db.query("SELECT data FROM merges WHERE id = ?").get(id) as Row | null;
    return r ? (JSON.parse(r.data) as MergeJob) : undefined;
  }

  listMerges(limit = 100): MergeJob[] {
    return (this.db.query("SELECT data FROM merges ORDER BY created DESC LIMIT ?").all(limit) as Row[]).map((r) => JSON.parse(r.data));
  }

  deleteMerge(id: string) {
    this.db.query("DELETE FROM merges WHERE id = ?").run(id);
  }

  addMergeEvent(e: Omit<MergeEvent, "id" | "ts">): MergeEvent {
    const r = this.db
      .query("INSERT INTO merge_events (merge_id, ts, kind, title, body, data) VALUES (?, ?, ?, ?, ?, ?) RETURNING *")
      .get(e.mergeId, Date.now(), e.kind, e.title, e.body, json(e.data)) as Row;
    return { id: r.id, mergeId: r.merge_id, ts: r.ts, kind: r.kind, title: r.title, body: r.body, data: parse(r.data) };
  }

  mergeEvents(mergeId: string): MergeEvent[] {
    return (this.db.query("SELECT * FROM merge_events WHERE merge_id = ? ORDER BY id").all(mergeId) as Row[]).map((r) => ({
      id: r.id,
      mergeId: r.merge_id,
      ts: r.ts,
      kind: r.kind,
      title: r.title,
      body: r.body,
      data: parse(r.data),
    }));
  }

  // sequences ------------------------------------------------------------
  saveSequence(s: Sequence): Sequence {
    s.updated = Date.now();
    this.db
      .query("INSERT INTO sequences (id, data, created, updated) VALUES (?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET data = excluded.data, updated = excluded.updated")
      .run(s.id, JSON.stringify(s), s.created, s.updated);
    return s;
  }

  getSequence(id: string): Sequence | undefined {
    const r = this.db.query("SELECT data FROM sequences WHERE id = ?").get(id) as Row | null;
    return r ? (JSON.parse(r.data) as Sequence) : undefined;
  }

  listSequences(): Sequence[] {
    return (this.db.query("SELECT data FROM sequences ORDER BY created DESC").all() as Row[]).map((r) => JSON.parse(r.data));
  }

  deleteSequence(id: string) {
    this.db.query("DELETE FROM sequences WHERE id = ?").run(id);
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
