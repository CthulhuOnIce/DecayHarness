/**
 * The source library: every source any article has cited, and every source
 * preloaded or fetched, with its saved text where there is one, searchable
 * (SQLite FTS5). Agents search it before the web (decay_sources) and read a
 * source's text from it (decay_source), so research done once is reused.
 *
 * Sources are matched on their URL (normalised) or, without one, their title:
 * the same source cited by ten articles is one entry, used ten times.
 */
import type { Database } from "bun:sqlite";
import { type Bundle, type BundleSource, asBundle, articleOf, citesIn, pageName, sourceResolver } from "../core/bundle";

export type SourceOrigin = "article" | "preload" | "fetch" | "site" | "answer" | "lookup";

export interface LibrarySource {
  id: string;
  title: string;
  kind: string | null;
  author: string | null;
  publisher: string | null;
  published: string | null;
  url: string | null;
  archive_url: string | null;
  repository: string | null;
  call_number: string | null;
  notes: string | null;
  /** Length of the saved text (0: none). */
  textLength: number;
  origin: SourceOrigin;
  tags: string[];
  created: number;
  updated: number;
  /** Articles that cite it. */
  uses: number;
}

export interface LibraryHit {
  source: LibrarySource;
  /** Where the query matched, with [brackets]. */
  snippet: string;
  /** The articles (runs) that cite it, newest first. */
  usedBy: { runId: string; title: string; page: string | null }[];
}

type Row = Record<string, any>;

