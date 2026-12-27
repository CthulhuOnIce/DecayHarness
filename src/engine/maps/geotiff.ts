/**
 * A GeoTIFF's own placement (its GeoKeys), for maps that carry it inside the
 * file rather than in a world file, such as USGS historical topographic quads.
 * Reads geographic, Web Mercator and Transverse Mercator (UTM, or a custom
 * one centred on the sheet, as the USGS quads use) on NAD27, NAD83 or WGS84,
 * and gives an affine from pixels to Web Mercator fitted across the sheet.
 */
import { closeSync, openSync, readSync } from "node:fs";
import { type Affine, type XY, fitAffine, toMerc } from "./geo";

interface Ellipsoid {
  a: number;
  invF: number;
}
const CLARKE_1866: Ellipsoid = { a: 6378206.4, invF: 294.9786982 };
const GRS80: Ellipsoid = { a: 6378137, invF: 298.257222101 };
const WGS84: Ellipsoid = { a: 6378137, invF: 298.257223563 };

export interface GeoTiffInfo {
  width: number;
  height: number;
  /** Pixel (column, row; corner of the top-left pixel at 0,0) to longitude, latitude (WGS84). */
  toLonLat(px: number, py: number): XY;
  /** What it is in, for messages. */
  projection: string;
}

/** Read the first image's size and placement from the start of a TIFF file. */
export function readGeoTiff(path: string): GeoTiffInfo {
  const fd = openSync(path, "r");
  try {
    const read = (pos: number, len: number) => {
      const b = Buffer.alloc(len);
      readSync(fd, b, 0, len, pos);
      return b;
    };
    const head = read(0, 16);
    const le = head[0] === 0x49;
    if (!(le ? head.readUInt16LE(2) : head.readUInt16BE(2)) || (le ? head.readUInt16LE(2) : head.readUInt16BE(2)) !== 42) throw new Error("not a TIFF (or a BigTIFF, which isn't read)");
    const u16 = (b: Buffer, o: number) => (le ? b.readUInt16LE(o) : b.readUInt16BE(o));
    const u32 = (b: Buffer, o: number) => (le ? b.readUInt32LE(o) : b.readUInt32BE(o));
    const f64 = (b: Buffer, o: number) => (le ? b.readDoubleLE(o) : b.readDoubleBE(o));
    const ifd = u32(head, 4);
    const n = u16(read(ifd, 2), 0);
    const entries = read(ifd + 2, n * 12);
    const SIZE: Record<number, number> = { 1: 1, 2: 1, 3: 2, 4: 4, 5: 8, 11: 4, 12: 8, 16: 8 };
    const tags = new Map<number, (number | string)[]>();
    for (let i = 0; i < n; i++) {
      const e = i * 12;
      const tag = u16(entries, e);
      const type = u16(entries, e + 2);
      const count = u32(entries, e + 4);
      const size = (SIZE[type] ?? 1) * count;
      if (![3, 4, 12, 2].includes(type) || size > 1_000_000) continue;
      const data = size <= 4 ? entries.subarray(e + 8, e + 12) : read(u32(entries, e + 8), size);
      if (type === 2) tags.set(tag, [data.toString("latin1", 0, count)]);
      else tags.set(tag, Array.from({ length: count }, (_, k) => (type === 3 ? u16(data, 2 * k) : type === 4 ? u32(data, 4 * k) : f64(data, 8 * k))));
    }
    const width = Number(tags.get(256)?.[0]);
    const height = Number(tags.get(257)?.[0]);
    if (!width || !height) throw new Error("the TIFF has no image size");
    const scale = tags.get(33550) as number[] | undefined;
    const tie = tags.get(33922) as number[] | undefined;
    const matrix = tags.get(34264) as number[] | undefined;
    if (!(scale && tie) && !matrix) throw new Error("it has no GeoTIFF placement (no tie point and pixel scale)");
    // Pixel to the map's own coordinates.
    const model = (px: number, py: number): XY =>
      matrix ? [matrix[0]! * px + matrix[1]! * py + matrix[3]!, matrix[4]! * px + matrix[5]! * py + matrix[7]!] : [tie![3]! + (px - tie![0]!) * scale![0]!, tie![4]! - (py - tie![1]!) * scale![1]!];
    const keys = geoKeys(tags);
    const proj = projectionOf(keys);
    return { width, height, projection: proj.name, toLonLat: (px, py) => proj.toLonLat(model(px, py)) };
  } finally {
    closeSync(fd);
  }
}

