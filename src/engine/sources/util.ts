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
  opts: { center?: Pos; distance?: number; where?: string; outFields?: string },
): Promise<{ attributes: Record<string, any>; geometry?: { x?: number; y?: number; rings?: number[][][] } }[]> {
  const p = new URLSearchParams({ where: opts.where ?? "1=1", outFields: opts.outFields ?? "*", returnGeometry: "true", outSR: "4326", f: "json" });
  if (opts.center) {
    p.set("geometry", `${opts.center[0]},${opts.center[1]}`);
    p.set("geometryType", "esriGeometryPoint");
    p.set("inSR", "4326");
    p.set("spatialRel", "esriSpatialRelIntersects");
    if (opts.distance) (p.set("distance", String(opts.distance)), p.set("units", "esriSRUnit_Meter"));
  }
  // Every feature: the service sends a page at a time and says when there's more.
  const out: any[] = [];
  let fetched = 0;
  for (let offset = 0; ; ) {
    if (offset) p.set("resultOffset", String(offset));
    let d: { features?: any[]; exceededTransferLimit?: boolean; error?: { message?: string } };
    try {
      d = await retrying(() => ctx.json(`${layer}/query?${p}`));
    } catch (err) {
      if (!offset) throw err;
      ctx.note?.(stoppedNote(fetched, out.length, err));
      return out;
    }
    if (d.error) throw new Error(d.error.message ?? "the map service refused the query");
    fetched++;
    const page = d.features ?? [];
    out.push(...page);
    if (!d.exceededTransferLimit || !page.length) return out;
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
  ctx?: Pick<LookupContext, "note">,
): Promise<{ items: T[]; pages: number; stopped?: string }> {
  const n = Math.max(1, Math.min(size, limit));
  const got = new Map<number, T[]>();
  let total: number | undefined;
  const skipped: number[] = [];
  let failedInARow = 0;
  let lastErr: unknown;
  /** Whether the last page that came said there were more. */
  const more = new Map<number, boolean>();
  const count = () => [...got.values()].reduce((k, v) => k + v.length, 0);
  for (let page = 0; count() < limit; page++) {
    // The source said how many there are: no page past the last.
    if (total !== undefined && page * n >= total) break;
    try {
      // Past the first page, a 404 is the service stumbling (the Library of Congress does, on pages it serves later).
      const r = await retrying(() => fetch(page, n), page > 0);
      failedInARow = 0;
      if (r.total !== undefined) total = r.total;
      got.set(page, r.items);
      more.set(page, r.more && r.items.length > 0);
      if (!r.more || !r.items.length) break;
    } catch (err) {
      // The first page failing is the lookup failing; a later one is skipped, and the pages after it still fetched.
      if (page === 0) throw err;
      lastErr = err;
      skipped.push(page);
      // With no count to go by, three failures in a row is taken as the end.
      if (total === undefined && ++failedInARow >= 3) break;
    }
  }
  // A second pass at the pages that failed, once the service has had a rest.
  const still: number[] = [];
  for (const page of skipped) {
    if (total !== undefined ? page * n >= total : false) continue;
    try {
      const r = await retrying(() => fetch(page, n), true);
      got.set(page, r.items);
    } catch (err) {
      lastErr = err;
      still.push(page);
    }
  }
  // With no count, failures after the last page that came are the end, unless that page said there were more.
  const maxGot = Math.max(...got.keys());
  const between = total !== undefined ? still : still.filter((p) => p < maxGot);
  const unknownEnd = total === undefined && more.get(maxGot) === true && still.some((p) => p > maxGot);
  const missing = between;
  const items = [...got.entries()].sort((x, y) => x[0] - y[0]).flatMap(([, v]) => v).slice(0, limit);
  if (!missing.length && !unknownEnd) return { items, pages: got.size };
  const list = [...missing.map((p) => String(p + 1)), ...(unknownEnd ? [`${maxGot + 2} on`] : [])].join(", ");
  const plural = missing.length + (unknownEnd ? 2 : 0) > 1;
  const stopped = `Got ${items.length}${total !== undefined ? ` of ${total}` : ""} results: page${plural ? "s" : ""} ${list} (${n} results a page) couldn't be fetched after several tries (${(lastErr as Error)?.message?.slice(0, 120)}). Run the lookup again to fetch ${plural ? "them" : "it"}; the pages already fetched come from the cache.`;
  ctx?.note?.(stopped);
  return { items, pages: got.size, stopped };
}

/** How long to wait before each retry of a page that failed (ms). */
export const pageRetryDelays: number[] = [3_000, 10_000, 30_000, 60_000];

/** A page, tried again while the service is busy (the Library of Congress often answers 503). */
async function retrying<T>(fn: () => Promise<T>, notFoundToo = false): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await fn();
    } catch (err) {
      const wait = pageRetryDelays[attempt];
      const msg = (err as Error).message;
      const transient = /HTTP (429|5\d\d)|timed out|timeout|ECONNRESET|socket|fetch failed/i.test(msg) || (notFoundToo && /HTTP 404/.test(msg));
      if (wait === undefined || !transient) throw err;
      await Bun.sleep(wait);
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
      d = await retrying(() => ctx.json(url + extra, { headers }));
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
