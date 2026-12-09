/**
 * Your own files to search: city directory transcriptions and census sheets as
 * CSV, OCR and notes as text, in <data>/corpus/<collection>/. Each file has a
 * sidecar (`<file>.source.json`) saying what document it was made from, so a
 * result cites that document, with its page, never the file. CSV rows are
 * indexed one a row, with their columns; text one line a unit (a directory's
 * OCR) or one paragraph (prose). The index holds each unit's words in one
 * spelling (Jno → john, Bway → broadway), so a search finds every printed form,
 * and results are scored with names.ts: "John A. Smith" finds "Smith Jno A".
 *
 * Kept apart from the source library: a file is your working copy, not a
 * source; nothing goes into an article until a stage saves it or a person
 * cites it from the Research tab.
 */
import type { Database } from "bun:sqlite";
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { basename, extname, join, relative } from "node:path";
import { parse as parseYaml } from "yaml";
import { type ColumnMap, guessColumns, readTable } from "../core/delimited";
import { type NameShape, canonicalTokens, guessShape, matchName, parseAddress, parsePerson } from "../core/names";

export const CORPUS_EXTENSIONS = [".csv", ".tsv", ".txt", ".md"];

/** What a file was made from, and how to read it. */
export interface CorpusMeta {
  /** The document it transcribes: what results cite. */
  title: string;
  kind?: string;
  publisher?: string;
  /** When the document was published (its year, for rows without one). */
  published?: string;
  url?: string;
  notes?: string;
  /** Which CSV column is the name, address, year, page, note (guessed from the header when absent). */
  columns?: ColumnMap;
  /** What its names are: people, businesses, or either (default auto). */
  names?: "person" | "business" | "auto";
  /** Text files: one unit per line or per paragraph (default: guessed). */
  units?: "lines" | "paragraphs";
}

export interface CorpusFile {
  id: string;
  collection: string;
  /** Its path under the corpus folder. */
  path: string;
  name: string;
  type: "table" | "text";
  size: number;
  units: number;
  meta: CorpusMeta;
  /** Whether it has a sidecar (or is described by guesses only). */
  described: boolean;
  columns?: string[];
  indexed: number;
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
  score: number;
  why: string;
}

export interface CorpusQuery {
  q: string;
  collection?: string;
  file?: string;
  /** What `q` is: a person, a business, an address, or words (text). Default: guessed. */
  match?: NameShape | "text" | "auto";
  from?: number;
  to?: number;
  limit?: number;
  /** Lowest score kept (default 0.6). */
  minScore?: number;
}

type Row = Record<string, any>;

const SCHEMA = `
CREATE TABLE IF NOT EXISTS corpus_files (id TEXT PRIMARY KEY, collection TEXT NOT NULL, path TEXT NOT NULL UNIQUE, type TEXT NOT NULL, sig TEXT NOT NULL, size INTEGER NOT NULL, meta TEXT NOT NULL, described INTEGER NOT NULL, columns TEXT, units INTEGER NOT NULL, indexed REAL NOT NULL);
CREATE TABLE IF NOT EXISTS corpus_units (file_id TEXT NOT NULL, n INTEGER NOT NULL, page TEXT, year TEXT, name TEXT, address TEXT, text TEXT NOT NULL, row TEXT);
CREATE INDEX IF NOT EXISTS corpus_units_file ON corpus_units(file_id);
CREATE VIRTUAL TABLE IF NOT EXISTS corpus_fts USING fts5(words, tokenize = 'unicode61');
`;

const PAGE_MARK = /^\s*(?:-{2,}\s*)?(?:\[\s*)?(?:page|p\.|pg\.?)\s*(\d+[a-z]?)\s*(?:\])?(?:\s*-{2,})?\s*$/i;

const fileId = (path: string) => Bun.hash(path).toString(36);
const yearOf = (s: unknown) => /\b(1[6-9]\d\d|20\d\d)\b/.exec(String(s ?? ""))?.[1];
const ftsWord = (w: string) => `"${w.replace(/"/g, "")}"`;

export class Corpus {
  constructor(
    private db: Database,
    readonly dir: string,
  ) {
    db.exec(SCHEMA);
    mkdirSync(dir, { recursive: true });
  }

  // ------------------------------------------------------------ files

  /** Every file, indexed afresh where it changed on disk. */
  list(): CorpusFile[] {
    this.sync();
    return (this.db.query("SELECT * FROM corpus_files ORDER BY collection, path").all() as Row[]).map(toFile);
  }