/** The GeoKeys, by id: a number, a number list or a string. */
function geoKeys(tags: Map<number, (number | string)[]>): Map<number, number | string | number[]> {
  const dir = tags.get(34735) as number[] | undefined;
  const doubles = (tags.get(34736) as number[] | undefined) ?? [];
  const ascii = String(tags.get(34737)?.[0] ?? "");
  const out = new Map<number, number | string | number[]>();
  if (!dir) return out;
  for (let i = 4; i + 3 < dir.length && i < 4 + dir[3]! * 4; i += 4) {
    const [id, loc, count, off] = [dir[i]!, dir[i + 1]!, dir[i + 2]!, dir[i + 3]!];
    if (loc === 0) out.set(id, off);
    else if (loc === 34736) out.set(id, count === 1 ? doubles[off]! : doubles.slice(off, off + count));
    else if (loc === 34737) out.set(id, ascii.slice(off, off + count).replace(/\|$/, ""));
  }
  return out;
}

function projectionOf(k: Map<number, number | string | number[]>): { name: string; toLonLat: (p: XY) => XY } {
  const num = (id: number) => (typeof k.get(id) === "number" ? (k.get(id) as number) : undefined);
  const model = num(1024);
  const geog = num(2048);
  const ell: Ellipsoid =
    num(2057) && (num(2059) || num(2058))
      ? { a: num(2057)!, invF: num(2059) ?? num(2057)! / (num(2057)! - num(2058)!) }
      : geog === 4267
        ? CLARKE_1866
        : geog === 4269
          ? GRS80
          : WGS84;
  const nad27 = geog === 4267 || (num(2057) === 6378206.4);
  const datum = (p: XY): XY => (nad27 ? nad27ToWgs84(p) : p);
  if (model === 2) return { name: "geographic", toLonLat: (p) => datum(p) };
  const pcs = num(3072);
  if (pcs === 3857 || pcs === 3785 || pcs === 900913) return { name: "Web Mercator", toLonLat: ([x, y]) => [(x / 6378137) * (180 / Math.PI), (2 * Math.atan(Math.exp(y / 6378137)) - Math.PI / 2) * (180 / Math.PI)] };
  // UTM by EPSG code: NAD27 267zz, NAD83 269zz, WGS84 326zz (north) / 327zz (south).
  if (pcs && pcs !== 32767) {
    const zone = pcs % 100;
    const family = Math.floor(pcs / 100);
    const e = family === 267 ? CLARKE_1866 : family === 269 ? GRS80 : WGS84;
    if ([267, 269, 326, 327].includes(family) && zone >= 1 && zone <= 60) {
      const tm = tmInverse(e, { lon0: -183 + 6 * zone, lat0: 0, k0: 0.9996, fe: 500000, fn: family === 327 ? 10_000_000 : 0 });
      return { name: `UTM zone ${zone}${family === 327 ? "S" : "N"}`, toLonLat: (p) => (family === 267 ? nad27ToWgs84(tm(p)) : tm(p)) };
    }
    throw new Error(`its projection (EPSG:${pcs}) isn't one DecayHarness reads`);
  }
  // A projection described by its parameters: Polyconic (USGS quads) or Transverse Mercator.
  const method = num(3075);
  if (method === 22) {
    const pc = polyconicInverse(ell, { lon0: num(3088) ?? num(3080) ?? 0, lat0: num(3089) ?? num(3081) ?? 0, fe: num(3082) ?? 0, fn: num(3083) ?? 0 });
    return { name: "Polyconic", toLonLat: (p) => datum(pc(p)) };
  }
  if (method !== 1) throw new Error(`its projection method (${method ?? "none"}) isn't one DecayHarness reads; only Polyconic, Transverse Mercator, UTM, geographic and Web Mercator are`);
  const tm = tmInverse(ell, {
    lon0: num(3080) ?? num(3088) ?? 0,
    lat0: num(3081) ?? num(3089) ?? 0,
    k0: num(3092) ?? num(3093) ?? 1,
    fe: num(3082) ?? num(3086) ?? 0,
    fn: num(3083) ?? num(3087) ?? 0,
  });
  return { name: "Transverse Mercator", toLonLat: (p) => datum(tm(p)) };
}

