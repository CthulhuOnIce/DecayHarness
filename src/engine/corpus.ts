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
 * PolkaDot's output (a folder with document.json and entries.csv: one
 * scanned city directory, every listing parsed, with a crop of each) is read
 * as one edition: its entries and ads are indexed with their name, address,
 * printed page and the directory's year, and each result shows the crop of
 * the listing. Such folders can live under the corpus folder or anywhere,
 * linked by path (`link`), so a PolkaDot run's output is used where it is.
 *
 * A book from the Internet Archive (a folder with ia.json and lines.json.gz, see archive.ts) is
 * read the same way: its OCR read back into listings (directory-text.ts), each with its scan page
 * and its words' boxes, so a result is a crop of the printed listing. A plain text file that reads
 * like a directory (an Archive full text, `_djvu.txt`) is read into listings too, without crops.
 *
 * The index also holds each word as OCR may have misread it (folded: "Srnith" and "Smith" alike)
 * and every word it has seen, so a search also finds a name or street printed a letter off.
 *
 * Kept apart from the source library: a file is your working copy, not a
 * source; nothing goes into an article until a stage saves it or a person
 * cites it from the Research tab.
 */
import type { Database } from "bun:sqlite";
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, extname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { parse as parseYaml } from "yaml";
import { type ColumnMap, guessColumns, readTable, rowNameAddress } from "../core/delimited";
import { type Listing, looksLikeDirectory, parseDirectoryText } from "../core/directory-text";
import { type NameShape, bareBusiness, canonicalTokens, guessShape, matchName, ocrFold, oneSlip, parseAddress, parsePerson } from "../core/names";
import { isArchiveFolder, readArchiveLines } from "./archive";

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
  /** A picture of it (a newspaper clipping's image), shown with each result from it. */
  image?: string;
  /** Which CSV column is the name, address, year, page, note (guessed from the header when absent). */
  columns?: ColumnMap;
  /** What its names are: people, businesses, or either (default auto). */
  names?: "person" | "business" | "auto";
  /** Text files: one unit per line, per paragraph, or per directory listing (default: guessed). */
  units?: "lines" | "paragraphs" | "listings";
  /** An Internet Archive book (its listings have scan crops). */
  archive?: boolean;
  /** Made by PolkaDot (a parsed scan of a directory): its rows have crops. */
  polkadot?: boolean;
}