  get(id: string): CorpusFile | undefined {
    const r = this.db.query("SELECT * FROM corpus_files WHERE id = ?").get(id) as Row | null;
    return r ? toFile(r) : undefined;
  }

  /** Add (or replace) a file in a collection, with what it was made from. */
  add(input: { collection?: string; name: string; content: string; meta?: Partial<CorpusMeta> }): CorpusFile {
    const collection = safeName(input.collection || "files");
    let name = basename(input.name).replace(/[^\w.\- ]+/g, "_").trim();
    if (!CORPUS_EXTENSIONS.includes(extname(name).toLowerCase())) name += /[,\t]/.test(input.content.split("\n", 1)[0] ?? "") ? ".csv" : ".txt";
    const dir = join(this.dir, collection);
    mkdirSync(dir, { recursive: true });
    const path = join(dir, name);
    writeFileSync(path, input.content);
    if (input.meta) writeFileSync(`${path}.source.json`, `${JSON.stringify(cleanMeta({ title: name, ...input.meta }), null, 2)}\n`);
    this.indexFile(path);
    return this.get(fileId(relative(this.dir, path)))!;
  }

  /** Change what a file was made from (its sidecar). */
  describe(id: string, meta: Partial<CorpusMeta>): CorpusFile {
    const f = this.get(id);
    if (!f) throw new Error(`no file ${id}`);
    const path = join(this.dir, f.path);
    writeFileSync(`${path}.source.json`, `${JSON.stringify(cleanMeta({ ...f.meta, ...meta }), null, 2)}\n`);
    this.indexFile(path);
    return this.get(id)!;
  }

  remove(id: string): boolean {
    const f = this.get(id);
    if (!f) return false;
    const path = join(this.dir, f.path);
    for (const p of [path, ...sidecars(path)]) if (existsSync(p)) rmSync(p);
    this.drop(id);
    return true;
  }

  /** Bring the index in line with the folder: new and changed files indexed, removed ones dropped. */
  sync(): void {
    const seen = new Set<string>();
    const walk = (dir: string) => {
      if (!existsSync(dir)) return;
      for (const e of readdirSync(dir, { withFileTypes: true })) {
        const p = join(dir, e.name);
        if (e.isDirectory()) walk(p);
        else if (CORPUS_EXTENSIONS.includes(extname(e.name).toLowerCase()) && !/\.source\.(json|ya?ml)$/i.test(e.name)) {
          const rel = relative(this.dir, p);
          seen.add(fileId(rel));
          const have = this.db.query("SELECT sig FROM corpus_files WHERE id = ?").get(fileId(rel)) as Row | null;
          if (!have || have.sig !== signature(p)) this.indexFile(p);
        }
      }
    };
    walk(this.dir);
    for (const r of this.db.query("SELECT id FROM corpus_files").all() as Row[]) if (!seen.has(r.id)) this.drop(r.id);
  }

  private drop(id: string) {
    const rowids = this.db.query("SELECT rowid FROM corpus_units WHERE file_id = ?").all(id) as Row[];
    const del = this.db.query("DELETE FROM corpus_fts WHERE rowid = ?");
    for (const r of rowids) del.run(r.rowid);
    this.db.query("DELETE FROM corpus_units WHERE file_id = ?").run(id);
    this.db.query("DELETE FROM corpus_files WHERE id = ?").run(id);
  }

