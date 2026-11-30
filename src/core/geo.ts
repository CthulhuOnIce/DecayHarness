/** Small geometry helpers for footprints and their surroundings (lon/lat, WGS 84). Browser-safe. */

export type Pos = [number, number];
export type BBox = [number, number, number, number]; // west, south, east, north

type Geom = { type?: string; coordinates?: unknown; geometries?: Geom[]; geometry?: Geom };

/** Every position in a geometry. */
export function positions(g: unknown): Pos[] {
  const out: Pos[] = [];
  const walk = (c: unknown) => {
    if (!Array.isArray(c)) return;
    if (c.length >= 2 && typeof c[0] === "number" && typeof c[1] === "number") out.push([c[0], c[1]]);
    else c.forEach(walk);
  };
  const o = g as Geom;
  if (!o || typeof o !== "object") return out;
  if (o.type === "Feature") return positions(o.geometry);
  if (o.type === "GeometryCollection") return (o.geometries ?? []).flatMap(positions);
  walk(o.coordinates);
  return out;
}

export function bboxOf(geoms: unknown[]): BBox | null {
  const ps = geoms.flatMap(positions);
  if (!ps.length) return null;
  let [w, s, e, n] = [Infinity, Infinity, -Infinity, -Infinity];
  for (const [x, y] of ps) {
    w = Math.min(w, x);
    s = Math.min(s, y);
    e = Math.max(e, x);
    n = Math.max(n, y);
  }
  return [w, s, e, n];
}

/** The middle of a set of geometries (mean of the outer ring for a polygon, else of all positions). */
export function centerOf(geoms: unknown[]): Pos | null {
  const ps = geoms.flatMap((g) => {
    const o = g as Geom;
    if (o?.type === "Polygon" && Array.isArray(o.coordinates)) return positions((o.coordinates as unknown[])[0] ? { type: "LineString", coordinates: (o.coordinates as unknown[])[0] } : o).slice(0, -1);
    return positions(g);
  });
  if (!ps.length) return null;
  return [ps.reduce((a, p) => a + p[0], 0) / ps.length, ps.reduce((a, p) => a + p[1], 0) / ps.length];
}

const R = 6371008.8;
const rad = (d: number) => (d * Math.PI) / 180;

export function metersBetween(a: Pos, b: Pos): number {
  const dLat = rad(b[1] - a[1]);
  const dLon = rad(b[0] - a[0]);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(rad(a[1])) * Math.cos(rad(b[1])) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(h));
}

/** A bbox grown by `m` meters on every side. */
export function padBBox(b: BBox, m: number): BBox {
  const midLat = (b[1] + b[3]) / 2;
  const dLat = m / 111_320;
  const dLon = m / (111_320 * Math.max(0.1, Math.cos(rad(midLat))));
  return [b[0] - dLon, b[1] - dLat, b[2] + dLon, b[3] + dLat];
}

/** Local planar projection around a point, in meters. */
function project(origin: Pos) {
  const k = Math.cos(rad(origin[1]));
  return (p: Pos): Pos => [rad(p[0] - origin[0]) * R * k, rad(p[1] - origin[1]) * R];
}

/** Nearest distance in meters from a point to a geometry (0 inside a polygon). */
export function distanceTo(p: Pos, g: unknown): number {
  const o = g as Geom;
  if (!o || typeof o !== "object") return Infinity;
  if (o.type === "Feature") return distanceTo(p, o.geometry);
  if (o.type === "GeometryCollection") return Math.min(...(o.geometries ?? []).map((x) => distanceTo(p, x)));
  const P = project(p);
  const seg = (a: Pos, b: Pos) => {
    const [ax, ay] = P(a);
    const [bx, by] = P(b);
    const dx = bx - ax;
    const dy = by - ay;
    const t = dx || dy ? Math.max(0, Math.min(1, -(ax * dx + ay * dy) / (dx * dx + dy * dy))) : 0;
    return Math.hypot(ax + t * dx, ay + t * dy);
  };
  const lines = (c: unknown, depth: number): Pos[][] => {
    if (!Array.isArray(c)) return [];
    if (depth === 0) return [c as Pos[]];
    return c.flatMap((x) => lines(x, depth - 1));
  };
  const c = o.coordinates;
  let rings: Pos[][] = [];
  let polys: Pos[][][] = [];
  switch (o.type) {
    case "Point":
      return metersBetween(p, c as Pos);
    case "MultiPoint":
      return Math.min(...(c as Pos[]).map((q) => metersBetween(p, q)));
    case "LineString":
      rings = [c as Pos[]];
      break;
    case "MultiLineString":
      rings = lines(c, 1);
      break;
    case "Polygon":
      polys = [c as Pos[][]];
      rings = c as Pos[][];
      break;
    case "MultiPolygon":
      polys = c as Pos[][][];
      rings = polys.flat();
      break;
    default:
      return Infinity;
  }
  if (polys.some((poly) => inside(p, poly[0] ?? []) && !poly.slice(1).some((hole) => inside(p, hole)))) return 0;
  let best = Infinity;
  for (const r of rings) for (let i = 1; i < r.length; i++) best = Math.min(best, seg(r[i - 1]!, r[i]!));
  return best;
}

function inside(p: Pos, ring: Pos[]): boolean {
  let hit = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const [xi, yi] = ring[i]!;
    const [xj, yj] = ring[j]!;
    if (yi > p[1] !== yj > p[1] && p[0] < ((xj - xi) * (p[1] - yi)) / (yj - yi) + xi) hit = !hit;
  }
  return hit;
}

/** Area of a polygon geometry in square meters (0 for anything else). */
export function areaOf(g: unknown): number {
  const o = g as Geom;
  const ringArea = (ring: Pos[]) => {
    if (ring.length < 3) return 0;
    const P = project(ring[0]!);
    let a = 0;
    for (let i = 0; i < ring.length; i++) {
      const [x1, y1] = P(ring[i]!);
      const [x2, y2] = P(ring[(i + 1) % ring.length]!);
      a += x1 * y2 - x2 * y1;
    }
    return Math.abs(a) / 2;
  };
  if (o?.type === "Polygon") {
    const [outer, ...holes] = o.coordinates as Pos[][];
    return ringArea(outer ?? []) - holes.reduce((n, h) => n + ringArea(h), 0);
  }
  if (o?.type === "MultiPolygon") return (o.coordinates as Pos[][][]).reduce((n, poly) => n + areaOf({ type: "Polygon", coordinates: poly }), 0);
  return 0;
}

/** A compass direction from a to b: N, NE, E… */
export function bearing(a: Pos, b: Pos): string {
  const y = Math.sin(rad(b[0] - a[0])) * Math.cos(rad(b[1]));
  const x = Math.cos(rad(a[1])) * Math.sin(rad(b[1])) - Math.sin(rad(a[1])) * Math.cos(rad(b[1])) * Math.cos(rad(b[0] - a[0]));
  const deg = ((Math.atan2(y, x) * 180) / Math.PI + 360) % 360;
  return ["N", "NE", "E", "SE", "S", "SW", "W", "NW"][Math.round(deg / 45) % 8]!;
}