/** A folder outside the corpus folder that is searched where it is (a PolkaDot output folder, or a folder of them). */
export interface CorpusLink {
  path: string;
  collection: string;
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
  /** In a linked folder (removing it means unlinking the folder). */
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
  /** A picture of the unit (PolkaDot's crop of the listing), its path in the file's folder. */
  image?: string;
  /** The listing can be cropped from its scan page (an Internet Archive book). */
  scan?: number;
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
CREATE TABLE IF NOT EXISTS corpus_vocab (word TEXT PRIMARY KEY) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS corpus_state (key TEXT PRIMARY KEY, value TEXT);
`;
/** Bumped when what the index holds changes: every file is read again. */
const INDEX_VERSION = "3";
/** Folded words go in the index under this prefix ("qxsmlth"), apart from the words as printed. */
const FOLD = "qx";

/** PolkaDot's tables worth searching (businesses.csv and business_index.csv repeat entries.csv). */
const POLKADOT_TABLES = ["entries.csv", "ads.csv"];
/** PolkaDot's columns kept with a row (not its pixel boxes and links). */
const POLKADOT_KEEP = ["section", "kind", "name", "address", "business_address", "residence_address", "occupation", "employer", "phones", "category", "heading", "people", "page", "printed_page", "advertiser", "crop", "text"];
/** Folders never worth walking into. */
const SKIP_DIRS = new Set(["crops", "overlays", "_pages", "node_modules", ".git", "__pycache__", ".venv"]);
const isPolkaDot = (dir: string) => existsSync(join(dir, "document.json")) && existsSync(join(dir, "entries.csv"));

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
    try {
      db.exec("ALTER TABLE corpus_files ADD COLUMN abs TEXT");
    } catch {}
    const v = db.query("SELECT value FROM corpus_state WHERE key = 'version'").get() as Row | null;
    if (v?.value !== INDEX_VERSION) {
      db.exec("UPDATE corpus_files SET sig = ''");
      db.query("INSERT OR REPLACE INTO corpus_state (key, value) VALUES ('version', ?)").run(INDEX_VERSION);
    }
    mkdirSync(dir, { recursive: true });
  }

  // ------------------------------------------------------------ linked folders

  private get linksFile() {
    return join(this.dir, "linked.json");
  }

  /** Folders searched where they are. */
  links(): CorpusLink[] {
    try {
      const v = JSON.parse(readFileSync(this.linksFile, "utf8")) as CorpusLink[];
      return Array.isArray(v) ? v.filter((l) => l && typeof l.path === "string") : [];
    } catch {
      return [];
    }
  }

  /** Search a folder where it is: a PolkaDot output folder, a folder of them, or any folder of CSV and text files. */
  link(path: string, collection?: string): CorpusLink {
    const abs = resolve(path);
    if (!existsSync(abs) || !statSync(abs).isDirectory()) throw new Error(`no folder ${abs}`);
    const links = this.links().filter((l) => l.path !== abs);
    // A linked folder is its own collection (its files' paths start with it).
    const base = safeName(collection || basename(abs));
    const taken = new Set([...links.map((l) => l.collection), ...(existsSync(this.dir) ? readdirSync(this.dir) : [])]);
    let name = base;
    for (let n = 2; taken.has(name); n++) name = `${base}-${n}`;
    const link = { path: abs, collection: name };
    writeFileSync(this.linksFile, `${JSON.stringify([...links, link], null, 2)}\n`);
    this.sync();
    return link;
  }

  /** Stop searching a linked folder (its files are left as they are). */
  unlink(path: string): boolean {
    const abs = resolve(path);
    const links = this.links();
    if (!links.some((l) => l.path === abs)) return false;
    writeFileSync(this.linksFile, `${JSON.stringify(links.filter((l) => l.path !== abs), null, 2)}\n`);
    this.sync();
    return true;
  }

  /** Where a file is on disk. */
  private absPath(f: { path: string; abs?: string | null }): string {
    return f.abs || join(this.dir, f.path);
  }

  /**
   * A picture belonging to a file (PolkaDot's crop of a listing), by its path
   * in the file's folder; null when there is none or the path leaves the folder.
   */
  asset(id: string, path: string): string | null {
    const r = this.db.query("SELECT path, abs FROM corpus_files WHERE id = ?").get(id) as Row | null;
    if (!r || !/\.(png|jpe?g|webp|gif)$/i.test(path) || isAbsolute(path)) return null;
    const root = dirname(this.absPath(r as never));
    const p = resolve(root, path);
    if (!p.startsWith(root + sep) || !existsSync(p)) return null;
    return p;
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
    const r = this.db.query("SELECT path, abs FROM corpus_files WHERE id = ?").get(id) as Row;
    const path = this.absPath(r as never);
    // A PolkaDot edition is described once, for its entries and its ads.
    const { columns: _c, units: _u, polkadot: _p, ...rest } = { ...f.meta, ...meta };
    const folder = f.meta.polkadot || f.meta.archive;
    const sidecar = folder ? join(dirname(path), "source.json") : `${path}.source.json`;
    const { archive: _a, ...kept } = rest as CorpusMeta;
    writeFileSync(sidecar, `${JSON.stringify(cleanMeta(folder ? kept : { ...f.meta, ...meta }), null, 2)}\n`);
    if (folder) this.sync();
    else this.indexFile(path, f.path, f.collection, !!f.linked);
    return this.get(id)!;
  }

  remove(id: string): boolean {
    const f = this.get(id);
    if (!f) return false;
    if (f.linked) throw new Error(`${f.path} is in a linked folder: unlink the folder instead (its files are yours, and are left alone)`);
    const path = join(this.dir, f.path);
    // An Internet Archive book is its folder (its OCR, its description, the scan pages fetched).
    if (f.meta.archive && isArchiveFolder(dirname(path))) rmSync(dirname(path), { recursive: true, force: true });
    else for (const p of [path, ...sidecars(path)]) if (existsSync(p)) rmSync(p);
    this.drop(id);
    return true;
  }

  /** Bring the index in line with the folder: new and changed files indexed, removed ones dropped. */
  sync(): void {
    const seen = new Set<string>();
    const consider = (p: string, rel: string, collection: string, linked: boolean) => {
      seen.add(fileId(rel));
      const have = this.db.query("SELECT sig FROM corpus_files WHERE id = ?").get(fileId(rel)) as Row | null;
      if (!have || have.sig !== signature(p)) this.indexFile(p, rel, collection, linked);
    };
    // rel: the path shown (and the id), "<collection>/…"; collection: the first folder.
    const walk = (dir: string, rel: string, collection: string | null, linked: boolean, depth = 0) => {
      if (!existsSync(dir) || depth > 6) return;
      if (isArchiveFolder(dir)) {
        consider(join(dir, "ia.json"), join(rel, "ia.json"), collection ?? "files", linked);
        return;
      }
      if (isPolkaDot(dir)) {
        for (const t of POLKADOT_TABLES) if (existsSync(join(dir, t))) consider(join(dir, t), join(rel, t), collection ?? "files", linked);
        return;
      }
      let entries: import("node:fs").Dirent[];
      try {
        entries = readdirSync(dir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const e of entries) {
        const p = join(dir, e.name);
        if (e.isDirectory()) {
          if (!SKIP_DIRS.has(e.name) && !e.name.startsWith(".")) walk(p, join(rel, e.name), collection ?? e.name, linked, depth + 1);
        } else if (CORPUS_EXTENSIONS.includes(extname(e.name).toLowerCase()) && !/\.source\.(json|ya?ml)$/i.test(e.name)) {
          consider(p, join(rel, e.name), collection ?? "files", linked);
        }
      }
    };
    walk(this.dir, "", null, false);
    for (const l of this.links()) walk(l.path, l.collection, l.collection, true);
    for (const r of this.db.query("SELECT id FROM corpus_files").all() as Row[]) if (!seen.has(r.id)) this.drop(r.id);
  }

  private drop(id: string) {
    const rowids = this.db.query("SELECT rowid FROM corpus_units WHERE file_id = ?").all(id) as Row[];
    const del = this.db.query("DELETE FROM corpus_fts WHERE rowid = ?");
    for (const r of rowids) del.run(r.rowid);
    this.db.query("DELETE FROM corpus_units WHERE file_id = ?").run(id);
    this.db.query("DELETE FROM corpus_files WHERE id = ?").run(id);
  }

  private indexFile(path: string, rel = relative(this.dir, path), collection?: string, linked = false): void {
    const id = fileId(rel);
    collection ??= rel.includes("/") || rel.includes("\\") ? rel.split(/[\\/]/)[0]! : "files";
    const archive = basename(path) === "ia.json" && isArchiveFolder(dirname(path));
    const text = archive ? "" : readFileSync(path, "utf8");
    const polka = POLKADOT_TABLES.includes(basename(path)) && isPolkaDot(dirname(path));
    const { meta, described } = archive ? readArchiveMeta(dirname(path)) : polka ? readPolkaDotMeta(dirname(path), basename(path)) : readMeta(path);
    const table = [".csv", ".tsv"].includes(extname(path).toLowerCase());
    const units: { page?: string; year?: string; name?: string; address?: string; text: string; row?: Record<string, string> }[] = [];
    let columns: string[] | undefined;
    // A directory's year: what its description says, else its title's, else its file name's ("polk-1925.csv").
    const fileYear = yearOf(meta.published) ?? yearOf(meta.title) ?? yearOf(basename(path)) ?? yearOf(basename(dirname(path)));
    if (fileYear && !meta.published) meta.published = fileYear;
    // A directory's OCR read back into listings: its name, address, printed page, and where it is on the scan.
    const listingUnits = (ls: Listing[]) => {
      for (const l of ls)
        units.push({
          ...(l.name ? { name: l.name } : {}),
          ...(l.address ? { address: l.address } : {}),
          year: fileYear,
          ...(l.page ? { page: l.page } : l.scan !== undefined && archive ? { page: `scan ${l.scan + 1}` } : {}),
          text: l.text,
          row: {
            ...(l.printed !== l.text ? { printed: l.printed } : {}),
            kind: l.kind,
            ...(l.section ? { section: l.section } : {}),
            ...(l.addresses ? { addresses: l.addresses.join("; ") } : {}),
            ...(l.scan !== undefined ? { scan: String(l.scan) } : {}),
            ...(l.boxes?.length ? { lines: [...(l.context ?? []), ...l.lines].join(",") } : {}),
          },
        });
    };
    if (archive) {
      meta.units = "listings";
      listingUnits(parseDirectoryText(readArchiveLines(dirname(path))));
    } else if (!table && !polka && (meta.units === "listings" || (!meta.units && looksLikeDirectory(text)))) {
      meta.units = "listings";
      const lines = text.split(/\r?\n/);
      let scan = 0;
      listingUnits(parseDirectoryText(lines.map((l) => (l.includes("\f") ? (scan++, { text: l.replace(/\f/g, "") }) : { text: l }))));
    } else if (polka) {
      const t = readTable(text);
      columns = t.header;
      meta.columns = { name: "name", address: "address", page: "printed_page", note: "occupation", kind: "kind" };
      for (const r of t.records) {
        if (!r.name && !r.address) continue;
        const row: Record<string, string> = {};
        for (const k of POLKADOT_KEEP) if (r[k] && r[k] !== "False" && r[k] !== "None") row[k] = r[k]!;
        // The listing as printed, then what PolkaDot made of it.
        const parsed = [r.section, r.occupation, r.employer && `employer ${r.employer}`, r.category && `category ${r.category}`, r.phones && `phone ${r.phones}`].filter(Boolean).join("; ");
        units.push({
          name: r.name || undefined,
          address: r.address || r.business_address || r.residence_address || undefined,
          year: fileYear,
          page: r.printed_page || (r.page ? `PDF ${r.page}` : undefined),
          text: `${(r.text || [r.name, r.address].filter(Boolean).join(" ")).replace(/\s+/g, " ").trim()}${parsed ? ` [${parsed}]` : ""}`,
          row,
        });
      }
    } else if (table) {
      const t = readTable(text);
      columns = t.header;
      const cols = { ...guessColumns(t.header), ...meta.columns };
      meta.columns = cols;
      for (const r of t.records) {
        const { name, address } = rowNameAddress(r, cols);
        if (!name && !address) continue;
        units.push({
          name,
          address,
          year: yearOf(cols.year ? r[cols.year] : undefined) ?? fileYear,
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
        if (t) units.push({ text: t, page, year: fileYear });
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
          if (line.trim()) units.push({ text: line.trim(), page, year: fileYear });
        } else if (!line.trim()) flush();
        else para.push(line.trim());
      }
      flush();
    }
    const st = statSync(path);
    this.db.transaction(() => {
      this.drop(id);
      this.db
        .query("INSERT INTO corpus_files (id, collection, path, type, sig, size, meta, described, columns, units, indexed, abs) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)")
        .run(id, collection, rel, table ? "table" : "text", signature(path), archive ? folderSize(dirname(path)) : st.size, JSON.stringify(meta), described ? 1 : 0, columns ? JSON.stringify(columns) : null, units.length, Date.now(), linked ? path : null);
      const ins = this.db.query("INSERT INTO corpus_units (file_id, n, page, year, name, address, text, row) VALUES (?, ?, ?, ?, ?, ?, ?, ?) RETURNING rowid");
      const fts = this.db.query("INSERT INTO corpus_fts (rowid, words) VALUES (?, ?)");
      const vocab = this.db.query("INSERT OR IGNORE INTO corpus_vocab (word) VALUES (?)");
      const words = new Set<string>();
      units.forEach((u, n) => {
        const r = ins.get(id, n, u.page ?? null, u.year ?? null, u.name ?? null, u.address ?? null, u.text, u.row ? JSON.stringify(u.row) : null) as Row;
        // The words in one spelling each, so any printed form finds it; and as OCR may have misread them.
        const toks = canonicalTokens([u.text, u.name, u.address].filter(Boolean).join(" "));
        const folded = new Set<string>();
        for (const t of toks) {
          if (/^[a-z]{3,}$/.test(t)) {
            folded.add(FOLD + ocrFold(t));
            words.add(t);
          } else if (/[a-z]/.test(t) && /\d/.test(t) && t.length >= 3) folded.add(FOLD + ocrFold(t));
        }
        fts.run(r.rowid, [...toks, ...folded].join(" "));
      });
      for (const w of words) vocab.run(w);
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
    const limit = Math.max(1, query.limit ?? 20);
    const fts = ftsFor(q, shape, (w) => this.nearWords(w));
    if (!fts) return [];
    const filters: string[] = [];
    const args: (string | number)[] = [];
    if (query.collection) (filters.push("f.collection = ?"), args.push(safeName(query.collection)));
    if (query.file) (filters.push("(f.id = ? OR f.path = ? OR f.path LIKE ?)"), args.push(query.file, query.file, `%${query.file}`));
    const rows = this.db
      .query(
        `SELECT u.*, f.id AS fid FROM corpus_fts JOIN corpus_units u ON u.rowid = corpus_fts.rowid JOIN corpus_files f ON f.id = u.file_id
         WHERE corpus_fts MATCH ? ${filters.length ? `AND ${filters.join(" AND ")}` : ""} ORDER BY bm25(corpus_fts)`,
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
        ...(r.row && file.meta.polkadot && JSON.parse(r.row).crop ? { image: JSON.parse(r.row).crop as string } : {}),
        ...(r.row && file.meta.archive && JSON.parse(r.row).lines ? { scan: Number(JSON.parse(r.row).scan) } : {}),
        score: m.score,
        why: m.why,
      });
    }
    hits.sort((a, b) => b.score - a.score || Number(a.year ?? 0) - Number(b.year ?? 0) || a.unit - b.unit);
    return hits.slice(0, limit);
  }

  /** Words in the index a letter off `w` ("broadwav" for "broadway"), for searching past OCR's slips. */
  nearWords(w: string): string[] {
    if (w.length < 5 || !/^[a-z]+$/.test(w)) return [];
    const rows = this.db.query("SELECT word FROM corpus_vocab WHERE word >= ? AND word < ? AND length(word) BETWEEN ? AND ?").all(w[0]!, String.fromCharCode(w.charCodeAt(0) + 1), w.length - 1, w.length + 1) as Row[];
    return rows.map((r) => String(r.word)).filter((x) => x !== w && oneSlip(x, w));
  }

  /**
   * Where a listing is on its scan: the book's folder, the scan page, and its words' boxes (in the
   * OCR's pixels), for a crop. Null for a unit that has none.
   */
  listing(id: string, n: number): { dir: string; scan: number; page: [number, number]; boxes: import("../core/directory-text").WordBox[]; text: string } | null {
    const f = this.db.query("SELECT path, abs, meta FROM corpus_files WHERE id = ?").get(id) as Row | null;
    if (!f || !JSON.parse(f.meta).archive) return null;
    const u = this.db.query("SELECT row, text FROM corpus_units WHERE file_id = ? AND n = ?").get(id, n) as Row | null;
    const row = u?.row ? (JSON.parse(u.row) as Record<string, string>) : null;
    if (!row?.lines || row.scan === undefined) return null;
    const dir = dirname(this.absPath(f as never));
    const lines = archiveLines(dir);
    const scan = Number(row.scan);
    const own = row.lines.split(",").map(Number);
    // Its own lines, and a line read with it (its house number) only when on the same scan, close above.
    const top = Math.min(...own.flatMap((k) => (lines[k]?.scan === scan ? (lines[k]?.boxes ?? []).map((b) => b.y0) : [Infinity])));
    const boxes = own
      .filter((k) => lines[k]?.scan === scan)
      .flatMap((k) => lines[k]?.boxes ?? [])
      .filter((b, _, all) => b.y0 >= top - 400 || all.length <= 1);
    const info = JSON.parse(readFileSync(join(dir, "ia.json"), "utf8")) as { pages: [number, number][] };
    return { dir, scan, page: info.pages[scan] ?? [0, 0], boxes, text: String(u!.text) };
  }

  stats(): { files: number; units: number; collections: string[] } {
    this.sync();
    const f = this.db.query("SELECT COUNT(*) AS n, COALESCE(SUM(units), 0) AS u FROM corpus_files").get() as Row;
    const c = (this.db.query("SELECT DISTINCT collection FROM corpus_files ORDER BY collection").all() as Row[]).map((r) => r.collection as string);
    return { files: f.n, units: f.u, collections: c };
  }
}

/**
 * The FTS query that finds the candidates: the surname, the street, the distinctive words, each
 * also as OCR may have misread it (folded) and as the index has it a letter off. Scoring decides.
 */
function ftsFor(q: string, shape: NameShape | "text", near: (w: string) => string[] = () => []): string | null {
  const any = (w: string) => {
    const forms = [ftsWord(w)];
    if (/[a-z]/.test(w) && w.length >= 3) forms.push(ftsWord(FOLD + ocrFold(w)));
    for (const n of near(w)) forms.push(ftsWord(n));
    return forms.length > 1 ? `(${[...new Set(forms)].join(" OR ")})` : forms[0]!;
  };
  if (shape === "person") {
    const p = parsePerson(q);
    const s = p ? canonicalTokens(p.surname)[0] : undefined;
    if (!s) return null;
    // And the names that start the same way, for a surname misread later on ("Smiht", "Smyth"): scored, they become possible matches.
    return /^[a-z]{4,}$/.test(s) ? `${any(s)} OR ${s.slice(0, 2)}*` : any(s);
  }
  if (shape === "address") {
    const a = parseAddress(q);
    const street = a ? canonicalTokens(a.name) : [];
    return street.length ? street.map(any).join(" ") : null;
  }
  const words = canonicalTokens(shape === "business" ? bareBusiness(q) || q : q).filter((w) => w.length > 1 && !["the", "and", "of", "co", "company", "inc"].includes(w));
  if (!words.length) return null;
  return shape === "text" ? words.map(ftsWord).join(" ") : words.map(any).join(" OR ");
}

/** A book's OCR lines, kept in memory for crops (a book is read once). */
const archiveCache = new Map<string, { sig: string; lines: import("../core/directory-text").RawLine[] }>();
function archiveLines(dir: string) {
  const p = join(dir, "lines.json.gz");
  const sig = existsSync(p) ? String(statSync(p).mtimeMs) : "";
  const have = archiveCache.get(dir);
  if (have?.sig === sig) return have.lines;
  const lines = readArchiveLines(dir);
  archiveCache.set(dir, { sig, lines });
  if (archiveCache.size > 4) archiveCache.delete(archiveCache.keys().next().value!);
  return lines;
}

/** What an Internet Archive book is: its source.json (yours to edit), else what the Archive said. */
function readArchiveMeta(dir: string): { meta: CorpusMeta; described: boolean } {
  let info: { title?: string; year?: string; publisher?: string; url?: string; identifier?: string } = {};
  try {
    info = JSON.parse(readFileSync(join(dir, "ia.json"), "utf8"));
  } catch {}
  let meta: Partial<CorpusMeta> = {
    title: info.title || basename(dir),
    kind: "directory",
    ...(info.year ? { published: info.year } : {}),
    ...(info.publisher ? { publisher: info.publisher } : {}),
    ...(info.url ? { url: info.url } : {}),
  };
  let described = false;
  try {
    const v = JSON.parse(readFileSync(join(dir, "source.json"), "utf8")) as Partial<CorpusMeta>;
    if (v && typeof v === "object") {
      meta = { ...meta, ...v };
      described = true;
    }
  } catch {}
  return { meta: cleanMeta({ ...meta, names: "auto", archive: true }), described };
}

function folderSize(dir: string): number {
  let n = 0;
  for (const f of ["ia.json", "lines.json.gz"]) if (existsSync(join(dir, f))) n += statSync(join(dir, f)).size;
  return n;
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
    ...(r.abs ? { linked: true } : {}),
  };
}

/**
 * What a PolkaDot folder is: its source.json/yaml if there is one, else what
 * document.json says (the PDF's name, which usually has the title and year).
 */
function readPolkaDotMeta(dir: string, table: string): { meta: CorpusMeta; described: boolean } {
  let guessed: Partial<CorpusMeta> = {};
  try {
    const doc = JSON.parse(readFileSync(join(dir, "document.json"), "utf8")) as { summary?: { source?: string }; config?: { profile?: string } };
    // "Polk's Gary City Directory 1922.pdf"; the Internet Archive's "gary-city-directory-1922-images_text.pdf".
    let src = doc.summary?.source ? basename(String(doc.summary.source)).replace(/\.pdf$/i, "").replace(/_text$/i, "") : "";
    if (src && !/\s/.test(src)) src = src.replace(/-+/g, " ");
    src = src.replace(/_+/g, " ");
    src = src.replace(/\s*-?\s*images?(\s+\d+)?$/i, "").trim();
    const title = src || basename(dir).replace(/[_-]+/g, " ");
    const year = yearOf(title) ?? yearOf(basename(dir));
    const tel = /telephone|phone book/i.test(title) || String(doc.config?.profile ?? "").startsWith("telephone");
    guessed = {
      title: titleCaseLoose(title),
      kind: "directory",
      ...(year ? { published: year } : {}),
      ...(/\bpolk/i.test(title) ? { publisher: "R. L. Polk & Co." } : {}),
      ...(tel ? { notes: "A telephone directory." } : {}),
    };
  } catch {}
  let described = false;
  for (const p of [join(dir, "source.json"), join(dir, "source.yaml"), join(dir, "source.yml")]) {
    if (!existsSync(p)) continue;
    try {
      const raw = readFileSync(p, "utf8");
      const v = (p.endsWith(".json") ? JSON.parse(raw) : parseYaml(raw)) as Partial<CorpusMeta>;
      if (v && typeof v === "object") {
        guessed = { ...guessed, ...v };
        described = true;
      }
    } catch {}
    break;
  }
  const meta = cleanMeta({ title: basename(dir), ...guessed, names: "auto", polkadot: true } as Partial<CorpusMeta>);
  if (table === "ads.csv") meta.notes = [meta.notes, "Advertisements."].filter(Boolean).join(" ");
  return { meta, described };
}

const titleCaseLoose = (s: string) => (s === s.toLowerCase() ? s.replace(/\b[a-z]/g, (c) => c.toUpperCase()) : s);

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
  const folder = POLKADOT_TABLES.includes(basename(path))
    ? ["document.json", "source.json", "source.yaml", "source.yml"].map((f) => join(dirname(path), f))
    : basename(path) === "ia.json"
      ? ["lines.json.gz", "source.json"].map((f) => join(dirname(path), f))
      : [];
  return [path, ...sidecars(path), ...folder].map((p) => (existsSync(p) ? `${statSync(p).mtimeMs}:${statSync(p).size}` : "-")).join("|");
}

const safeName = (s: string) => s.replace(/[^\w.\- ]+/g, "_").replace(/^\.+/, "").trim() || "files";
