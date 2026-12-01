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
  const d = await ctx.json<{ features?: any[]; error?: { message?: string } }>(`${layer}/query?${p}`);
  if (d.error) throw new Error(d.error.message ?? "the map service refused the query");
  return d.features ?? [];
}

/** A LIKE pattern for an ArcGIS where clause, from a name. */
export const likeName = (s: string) => `%${s.toUpperCase().replace(/'/g, "''").replace(/[%_]/g, " ").trim()}%`;

/** Metres from the place to a feature's point, when both are known. */
export function distFrom(q: LookupQuery, g?: { x?: number; y?: number }): number | undefined {
  if (!q.center || !g || typeof g.x !== "number" || typeof g.y !== "number") return undefined;
  return Math.round(metersBetween(q.center, [g.x, g.y]));
}