  private indexFile(path: string): void {
    const rel = relative(this.dir, path);
    const id = fileId(rel);
    const collection = rel.includes("/") || rel.includes("\\") ? rel.split(/[\\/]/)[0]! : "files";
    const text = readFileSync(path, "utf8");
    const { meta, described } = readMeta(path);
    const table = [".csv", ".tsv"].includes(extname(path).toLowerCase());
    const units: { page?: string; year?: string; name?: string; address?: string; text: string; row?: Record<string, string> }[] = [];
    let columns: string[] | undefined;
    if (table) {
      const t = readTable(text);
      columns = t.header;
      const cols = { ...guessColumns(t.header), ...meta.columns };
      meta.columns = cols;
      for (const r of t.records) {
        const name = cols.name ? r[cols.name] : undefined;
        if (!name && !(cols.address && r[cols.address])) continue;
        units.push({
          name: name || undefined,
          address: (cols.address && r[cols.address]) || undefined,
          year: yearOf(cols.year ? r[cols.year] : undefined) ?? yearOf(meta.published),
          page: (cols.page && r[cols.page]) || undefined,
          text: t.header.filter((h) => r[h]).map((h) => `${h}: ${r[h]}`).join("; "),
          row: r,
        });
      }
    } else {
      const lines = text.replace(/\f/g, "\n[page]\n").trim().split(/\r?\n/);
      // Prose has blank lines between paragraphs; a directory's OCR is one entry a line.
      const content = lines.filter((l) => !PAGE_MARK.test(l) && l.trim() !== "[page]");
      const blank = content.filter((l) => !l.trim()).length;
      const mode = meta.units ?? (blank / Math.max(1, content.length - blank) > 0.15 ? "paragraphs" : "lines");
      meta.units = mode;
      let page: string | undefined;
      let pageCount = 0;
      let para: string[] = [];
      const flush = () => {
        const t = para.join(" ").replace(/\s+/g, " ").trim();
        if (t) units.push({ text: t, page, year: yearOf(meta.published) });
        para = [];
      };
      for (const line of lines) {
        const m = PAGE_MARK.exec(line);
        if (m || line.trim() === "[page]") {
          flush();
          page = m ? m[1] : String(++pageCount + 1);
          continue;
        }
        if (mode === "lines") {
          if (line.trim()) units.push({ text: line.trim(), page, year: yearOf(meta.published) });
        } else if (!line.trim()) flush();
        else para.push(line.trim());
      }
      flush();
    }
    const st = statSync(path);
    this.db.transaction(() => {
      this.drop(id);
      this.db
        .query("INSERT INTO corpus_files (id, collection, path, type, sig, size, meta, described, columns, units, indexed) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)")
        .run(id, collection, rel, table ? "table" : "text", signature(path), st.size, JSON.stringify(meta), described ? 1 : 0, columns ? JSON.stringify(columns) : null, units.length, Date.now());
      const ins = this.db.query("INSERT INTO corpus_units (file_id, n, page, year, name, address, text, row) VALUES (?, ?, ?, ?, ?, ?, ?, ?) RETURNING rowid");
      const fts = this.db.query("INSERT INTO corpus_fts (rowid, words) VALUES (?, ?)");
      units.forEach((u, n) => {
        const r = ins.get(id, n, u.page ?? null, u.year ?? null, u.name ?? null, u.address ?? null, u.text, u.row ? JSON.stringify(u.row) : null) as Row;
        // The words in one spelling each, so any printed form finds it.
        fts.run(r.rowid, canonicalTokens(u.text).join(" "));
      });
    })();
  }

  // ------------------------------------------------------------ search

  /**
   * Units that mention `q`, best first. A person, business or address is
   * matched in every printed form (names.ts); `text` is a plain word search.
   */
  search(query: CorpusQuery): CorpusHit[] {
    this.sync();
    const q = query.q.trim();
    if (!q) return [];
    const shape = !query.match || query.match === "auto" ? guessShape(q) : query.match;
    const min = query.minScore ?? 0.6;
    const limit = Math.min(200, Math.max(1, query.limit ?? 20));
    const fts = ftsFor(q, shape);
    if (!fts) return [];
    const filters: string[] = [];
    const args: (string | number)[] = [];
    if (query.collection) (filters.push("f.collection = ?"), args.push(safeName(query.collection)));
    if (query.file) (filters.push("(f.id = ? OR f.path = ? OR f.path LIKE ?)"), args.push(query.file, query.file, `%${query.file}`));
    const rows = this.db
      .query(
        `SELECT u.*, f.id AS fid FROM corpus_fts JOIN corpus_units u ON u.rowid = corpus_fts.rowid JOIN corpus_files f ON f.id = u.file_id
         WHERE corpus_fts MATCH ? ${filters.length ? `AND ${filters.join(" AND ")}` : ""} ORDER BY bm25(corpus_fts) LIMIT 3000`,
      )
      .all(fts, ...args) as Row[];
    const files = new Map<string, CorpusFile>();
    const hits: CorpusHit[] = [];
    for (const r of rows) {
      const file = files.get(r.fid) ?? this.get(r.fid)!;
      files.set(r.fid, file);
      const y = r.year ? Number(r.year) : undefined;
      if (query.from && y && y < query.from) continue;
      if (query.to && y && y > query.to) continue;
      const m = score(q, shape, r, file.meta);
      if (m.score < min) continue;
      hits.push({
        file,
        unit: r.n,
        ...(r.page ? { page: r.page } : {}),
        ...(r.year ? { year: r.year } : {}),
        ...(r.name ? { name: r.name } : {}),
        ...(r.address ? { address: r.address } : {}),
        text: r.text,
        ...(r.row ? { row: JSON.parse(r.row) } : {}),
        score: m.score,
        why: m.why,
      });
    }
    hits.sort((a, b) => b.score - a.score || Number(a.year ?? 0) - Number(b.year ?? 0) || a.unit - b.unit);
    return hits.slice(0, limit);
  }

