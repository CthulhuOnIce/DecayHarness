/**
 * Reading a Decaynet Workbench book zip (or any zip of georeferenced images).
 *
 * A book zip has, for each sheet: `<stem>.alignment.json` (the sheet's corners on the map, lon/lat,
 * for an image of `width × height`; the parts blanked out of it; a sub-map's parent), a world file
 * and `.prj` (Web Mercator), `book.json` (the sheets in order), `index.geojson`, and the scans
 * themselves when the export was asked to include them (sub-maps always are). A plain zip of
 * GeoTIFFs, JPEGs or PNGs with world files and `.prj`s works too.
 */
import { unzipSync } from "fflate";
import sharp, { type Sharp } from "sharp";
import { type Affine, type XY, affineFromCorners, affineFromWorld } from "./geo";
import { decodeJpeg2000, isJpeg2000 } from "./jp2";

export interface SheetSource {
  name: string;
  depicts?: string;
  /** The image size the alignment was made at (masks are in its pixels). */
  workingWidth?: number;
  masks?: XY[][];
  cropOf?: string;
  decode(): Promise<{ pipeline: Sharp; width: number; height: number }>;
  /** The affine for the image as decoded (`w × h` pixels). */
  place(w: number, h: number): Affine;
}

export interface ReadBook {
  kind: "workbench" | "geotiff";
  sheets: SheetSource[];
  skipped: { name: string; why: string }[];
}

interface Alignment {
  file?: string;
  width?: number;
  height?: number;
  depicts?: string | null;
  corners?: XY[];
  aligned?: boolean;
  masks?: XY[][];
  crop_of?: string;
}

const IMAGE = /\.(jp2|j2k|jpx|jpf|tiff?|jpe?g|png|webp|gif)$/i;
const WORLD = /\.(wld|jgw|jpgw|pgw|pngw|tfw|tifw|j2w|jp2w|gfw|wf)$/i;
const RESCAN = "its scan isn't in the zip: export the book again with “Put the scans in the export too” ticked";

const base = (p: string) => p.replace(/\\/g, "/").replace(/.*\//, "");
const stem = (p: string) => base(p).replace(/\.[^.]+$/, "");

export function readZip(bytes: Uint8Array, fileName = "the zip"): ReadBook {
  let entries: Record<string, Uint8Array>;
  try {
    entries = unzipSync(bytes, { filter: (f) => !f.name.endsWith("/") && !f.name.includes("__MACOSX/") && /\.(json|geojson|prj|jp2|j2k|jpx|jpf|tiff?|jpe?g|png|webp|gif|wld|jgw|jpgw|pgw|pngw|tfw|tifw|j2w|jp2w|gfw|wf)$/i.test(f.name) });
  } catch (err) {
    throw new Error(`${fileName} isn't a zip that can be read (${(err as Error).message})`);
  }
  // Folders in the zip don't matter: files are matched by name, as the Workbench does.
  const files = new Map<string, Uint8Array>();
  for (const [k, v] of Object.entries(entries)) files.set(base(k), v);
  const text = (n: string) => new TextDecoder().decode(files.get(n)!);
  const json = <T>(n: string): T | null => {
    try {
      return JSON.parse(text(n)) as T;
    } catch {
      return null;
    }
  };

  const alignments = new Map<string, Alignment>();
  const order: string[] = [];
  const book = files.has("book.json") ? json<{ sheets?: Alignment[] }>("book.json") : null;
  for (const s of book?.sheets ?? []) {
    if (!s.file) continue;
    order.push(s.file);
    if (s.corners) alignments.set(s.file, s);
  }
  for (const n of files.keys()) {
    if (!n.endsWith(".alignment.json")) continue;
    const a = json<Alignment>(n);
    if (!a) continue;
    const file = a.file ?? [...files.keys()].find((f) => IMAGE.test(f) && stem(f) === n.replace(/\.alignment\.json$/, ""));
    if (!file) continue;
    alignments.set(file, { ...alignments.get(file), ...a, file });
    if (!order.includes(file)) order.push(file);
  }
  for (const n of files.keys()) if (IMAGE.test(n) && !order.includes(n)) order.push(n);

  const sheets: SheetSource[] = [];
  const skipped: ReadBook["skipped"] = [];
  for (const name of order) {
    const a = alignments.get(name);
    const img = files.get(name);
    const world = [...files.keys()].find((f) => WORLD.test(f) && stem(f) === stem(name));
    const prj = files.has(`${stem(name)}.prj`) ? text(`${stem(name)}.prj`) : null;
    if (!img) {
      if (a || world) skipped.push({ name, why: RESCAN });
      continue;
    }
    let place: ((w: number, h: number) => Affine) | null = null;
    let why = "";
    if (a?.corners?.length === 4 && a.aligned !== false && a.width && a.height) {
      const m = affineFromCorners(a.corners, a.width, a.height);
      const aw = a.width, ah = a.height;
      // The alignment was made at its working size: the decoded image may be bigger.
      place = (w, h) => [m[0] * (aw / w), m[1] * (ah / h), m[2], m[3] * (aw / w), m[4] * (ah / h), m[5]];
    } else if (world) {
      const nums = text(world).split(/\s+/).filter(Boolean).map(Number);
      const kind = projection(prj, nums);
      if (nums.length < 6 || nums.some((x) => !Number.isFinite(x))) why = `its world file ${world} can't be read`;
      else if (kind === "other") why = `it's in a projection DecayHarness doesn't read (${/PROJCS\["([^"]+)"/.exec(prj ?? "")?.[1] ?? "unknown"}): save it in EPSG:3857 (Web Mercator) or EPSG:4326, for example with QGIS's Raster › Projections › Warp`;
      else place = (w, h) => affineFromWorld(nums.slice(0, 6), w, h, kind === "geographic");
    } else if (a) why = "it hasn't been placed on the map in the Workbench yet";
    else why = "it has no placement: no alignment file and no world file";
    if (!place) {
      skipped.push({ name, why });
      continue;
    }
    sheets.push({
      name,
      ...(a?.depicts ? { depicts: String(a.depicts) } : {}),
      ...(a?.width ? { workingWidth: a.width } : {}),
      ...(a?.masks?.length ? { masks: a.masks } : {}),
      ...(a?.crop_of ? { cropOf: a.crop_of } : {}),
      place,
      decode: () => decode(img, name),
    });
  }
  return { kind: alignments.size || book ? "workbench" : "geotiff", sheets, skipped };
}

async function decode(bytes: Uint8Array, name: string) {
  if (isJpeg2000(bytes)) {
    const d = await decodeJpeg2000(bytes);
    return { pipeline: sharp(d.data, { raw: { width: d.width, height: d.height, channels: d.channels }, limitInputPixels: false }), width: d.width, height: d.height };
  }
  const pipeline = sharp(bytes, { limitInputPixels: false });
  const m = await pipeline.metadata().catch((err) => {
    throw new Error(`${name} couldn't be read as an image (${(err as Error).message})`);
  });
  return { pipeline, width: m.width!, height: m.height! };
}

/** What a .prj says: Web Mercator, degrees, or something else. With none, guessed from the numbers. */
function projection(prj: string | null, world: number[]): "mercator" | "geographic" | "other" {
  if (prj) {
    if (/mercator|3857|900913|3785/i.test(prj)) return "mercator";
    if (/^\s*GEOGCS/i.test(prj) || /4326/.test(prj)) return "geographic";
    return "other";
  }
  return Math.abs(world[4] ?? 0) <= 180 && Math.abs(world[5] ?? 0) <= 90 ? "geographic" : "mercator";
}
