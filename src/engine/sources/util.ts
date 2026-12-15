import { type BBox, type Pos, metersBetween, padBBox } from "../../core/geo";
import { type LookupContext, type LookupQuery, LookupRefused } from "./types";

export const enc = encodeURIComponent;

/** The place as a box: the footprint padded by `pad` metres, or the point with `pad` (or the radius) around it. */
export function boxAround(q: LookupQuery, pad: number): BBox {
  if (q.bbox) return padBBox(q.bbox, pad);
  const c = needPlace(q);
  return padBBox([c[0], c[1], c[0], c[1]], Math.max(pad, q.radius ?? 0));
}

export function needPlace(q: LookupQuery): Pos {
  if (!q.center) throw new LookupRefused("needs a place: the subject has no footprint or address that could be placed; give lat and lon");
  return q.center;
}

export function needText(q: LookupQuery): string {
  const t = q.q?.trim();
  if (!t) throw new LookupRefused("needs words to search for: give q");
  return t;
}

/** Pixel size for a crop of a box, keeping its shape (longest side `max`). */
export function cropSize(b: BBox, max = 800): [number, number] {
  const w = metersBetween([b[0], b[1]], [b[2], b[1]]);
  const h = metersBetween([b[0], b[1]], [b[0], b[3]]);
  if (!(w > 0 && h > 0)) return [max, max];
  return w >= h ? [max, Math.max(64, Math.round((max * h) / w))] : [Math.max(64, Math.round((max * w) / h)), max];
}

export const stripHtml = (s: unknown) =>
  String(s ?? "")
    .replace(/<[^>]*>/g, " ")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&quot;/g, '"')
    .replace(/&#0?39;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/\s+/g, " ")
    .replace(/\s+([,.;:!?)])/g, "$1")
    .trim();

