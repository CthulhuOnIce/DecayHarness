/**
 * One persistent cache for everything DecayHarness fetches: the Decaynet
 * site's read-only API (searches, pages, map snapshots, geocoding) and web
 * pages agents read through decay_fetch. Runs share it, so the second
 * article about a street doesn't ask the site again, and a page read once is
 * read from disk after that. Only successful responses are kept.
 */
import type { Database } from "bun:sqlite";

export const CACHE_KINDS = ["site", "web"] as const;
export type CacheKind = (typeof CACHE_KINDS)[number];

/** Hours an entry stays fresh, by kind (0: don't cache). */
export const DEFAULT_TTL_HOURS: Record<CacheKind, number> = { site: 6, web: 24 * 30 };
const MAX_BODY = 5_000_000;

export interface CachedResponse {
  url: string;
  status: number;
  contentType: string | null;
  body: string;
  fromCache: boolean;
  fetched: number;
  /** Seconds the service asked to wait before trying again (Retry-After), on an error. */
  retryAfter?: number;
}

export interface CacheStats {
  kind: CacheKind;
  entries: number;
  bytes: number;
  hits: number;
  oldest: number | null;
  newest: number | null;
  ttlHours: number;
}

export interface CacheEntry {
  url: string;
  kind: CacheKind;
  status: number;
  contentType: string | null;
  bytes: number;
  fetched: number;
  hits: number;
}

export class HttpCache {
  constructor(
    private db: Database,
    private http: () => typeof fetch,
    private ttl: () => Partial<Record<CacheKind, number>>,
  ) {}

  ttlHours(kind: CacheKind): number {
    const t = this.ttl()[kind];
    return t === undefined || t === null || !Number.isFinite(t) || t < 0 ? DEFAULT_TTL_HOURS[kind] : t;
  }

  /**
   * `cacheUrl`: what the entry is kept (and listed) under, when the URL holds
   * something that mustn't be stored, such as an API key.
   */
  async get(url: string, kind: CacheKind, opts: { refresh?: boolean; timeoutMs?: number; headers?: Record<string, string>; cacheUrl?: string } = {}): Promise<CachedResponse> {
    const shown = opts.cacheUrl ?? url;
    const key = `${kind}|${shown}`;
    const ttl = this.ttlHours(kind) * 3_600_000;
    if (!opts.refresh && ttl > 0) {
      const row = this.db.query("SELECT * FROM cache WHERE key = ?").get(key) as Record<string, any> | null;
      if (row && Date.now() - row.fetched < ttl) {
        this.db.query("UPDATE cache SET hits = hits + 1 WHERE key = ?").run(key);
        return { url: shown, status: row.status, contentType: row.content_type, body: row.body, fromCache: true, fetched: row.fetched };
      }
    }
    const res = await this.http()(url, { signal: AbortSignal.timeout(opts.timeoutMs ?? 25_000), headers: { "user-agent": "DecayHarness (research agent; read-only)", ...opts.headers } });
    const body = await res.text();
    const ra = Number(res.headers.get("retry-after"));
    const out: CachedResponse = { url: shown, status: res.status, contentType: res.headers.get("content-type"), body, fromCache: false, fetched: Date.now(), ...(!res.ok && ra > 0 ? { retryAfter: ra } : {}) };
    if (res.ok && ttl > 0 && body.length <= MAX_BODY) {
      this.db
        .query(
          `INSERT INTO cache (key, kind, url, status, content_type, body, bytes, fetched, hits) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0)
           ON CONFLICT(key) DO UPDATE SET status = excluded.status, content_type = excluded.content_type, body = excluded.body, bytes = excluded.bytes, fetched = excluded.fetched`,
        )
        .run(key, kind, shown, res.status, out.contentType, body, body.length, out.fetched);
    }
    return out;
  }

  /** What's cached for a URL, however old, without going to the network. */
  peek(url: string, kind: CacheKind): CachedResponse | null {
    const row = this.db.query("SELECT * FROM cache WHERE key = ?").get(`${kind}|${url}`) as Record<string, any> | null;
    return row ? { url, status: row.status, contentType: row.content_type, body: row.body, fromCache: true, fetched: row.fetched } : null;
  }

  /** A fetch() that answers from the cache: hand it to code that expects fetch. */
  fetcher(kind: CacheKind): typeof fetch {
    return (async (input: string | URL | Request) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      const r = await this.get(url, kind);
      return new Response(r.body, { status: r.status, headers: r.contentType ? { "content-type": r.contentType } : {} });
    }) as typeof fetch;
  }

  stats(): CacheStats[] {
    const rows = this.db.query("SELECT kind, COUNT(*) AS n, SUM(bytes) AS b, SUM(hits) AS h, MIN(fetched) AS o, MAX(fetched) AS w FROM cache GROUP BY kind").all() as Record<string, any>[];
    return CACHE_KINDS.map((kind) => {
      const r = rows.find((x) => x.kind === kind);
      return { kind, entries: r?.n ?? 0, bytes: r?.b ?? 0, hits: r?.h ?? 0, oldest: r?.o ?? null, newest: r?.w ?? null, ttlHours: this.ttlHours(kind) };
    });
  }

  list(opts: { kind?: CacheKind; q?: string; limit?: number } = {}): CacheEntry[] {
    const where: string[] = [];
    const args: (string | number)[] = [];
    if (opts.kind) (where.push("kind = ?"), args.push(opts.kind));
    if (opts.q) (where.push("url LIKE ?"), args.push(`%${opts.q}%`));
    args.push(Math.min(opts.limit ?? 100, 1000));
    return (this.db.query(`SELECT url, kind, status, content_type, bytes, fetched, hits FROM cache ${where.length ? `WHERE ${where.join(" AND ")}` : ""} ORDER BY fetched DESC LIMIT ?`).all(...args) as Record<string, any>[]).map((r) => ({
      url: r.url,
      kind: r.kind,
      status: r.status,
      contentType: r.content_type,
      bytes: r.bytes,
      fetched: r.fetched,
      hits: r.hits,
    }));
  }

  /** Drop entries: of a kind, older than some hours, matching a URL (substring), or all. Returns how many. */
  clear(opts: { kind?: CacheKind; olderThanHours?: number; url?: string; expired?: boolean } = {}): number {
    const where: string[] = [];
    const args: (string | number)[] = [];
    if (opts.kind) (where.push("kind = ?"), args.push(opts.kind));
    if (opts.olderThanHours !== undefined) (where.push("fetched < ?"), args.push(Date.now() - opts.olderThanHours * 3_600_000));
    if (opts.url) (where.push("url LIKE ?"), args.push(`%${opts.url}%`));
    if (opts.expired) {
      const parts = CACHE_KINDS.map((k) => `(kind = '${k}' AND fetched < ${Date.now() - this.ttlHours(k) * 3_600_000})`);
      where.push(`(${parts.join(" OR ")})`);
    }
    const r = this.db.query(`DELETE FROM cache ${where.length ? `WHERE ${where.join(" AND ")}` : ""}`).run(...args);
    return r.changes;
  }
}