  stats(): { files: number; units: number; collections: string[] } {
    this.sync();
    const f = this.db.query("SELECT COUNT(*) AS n, COALESCE(SUM(units), 0) AS u FROM corpus_files").get() as Row;
    const c = (this.db.query("SELECT DISTINCT collection FROM corpus_files ORDER BY collection").all() as Row[]).map((r) => r.collection as string);
    return { files: f.n, units: f.u, collections: c };
  }
}

/** The FTS query that finds the candidates: the surname, the street, the distinctive words. */
function ftsFor(q: string, shape: NameShape | "text"): string | null {
  if (shape === "person") {
    const p = parsePerson(q);
    const s = p ? canonicalTokens(p.surname)[0] : undefined;
    return s ? ftsWord(s) : null;
  }
  if (shape === "address") {
    const a = parseAddress(q);
    const street = a ? canonicalTokens(a.name) : [];
    return street.length ? street.map(ftsWord).join(" ") : null;
  }
  const words = canonicalTokens(q).filter((w) => w.length > 1 && !["the", "and", "of", "co", "company", "inc"].includes(w));
  if (!words.length) return null;
  return shape === "text" ? words.map(ftsWord).join(" ") : words.map(ftsWord).join(" OR ");
}

/** How well a unit matches: a table row on its name or address column, a line of text on its words. */
function score(q: string, shape: NameShape | "text", r: Row, meta: CorpusMeta): { score: number; why: string } {
  if (shape === "text") return { score: 1, why: "the words" };
  const field = shape === "address" ? (r.address ?? r.text) : (r.name ?? r.text);
  const m = matchName(q, String(field), shape);
  // In a table, a name found only elsewhere in the row (a note) counts for less.
  if (r.row && m.score < 0.6) {
    const all = matchName(q, String(r.text), shape);
    if (all.score > m.score) return { score: Math.round(all.score * 0.75 * 100) / 100, why: `${all.why} (outside the ${shape === "address" ? "address" : "name"} column)` };
  }
  if (meta.names && meta.names !== "auto" && shape !== "address" && meta.names !== shape) return { score: Math.round(m.score * 0.8 * 100) / 100, why: m.why };
  return m;
}

function toFile(r: Row): CorpusFile {
  const path = String(r.path);
  return {
    id: r.id,
    collection: r.collection,
    path,
    name: basename(path),
    type: r.type,
    size: r.size,
    units: r.units,
    meta: JSON.parse(r.meta),
    described: !!r.described,
    ...(r.columns ? { columns: JSON.parse(r.columns) } : {}),
    indexed: r.indexed,
  };
}

const sidecars = (path: string) => [`${path}.source.json`, `${path}.source.yaml`, `${path}.source.yml`];

function readMeta(path: string): { meta: CorpusMeta; described: boolean } {
  for (const p of sidecars(path)) {
    if (!existsSync(p)) continue;
    try {
      const raw = readFileSync(p, "utf8");
      const v = (p.endsWith(".json") ? JSON.parse(raw) : parseYaml(raw)) as Partial<CorpusMeta>;
      if (v && typeof v === "object") return { meta: cleanMeta({ title: basename(path), ...v }), described: true };
    } catch {}
  }
  return { meta: { title: basename(path).replace(/\.[^.]+$/, "").replace(/[_-]+/g, " ") }, described: false };
}

function cleanMeta(m: Partial<CorpusMeta>): CorpusMeta {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(m)) if (v !== undefined && v !== null && v !== "") out[k] = typeof v === "number" ? String(v) : v;
  return out as unknown as CorpusMeta;
}

/** What a file is on disk, its sidecar's included (a new or changed description reindexes it). */
function signature(path: string): string {
  return [path, ...sidecars(path)].map((p) => (existsSync(p) ? `${statSync(p).mtimeMs}:${statSync(p).size}` : "-")).join("|");
}

const safeName = (s: string) => s.replace(/[^\w.\- ]+/g, "_").replace(/^\.+/, "").trim() || "files";