export const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1).trimEnd()}…` : s);

export const first = (v: unknown): string | undefined => {
  const x = Array.isArray(v) ? v[0] : v;
  return x === undefined || x === null || x === "" ? undefined : String(x);
};

export const yearOf = (s: unknown): number | undefined => {
  const m = /(1[6-9]\d\d|20\d\d)/.exec(String(s ?? ""));
  return m ? Number(m[1]) : undefined;
};

/** Keep items whose year is within from–to (items without a year are kept). */
export function inYears<T extends { date?: string }>(items: T[], q: LookupQuery): T[] {
  return items.filter((it) => {
    const y = yearOf(it.date);
    return y === undefined || ((q.from === undefined || y >= q.from) && (q.to === undefined || y <= q.to));
  });
}

export const isoDate = (ms: unknown): string | undefined => {
  const n = Number(ms);
  // Epoch milliseconds; before 1970 they're negative.
  return ms !== null && ms !== undefined && ms !== "" && Number.isFinite(n) && n !== 0 ? new Date(n).toISOString().slice(0, 10) : undefined;
};

/** An ArcGIS feature layer query, near the place or by a where clause. */
export async function arcgisQuery(
  ctx: LookupContext,
  layer: string,
  opts: { center?: Pos; distance?: number; where?: string; outFields?: string; limit?: number },
): Promise<{ attributes: Record<string, any>; geometry?: { x?: number; y?: number; rings?: number[][][] } }[]> {
  const p = new URLSearchParams({ where: opts.where ?? "1=1", outFields: opts.outFields ?? "*", returnGeometry: "true", outSR: "4326", f: "json" });
  if (opts.center) {
    p.set("geometry", `${opts.center[0]},${opts.center[1]}`);
    p.set("geometryType", "esriGeometryPoint");
    p.set("inSR", "4326");
    p.set("spatialRel", "esriSpatialRelIntersects");
    if (opts.distance) (p.set("distance", String(opts.distance)), p.set("units", "esriSRUnit_Meter"));
  }
  if (opts.limit) p.set("resultRecordCount", String(opts.limit));
  // The service sends a page at a time and says when there's more (with a limit: that one page).
  const out: any[] = [];
  let fetched = 0;
  for (let offset = 0; ; ) {
    if (offset) p.set("resultOffset", String(offset));
    let d: { features?: any[]; exceededTransferLimit?: boolean; error?: { message?: string } };
    try {
      d = await retrying(() => ctx.json(`${layer}/query?${p}`), false, delaysFor(ctx));
    } catch (err) {
      if (!offset) throw err;
      ctx.note?.(stoppedNote(fetched, out.length, err));
      return out;
    }
    if (d.error) throw new Error(d.error.message ?? "the map service refused the query");
    fetched++;
    const page = d.features ?? [];
    out.push(...page);
    if (opts.limit || !d.exceededTransferLimit || !page.length) return out;
    offset += page.length;
  }
}

/**
 * Every page of a source's results, up to `limit` (Infinity: all of them). `fetch` gets page 0, 1, 2…
 * of `size` results each and says whether there are more.
 */
export async function allPages<T>(
  limit: number,
  size: number,
  fetch: (page: number, size: number) => Promise<{ items: T[]; more: boolean; total?: number }>,
  ctx?: Pick<LookupContext, "note" | "patient">,
): Promise<{ items: T[]; pages: number; stopped?: string }> {
  const delays = delaysFor(ctx);
  const n = Math.max(1, Math.min(size, limit));
  /** What came, by the offset of its first result. */
  const got = new Map<number, T[]>();
  const failed: number[] = [];
  let lastErr: unknown;
  let pages = 0;
  const count = () => [...got.values()].reduce((k, v) => k + v.length, 0);

  // The first page: a failure here is the lookup failing.
  const first = await retrying(() => fetch(0, n), false, delays);
  pages++;
  got.set(0, first.items);
  let total = first.total;
  let more = first.more && first.items.length > 0;

  if (more && total !== undefined) {
    // The source says how many: fetch the rest a few at a time (each takes as long alone as together).
    const last = Math.ceil(Math.min(total, limit) / n);
    const todo = Array.from({ length: Math.max(0, last - 1) }, (_, i) => i + 1);
    await pool(todo, PAGE_CONCURRENCY, async (page) => {
      try {
        const r = await retrying(() => fetch(page, n), true, delays);
        pages++;
        got.set(page * n, r.items);
      } catch (err) {
        lastErr = err;
        failed.push(page * n);
      }
    });
  } else {
    // No count: one page after another until the source says there's no more.
    let failedInARow = 0;
    for (let page = 1; more && count() < limit; page++) {
      try {
        // Past the first page, a 404 is the service stumbling (the Library of Congress does, on pages it serves later).
        const r = await retrying(() => fetch(page, n), true, delays);
        pages++;
        failedInARow = 0;
        got.set(page * n, r.items);
        more = r.more && r.items.length > 0;
      } catch (err) {
        lastErr = err;
        failed.push(page * n);
        // Three failures in a row, with no count to go by, is taken as the end.
        if (++failedInARow >= 3) break;
      }
    }
    // The failures after the last page that came were past the end, unless that page said there were more.
    const lastGot = Math.max(...got.keys());
    const lastSaidMore = more;
    for (let i = failed.length - 1; i >= 0; i--) if (failed[i]! > lastGot && !(lastSaidMore && failed[i] === lastGot + n)) failed.splice(i, 1);
  }

  // A page that keeps failing (the Library of Congress fails some pages of 100 every time, but not the same
  // results 20 at a time): fetch what it holds in smaller pages, down to a result at a time.
  const lost: number[] = [];
  const split = async (offset: number, sz: number): Promise<void> => {
    const m = sz % 5 === 0 && sz > 5 ? sz / 5 : sz % 2 === 0 ? sz / 2 : 1;
    if (sz <= 1) {
      lost.push(offset);
      return;
    }
    await pool(Array.from({ length: Math.ceil(sz / m) }, (_, j) => offset + j * m), PAGE_CONCURRENCY, async (off) => {
      if (total !== undefined && off >= total) return;
      try {
        const r = await retrying(() => fetch(off / m, m), true, pageRetryDelays.slice(0, 1));
        pages++;
        got.set(off, r.items);
      } catch (err) {
        lastErr = err;
        await split(off, m);
      }
    });
  };
  // Only when nothing is waiting on it: otherwise the failed pages are named in the note.
  if (ctx?.patient) for (const offset of failed.sort((x, y) => x - y)) await split(offset, n);
  else for (const offset of failed) for (let o = offset; o < offset + n && (total === undefined || o < total); o++) lost.push(o);

  const items = [...got.entries()].sort((x, y) => x[0] - y[0]).flatMap(([, v]) => v).slice(0, limit);
  if (!lost.length) return { items, pages };
  const stopped = `Got ${items.length}${total !== undefined ? ` of ${total}` : ""} results: ${lost.length} result${lost.length === 1 ? "" : "s"} (number${lost.length === 1 ? "" : "s"} ${lost.slice(0, 20).map((o) => o + 1).join(", ")}${lost.length > 20 ? ", …" : ""} in the source's order) couldn't be fetched${ctx?.patient ? ", even one at a time" : ""} (${(lastErr as Error)?.message?.slice(0, 120)}). Run the lookup again to try them; what was fetched comes from the cache.`;
  ctx?.note?.(stopped);
  return { items, pages, stopped };
}

/** How many pages of one search are fetched at once. */
export const PAGE_CONCURRENCY = 4;

/** Run `fn` over `items`, `k` at a time. */
export async function pool<T>(items: T[], k: number, fn: (x: T) => Promise<void>): Promise<void> {
  let i = 0;
  await Promise.all(Array.from({ length: Math.min(k, items.length) }, async () => {
    while (i < items.length) await fn(items[i++]!);
  }));
}

/** How long to wait before each retry of a page that failed (ms), when nothing is waiting on it. */
export const pageRetryDelays: number[] = [3_000, 10_000, 30_000, 60_000];
/** The same while a run waits on the lookup: one quick retry. */
export const quickRetryDelays: number[] = [5_000];
const delaysFor = (ctx?: Pick<LookupContext, "patient">) => (ctx?.patient ? pageRetryDelays : quickRetryDelays);

/** A page, tried again while the service is busy (the Library of Congress often answers 503). */
async function retrying<T>(fn: () => Promise<T>, notFoundToo = false, delays: number[] = pageRetryDelays): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await fn();
    } catch (err) {
      const wait = delays[attempt];
      const msg = (err as Error).message;
      const transient = /HTTP (429|5\d\d)|timed out|timeout|ECONNRESET|socket|fetch failed/i.test(msg) || (notFoundToo && /HTTP 404/.test(msg));
      if (wait === undefined || !transient) throw err;
      // The service said how long to wait (Retry-After): that, up to two minutes.
      const asked = Number(/retry after (\d+) s/i.exec(msg)?.[1]);
      await Bun.sleep(asked > 0 ? Math.max(wait, Math.min(asked * 1000, 120_000)) : wait);
    }
  }
}

const stoppedNote = (pages: number, results: number, err: unknown) =>
  `Stopped after ${pages} page${pages === 1 ? "" : "s"} (${results} results): the next page couldn't be fetched (${(err as Error).message}). Run the lookup again to fetch the rest; the pages already fetched come from the cache.`;

/**
 * A MediaWiki query's pages, all of them: the API sends details (image info, extracts, coordinates)
 * for some pages a request and says to continue for the rest, and continues the search itself after
 * that. Details are always finished; the search goes on while fewer than `want` pages are in.
 */
export async function wikiPages(ctx: LookupContext, url: string, want: number, headers: Record<string, string>): Promise<any[]> {
  const pages = new Map<string, any>();
  let requests = 0;
  let cont: Record<string, string> | undefined = {};
  while (cont) {
    const extra: string = Object.entries(cont).map(([k, v]) => `&${k}=${encodeURIComponent(v)}`).join("");
    let d: { query?: { pages?: Record<string, any> }; continue?: Record<string, string> };
    try {
      d = await retrying(() => ctx.json(url + extra, { headers }), false, delaysFor(ctx));
    } catch (err) {
      if (!pages.size) throw err;
      ctx.note?.(stoppedNote(requests, pages.size, err));
      break;
    }
    requests++;
    for (const [id, p] of Object.entries(d.query?.pages ?? {})) {
      const have = pages.get(id);
      // A page's details arrive in whichever request had room for them.
      pages.set(id, have ? { ...have, ...Object.fromEntries(Object.entries(p).filter(([k, v]) => v !== undefined && have[k] === undefined)) } : p);
    }
    cont = d.continue;
    const details = cont && Object.keys(cont).some((k) => /^(ii|co|pp|ex|pi|cl)continue$/.test(k));
    if (cont && !details && pages.size >= want) break;
  }
  return [...pages.values()];
}

/** A LIKE pattern for an ArcGIS where clause, from a name. */
export const likeName = (s: string) => `%${s.toUpperCase().replace(/'/g, "''").replace(/[%_]/g, " ").trim()}%`;

/** Metres from the place to a feature's point, when both are known. */
export function distFrom(q: LookupQuery, g?: { x?: number; y?: number }): number | undefined {
  if (!q.center || !g || typeof g.x !== "number" || typeof g.y !== "number") return undefined;
  return Math.round(metersBetween(q.center, [g.x, g.y]));
}
