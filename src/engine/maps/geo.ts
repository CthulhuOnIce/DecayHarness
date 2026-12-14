/**
 * The geometry of placed maps: where an image's pixels are on the ground.
 * Everything is in Web Mercator metres (EPSG:3857), as the Workbench exports.
 */

export type XY = [number, number];
/** pixel → Mercator metres: X = a·col + b·row + c ; Y = d·col + e·row + f */
export type Affine = [number, number, number, number, number, number];

const R = 6378137;
const MAX_LAT = 85.05112878;

export function toMerc([lon, lat]: XY): XY {
  const φ = (Math.max(-MAX_LAT, Math.min(MAX_LAT, lat)) * Math.PI) / 180;
  return [(lon * Math.PI * R) / 180, R * Math.log(Math.tan(Math.PI / 4 + φ / 2))];
}

export function fromMerc([x, y]: XY): XY {
  return [(x / R) * (180 / Math.PI), (2 * Math.atan(Math.exp(y / R)) - Math.PI / 2) * (180 / Math.PI)];
}

export function apply(m: Affine, [x, y]: XY): XY {
  return [m[0] * x + m[1] * y + m[2], m[3] * x + m[4] * y + m[5]];
}

export function invert(m: Affine): Affine {
  const [a, b, c, d, e, f] = m;
  const det = a * e - b * d;
  if (!det) throw new Error("the map's placement is degenerate");
  return [e / det, -b / det, (b * f - c * e) / det, -d / det, a / det, (c * d - a * f) / det];
}

/** Least-squares affine taking `from` points to `to` points (three or more). */
export function fitAffine(from: XY[], to: XY[]): Affine {
  if (from.length < 3 || from.length !== to.length) throw new Error("an affine needs three or more matching points");
  // Centre both sets so the normal equations stay well conditioned.
  const mean = (p: XY[]) => p.reduce<XY>((s, q) => [s[0] + q[0] / p.length, s[1] + q[1] / p.length], [0, 0]);
  const [fx, fy] = mean(from);
  const [tx, ty] = mean(to);
  let sxx = 0, sxy = 0, syy = 0, sxu = 0, syu = 0, sxv = 0, syv = 0;
  from.forEach(([x0, y0], i) => {
    const x = x0 - fx, y = y0 - fy;
    const u = to[i]![0] - tx, v = to[i]![1] - ty;
    sxx += x * x; sxy += x * y; syy += y * y;
    sxu += x * u; syu += y * u; sxv += x * v; syv += y * v;
  });
  const det = sxx * syy - sxy * sxy;
  if (!det) throw new Error("the points are in a line");
  const a = (sxu * syy - syu * sxy) / det;
  const b = (syu * sxx - sxu * sxy) / det;
  const d = (sxv * syy - syv * sxy) / det;
  const e = (syv * sxx - sxv * sxy) / det;
  return [a, b, tx - a * fx - b * fy, d, e, ty - d * fx - e * fy];
}

/** An image of `w × h` pixels whose corners (TL, TR, BR, BL) are at these lon/lat points. */
export function affineFromCorners(corners: XY[], w: number, h: number): Affine {
  const px: XY[] = [[0, 0], [w, 0], [w, h], [0, h]];
  return fitAffine(px, corners.slice(0, 4).map(toMerc));
}

/**
 * A world file ([A, D, B, E, C, F], pixel centres) as an affine on pixel edges.
 * `geographic`: the world file is in degrees (EPSG:4326), so the result is fitted through its corners in Mercator.
 */
export function affineFromWorld(world: number[], w: number, h: number, geographic = false): Affine {
  const [A, D, B, E, C, F] = world as [number, number, number, number, number, number];
  // The world file's C, F are the centre of the top-left pixel: shift to its corner.
  const m: Affine = [A, B, C - A / 2 - B / 2, D, E, F - D / 2 - E / 2];
  if (!geographic) return m;
  const px: XY[] = [[0, 0], [w, 0], [w, h], [0, h]];
  return fitAffine(px, px.map((p) => toMerc(apply(m, p))));
}

/** The image's outline on the ground, in Mercator metres. */
export function outlineOf(m: Affine, w: number, h: number): XY[] {
  return ([[0, 0], [w, 0], [w, h], [0, h]] as XY[]).map((p) => apply(m, p));
}

export function inPolygon([x, y]: XY, poly: XY[]): boolean {
  let inside = false;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const [xi, yi] = poly[i]!;
    const [xj, yj] = poly[j]!;
    if (yi > y !== yj > y && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}

/** Mercator metres per pixel (the geometric mean of the two axes). */
export function pixelSize(m: Affine): number {
  return Math.sqrt(Math.abs(m[0] * m[4] - m[1] * m[3]));
}

/**
 * How far the image is turned on the map: the angle, counter-clockwise from east, of the direction
 * the image's +x axis points. Zero for a north-up image.
 */
export function rotationOf(m: Affine): number {
  return Math.atan2(m[3], m[0]);
}

/** Mercator metres per metre on the ground at a latitude. */
export const mercScale = (lat: number) => 1 / Math.cos((lat * Math.PI) / 180);