export function normUrl(url: unknown): string | null {
  const s = String(url ?? "").trim();
  if (!/^https?:\/\//i.test(s)) return null;
  try {
    const u = new URL(s);
    u.hash = "";
    for (const k of [...u.searchParams.keys()]) if (/^(utm_|fbclid|gclid|ref$|mc_)/i.test(k)) u.searchParams.delete(k);
    return `${u.hostname.toLowerCase().replace(/^www\./, "")}${u.pathname.replace(/\/+$/, "")}${u.search}`;
  } catch {
    return s.toLowerCase();
  }
}
export const normTitle = (t: unknown) =>
  String(t ?? "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim();

const str = (v: unknown) => (v === undefined || v === null || v === "" ? null : String(v).trim() || null);

export class Library {
  constructor(private db: Database) {}

  private toSource(r: Row): LibrarySource {
    return {
      id: r.id,
      title: r.title,
      kind: r.kind,
      author: r.author,
      publisher: r.publisher,
      published: r.published,
      url: r.url,
      archive_url: r.archive_url,
      repository: r.repository,
      call_number: r.call_number,
      notes: r.notes,
      textLength: r.text_length ?? (r.text ? String(r.text).length : 0),
      origin: r.origin,
      tags: r.tags ? JSON.parse(r.tags) : [],
      created: r.created,
      updated: r.updated,
      uses: r.uses ?? 0,
    };
  }

  private cols = "l.id, l.title, l.kind, l.author, l.publisher, l.published, l.url, l.archive_url, l.repository, l.call_number, l.notes, length(l.text) AS text_length, l.origin, l.tags, l.created, l.updated, (SELECT COUNT(*) FROM library_uses u WHERE u.source_id = l.id) AS uses";

  find(s: { url?: unknown; title?: unknown }): LibrarySource | undefined {
    const u = normUrl(s.url);
    const r = (u ? this.db.query(`SELECT ${this.cols} FROM library l WHERE url_norm = ?`).get(u) : null) ?? (s.title && !u ? this.db.query(`SELECT ${this.cols} FROM library l WHERE title_norm = ? AND url_norm IS NULL`).get(normTitle(s.title)) : null);
    return r ? this.toSource(r as Row) : undefined;
  }

  get(id: string): LibrarySource | undefined {
    const r = this.db.query(`SELECT ${this.cols} FROM library l WHERE id = ?`).get(id) as Row | null;
    return r ? this.toSource(r) : undefined;
  }

  /** The saved text, a window of it. */
  text(id: string, offset = 0, length = 8000): { text: string; total: number } | undefined {
    const r = this.db.query("SELECT text FROM library WHERE id = ?").get(id) as Row | null;
    if (!r) return undefined;
    const t = String(r.text ?? "");
    return { text: t.slice(offset, offset + length), total: t.length };
  }

  /**
   * Add a source, or fill in the one it matches (by URL, else title). Fields
   * the library lacks are taken; longer text replaces shorter. With `use`,
   * records that an article cites it.
   */
  upsert(src: BundleSource & { text?: string | null; tags?: string[] }, origin: SourceOrigin, use?: { runId: string; page?: string | null }): LibrarySource | undefined {
    const title = str(src.title) ?? str(src.url);
    if (!title) return undefined;
    const now = Date.now();
    const have = this.find({ url: src.url, title });
    const text = str(src.text);
    let id: string;
    if (have) {
      id = have.id;
      const fields: [string, unknown][] = [
        ["kind", src.kind],
        ["author", src.author],
        ["publisher", src.publisher],
        ["published", src.published],
        ["archive_url", src.archive_url],
        ["repository", src.repository],
        ["call_number", src.call_number],
        ["notes", src.notes],
      ];
      for (const [k, v] of fields) if (str(v)) this.db.query(`UPDATE library SET ${k} = COALESCE(${k}, ?) WHERE id = ?`).run(str(v), id);
      // A real title beats a URL used as one.
      if (str(src.title) && have.title === have.url) this.db.query("UPDATE library SET title = ?, title_norm = ? WHERE id = ?").run(str(src.title), normTitle(src.title), id);
      if (text && text.length > have.textLength) this.db.query("UPDATE library SET text = ? WHERE id = ?").run(text, id);
      if (src.tags?.length) this.db.query("UPDATE library SET tags = ? WHERE id = ?").run(JSON.stringify([...new Set([...have.tags, ...src.tags])]), id);
      this.db.query("UPDATE library SET updated = ? WHERE id = ?").run(now, id);
    } else {
      id = newSourceId();
      this.db
        .query(
          `INSERT INTO library (id, title, kind, author, publisher, published, url, url_norm, title_norm, archive_url, repository, call_number, notes, text, origin, tags, created, updated)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          id,
          title,
          str(src.kind)?.toLowerCase() ?? null,
          str(src.author),
          str(src.publisher),
          str(src.published),
          str(src.url),
          normUrl(src.url),
          normTitle(title),
          str(src.archive_url),
          str(src.repository),
          str(src.call_number),
          str(src.notes),
          text,
          origin,
          src.tags?.length ? JSON.stringify(src.tags) : null,
          now,
          now,
        );
    }
    if (use) this.db.query("INSERT INTO library_uses (source_id, run_id, page, ts) VALUES (?, ?, ?, ?) ON CONFLICT DO UPDATE SET page = excluded.page, ts = excluded.ts").run(id, use.runId, use.page ?? null, now);
    return this.get(id);
  }

  /** Every source a bundle cites goes into the library, as used by this run. Returns how many. */
  harvest(input: unknown, runId: string | null, origin: SourceOrigin = "article"): number {
    const b = asBundle(input);
    const sources = (b.sources ?? []).filter((s) => s && typeof s === "object") as BundleSource[];
    const resolve = sourceResolver(sources);
    const pageOf = new Map<BundleSource, string>();
    for (const p of b.pages) {
      for (const c of citesIn(articleOf(p).body)) {
        const s = resolve(c.key);
        if (s && !pageOf.has(s)) pageOf.set(s, pageName(p));
      }
    }
    let n = 0;
    for (const s of sources) {
      if (this.upsert(s, origin, runId ? { runId, page: pageOf.get(s) ?? null } : undefined)) n++;
    }
    return n;
  }

  search(q: string, opts: { limit?: number; kind?: string; origin?: SourceOrigin } = {}): LibraryHit[] {
    // No limit unless one is asked for (SQLite: -1).
    const limit = opts.limit && opts.limit > 0 ? opts.limit : -1;
    const filters: string[] = [];
    const args: (string | number)[] = [];
    if (opts.kind) (filters.push("l.kind = ?"), args.push(opts.kind.toLowerCase()));
    if (opts.origin) (filters.push("l.origin = ?"), args.push(opts.origin));
    const match = ftsQuery(q);
    let rows: Row[];
    if (match) {
      rows = this.db
        .query(
          `SELECT ${this.cols}, snippet(library_fts, -1, '[', ']', '…', 14) AS snip, bm25(library_fts, 10.0, 3.0, 1.0, 2.0, 2.0, 1.0) AS score
           FROM library_fts JOIN library l ON l.rowid = library_fts.rowid
           WHERE library_fts MATCH ? ${filters.length ? `AND ${filters.join(" AND ")}` : ""}
           ORDER BY score LIMIT ?`,
        )
        .all(match, ...args, limit) as Row[];
    } else {
      rows = this.db.query(`SELECT ${this.cols}, NULL AS snip FROM library l ${filters.length ? `WHERE ${filters.join(" AND ")}` : ""} ORDER BY l.updated DESC LIMIT ?`).all(...args, limit) as Row[];
    }
    return rows.map((r) => ({ source: this.toSource(r), snippet: r.snip ?? "", usedBy: this.usedBy(r.id) }));
  }

  usedBy(id: string, limit = 8): LibraryHit["usedBy"] {
    return (
      this.db
        .query("SELECT u.run_id, u.page, r.title FROM library_uses u LEFT JOIN runs r ON r.id = u.run_id WHERE u.source_id = ? ORDER BY u.ts DESC LIMIT ?")
        .all(id, limit) as Row[]
    ).map((r) => ({ runId: r.run_id, title: r.title ?? "(deleted run)", page: r.page }));
  }

  remove(id: string): boolean {
    return this.db.query("DELETE FROM library WHERE id = ?").run(id).changes > 0;
  }

  /** Remove sources by origin (or every source); the articles that cited them keep their own copies. */
  clear(opts: { origin?: SourceOrigin } = {}): number {
    return opts.origin ? this.db.query("DELETE FROM library WHERE origin = ?").run(opts.origin).changes : this.db.query("DELETE FROM library").run().changes;
  }

  stats(): { sources: number; withText: number; textBytes: number; byOrigin: Record<string, number>; byKind: Record<string, number> } {
    const t = this.db.query("SELECT COUNT(*) n, SUM(CASE WHEN length(text) > 0 THEN 1 ELSE 0 END) w, SUM(length(text)) b FROM library").get() as Row;
    const by = (col: string) => Object.fromEntries((this.db.query(`SELECT COALESCE(${col}, 'none') k, COUNT(*) n FROM library GROUP BY ${col}`).all() as Row[]).map((r) => [r.k, r.n]));
    return { sources: t.n ?? 0, withText: t.w ?? 0, textBytes: t.b ?? 0, byOrigin: by("origin"), byKind: by("kind") };
  }

  /** As a bundle source an agent can paste into `sources` (with a short key). */
  asBundleSource(s: LibrarySource): BundleSource {
    const key =
      s.title
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, "-")
        .replace(/^-|-$/g, "")
        .split("-")
        .slice(0, 4)
        .join("-") || s.id;
    const out: BundleSource = { key, title: s.title };
    for (const k of ["kind", "author", "publisher", "published", "url", "archive_url", "repository", "call_number", "notes"] as const) if (s[k]) out[k] = s[k]!;
    return out;
  }
}

/** A user's words as a safe FTS5 query: every word must match, the last as a prefix. */
export function ftsQuery(q: string): string | null {
  const words = q
    .toLowerCase()
    .split(/[^\p{L}\p{N}]+/u)
    .filter((w) => w.length > 0)
    .slice(0, 12);
  if (!words.length) return null;
  return words.map((w, i) => `"${w}"${i === words.length - 1 && w.length > 2 ? "*" : ""}`).join(" ");
}

function newSourceId(): string {
  const t = Date.now().toString(36);
  const r = crypto.getRandomValues(new Uint8Array(5));
  return `src_${t}${Array.from(r, (b) => (b % 36).toString(36)).join("")}`;
}

export type { Bundle };