/** Transverse Mercator, easting/northing to longitude/latitude on the same datum (Snyder's series). */
function tmInverse(ell: Ellipsoid, p: { lon0: number; lat0: number; k0: number; fe: number; fn: number }) {
  const f = 1 / ell.invF;
  const e2 = 2 * f - f * f;
  const ep2 = e2 / (1 - e2);
  const rad = Math.PI / 180;
  const M = (phi: number) =>
    ell.a *
    ((1 - e2 / 4 - (3 * e2 * e2) / 64 - (5 * e2 ** 3) / 256) * phi -
      ((3 * e2) / 8 + (3 * e2 * e2) / 32 + (45 * e2 ** 3) / 1024) * Math.sin(2 * phi) +
      ((15 * e2 * e2) / 256 + (45 * e2 ** 3) / 1024) * Math.sin(4 * phi) -
      ((35 * e2 ** 3) / 3072) * Math.sin(6 * phi));
  const M0 = M(p.lat0 * rad);
  const e1 = (1 - Math.sqrt(1 - e2)) / (1 + Math.sqrt(1 - e2));
  return ([E, N]: XY): XY => {
    const x = E - p.fe;
    const mu = (M0 + (N - p.fn) / p.k0) / (ell.a * (1 - e2 / 4 - (3 * e2 * e2) / 64 - (5 * e2 ** 3) / 256));
    const phi1 =
      mu +
      ((3 * e1) / 2 - (27 * e1 ** 3) / 32) * Math.sin(2 * mu) +
      ((21 * e1 * e1) / 16 - (55 * e1 ** 4) / 32) * Math.sin(4 * mu) +
      ((151 * e1 ** 3) / 96) * Math.sin(6 * mu) +
      ((1097 * e1 ** 4) / 512) * Math.sin(8 * mu);
    const s = Math.sin(phi1);
    const c = Math.cos(phi1);
    const t = Math.tan(phi1);
    const C1 = ep2 * c * c;
    const T1 = t * t;
    const N1 = ell.a / Math.sqrt(1 - e2 * s * s);
    const R1 = (ell.a * (1 - e2)) / (1 - e2 * s * s) ** 1.5;
    const D = x / (N1 * p.k0);
    const lat =
      phi1 -
      ((N1 * t) / R1) *
        ((D * D) / 2 - ((5 + 3 * T1 + 10 * C1 - 4 * C1 * C1 - 9 * ep2) * D ** 4) / 24 + ((61 + 90 * T1 + 298 * C1 + 45 * T1 * T1 - 252 * ep2 - 3 * C1 * C1) * D ** 6) / 720);
    const lon = p.lon0 * rad + (D - ((1 + 2 * T1 + C1) * D ** 3) / 6 + ((5 - 2 * C1 + 28 * T1 - 3 * C1 * C1 + 8 * ep2 + 24 * T1 * T1) * D ** 5) / 120) / c;
    return [lon / rad, lat / rad];
  };
}

/** The meridian distance from the equator to latitude phi (radians), in metres. */
function meridian(ell: Ellipsoid, phi: number): number {
  const f = 1 / ell.invF;
  const e2 = 2 * f - f * f;
  return (
    ell.a *
    ((1 - e2 / 4 - (3 * e2 * e2) / 64 - (5 * e2 ** 3) / 256) * phi -
      ((3 * e2) / 8 + (3 * e2 * e2) / 32 + (45 * e2 ** 3) / 1024) * Math.sin(2 * phi) +
      ((15 * e2 * e2) / 256 + (45 * e2 ** 3) / 1024) * Math.sin(4 * phi) -
      ((35 * e2 ** 3) / 3072) * Math.sin(6 * phi))
  );
}

/** American Polyconic: the exact forward formula (Snyder), inverted by Newton's method. */
function polyconicInverse(ell: Ellipsoid, p: { lon0: number; lat0: number; fe: number; fn: number }) {
  const f = 1 / ell.invF;
  const e2 = 2 * f - f * f;
  const rad = Math.PI / 180;
  const lon0 = p.lon0 * rad;
  const M0 = meridian(ell, p.lat0 * rad);
  const forward = (lam: number, phi: number): XY => {
    if (Math.abs(phi) < 1e-12) return [ell.a * (lam - lon0), -M0];
    const E = (lam - lon0) * Math.sin(phi);
    const N = ell.a / Math.sqrt(1 - e2 * Math.sin(phi) ** 2);
    const cot = 1 / Math.tan(phi);
    return [N * cot * Math.sin(E), meridian(ell, phi) - M0 + N * cot * (1 - Math.cos(E))];
  };
  return ([E, N]: XY): XY => {
    const x = E - p.fe;
    const y = N - p.fn;
    let phi = (M0 + y) / ell.a;
    let lam = lon0 + x / (ell.a * Math.max(0.05, Math.cos(phi)));
    const h = 1e-7;
    for (let i = 0; i < 30; i++) {
      const [fx, fy] = forward(lam, phi);
      const dx = x - fx;
      const dy = y - fy;
      if (Math.abs(dx) < 1e-4 && Math.abs(dy) < 1e-4) break;
      const [ax, ay] = forward(lam + h, phi);
      const [bx, by] = forward(lam, phi + h);
      const j11 = (ax - fx) / h, j21 = (ay - fy) / h, j12 = (bx - fx) / h, j22 = (by - fy) / h;
      const det = j11 * j22 - j12 * j21;
      if (!det) break;
      lam += (dx * j22 - dy * j12) / det;
      phi += (dy * j11 - dx * j21) / det;
    }
    return [lam / rad, phi / rad];
  };
}

/** NAD27 to WGS84 by the continental US's mean three-parameter shift (good to a few metres). */
function nad27ToWgs84([lon, lat]: XY): XY {
  const rad = Math.PI / 180;
  const toEcef = (e: Ellipsoid, lo: number, la: number) => {
    const f = 1 / e.invF;
    const e2 = 2 * f - f * f;
    const N = e.a / Math.sqrt(1 - e2 * Math.sin(la) ** 2);
    return [N * Math.cos(la) * Math.cos(lo), N * Math.cos(la) * Math.sin(lo), N * (1 - e2) * Math.sin(la)];
  };
  const [x, y, z] = toEcef(CLARKE_1866, lon * rad, lat * rad);
  const X = x! - 8;
  const Y = y! + 160;
  const Z = z! + 176;
  const f = 1 / WGS84.invF;
  const e2 = 2 * f - f * f;
  const p = Math.hypot(X, Y);
  let la = Math.atan2(Z, p * (1 - e2));
  for (let i = 0; i < 5; i++) {
    const N = WGS84.a / Math.sqrt(1 - e2 * Math.sin(la) ** 2);
    la = Math.atan2(Z + e2 * N * Math.sin(la), p);
  }
  return [Math.atan2(Y, X) / rad, la / rad];
}

/** Pixels to Web Mercator, fitted over a grid across the sheet (the projections differ little over a quad). */
export function placementOf(info: GeoTiffInfo): Affine {
  const from: XY[] = [];
  const to: XY[] = [];
  for (let i = 0; i <= 4; i++)
    for (let j = 0; j <= 4; j++) {
      const px = (info.width * i) / 4;
      const py = (info.height * j) / 4;
      from.push([px, py]);
      to.push(toMerc(info.toLonLat(px, py)));
    }
  return fitAffine(from, to);
}
