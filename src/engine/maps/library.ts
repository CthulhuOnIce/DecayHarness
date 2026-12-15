/**
 * Your maps: placed maps and aerial photographs that every place lookup crops at the place.
 *
 * Each map is one or more sheets. Each sheet is kept as a tiled JPEG TIFF with the affine that puts
 * its pixels on the ground (Web Mercator metres), its outline, and the parts of it that are blanked
 * out (cut out as sub-maps). A lookup finds every sheet whose outline holds the point and crops it
 * there, north up. Workbench book zips and GeoTIFFs come in through `importZip`; a raster
 * already on disk through `addRaster`.
 */
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import sharp from "sharp";
import { type Affine, type XY, apply, fromMerc, inPolygon, invert, mercScale, outlineOf, pixelSize, rotationOf, toMerc } from "./geo";
import { readZip } from "./workbench";

/** Which lookup it joins: Sanborn maps, historic maps, or aerial photos. */
export type MapKind = "sanborn" | "map" | "aerial";
export const MAP_KINDS: MapKind[] = ["sanborn", "map", "aerial"];

export interface MapMeta {
  title: string;
  /** The year (or years) it shows: "1915", "1978". */
  year?: string;
  kind: MapKind;
  description?: string;
  /** How to cite it. */
  citation?: string;
  license?: string;
}

export interface MapSheet {
  id: string;
  /** The scan's file name. */
  name: string;
  /** What the Workbench says it shows (often its year). */
  depicts?: string;
  /** The tiled image, relative to the library folder. */
  tif: string;
  width: number;
  height: number;
  affine: Affine;
  /** Its outline on the ground, and the parts blanked out of it (Mercator metres). */
  outline: XY[];
  masks?: XY[][];
  /** A sub-map: the sheet it was cut from. */
  cropOf?: string;
}

export interface MapEntry extends MapMeta {
  id: string;
  source: "workbench" | "geotiff" | "county";
  /** The file it came from. */
  file?: string;
  /** The link it was downloaded from (Download again fetches it anew). */
  url?: string;
  added: string;
  /** When its sheets were last replaced (Download again). */
  updated?: string;
  sheets: MapSheet[];
  /** Sheets that couldn't be used, and why. */
  skipped: { name: string; why: string }[];
  /** Lon/lat box round every sheet: [west, south, east, north]. */
  bbox: [number, number, number, number];
}

export interface Crop {
  /** File name under crops/, served at /api/maps/crops/<file>. */
  file: string;
  path: string;
  width: number;
  height: number;
}

const TIFF = { tile: true, tileWidth: 512, tileHeight: 512, compression: "jpeg", quality: 88, pyramid: true } as const;
const MAX_CROP = 1024;
/** Tiles for a big image; a small one is kept whole (a tile can't be bigger than the image). */
const tiffFor = (w: number, h: number) => (w >= 1024 && h >= 1024 ? TIFF : { compression: "jpeg" as const, quality: 88 });

export class MapLibrary {
  private maps: MapEntry[] = [];

  constructor(readonly dir: string) {
    mkdirSync(join(dir, "crops"), { recursive: true });
    const index = join(dir, "index.json");
    if (existsSync(index)) {
      try {
        this.maps = (JSON.parse(readFileSync(index, "utf8")) as { maps: MapEntry[] }).maps ?? [];
      } catch {
        this.maps = [];
      }
    }
  }

  list(): MapEntry[] {
    return this.maps;
  }

  get(id: string): MapEntry | undefined {
    return this.maps.find((m) => m.id === id);
  }

  /** A Workbench book zip, or a zip of georeferenced images (GeoTIFF/JPEG/PNG with world files). */
  /**
   * A zip's sheets as a new map; or, with `replace`, as that map's sheets (a re-export: its id and
   * what you said about it stay, the old sheets go).
   */
  async importZip(
    bytes: Uint8Array,
    fileName: string,
    meta: MapMeta,
    progress: (msg: string) => void = () => {},
    opts: { replace?: string; url?: string } = {},
  ): Promise<MapEntry> {
    const old = opts.replace ? this.get(opts.replace) : undefined;
    if (opts.replace && !old) throw new Error(`no map ${opts.replace}`);
    const book = readZip(bytes, fileName);
    if (!book.sheets.length) {
      const why = book.skipped.map((s) => `${s.name}: ${s.why}`).join("; ");
      throw new Error(`Nothing in ${fileName} can be placed${why ? ` (${why})` : ""}.`);
    }
    const id = old?.id ?? this.newId(meta.title);
    // A replacement's sheets go in a folder of their own, with new ids: crops of the old ones aren't reused.
    const gen = old ? `v${Date.now().toString(36)}` : "";
    const rel = gen ? `${id}/${gen}` : id;
    const folder = join(this.dir, rel);
    mkdirSync(folder, { recursive: true });
    const sheets: MapSheet[] = [];
    const skipped = [...book.skipped];
    try {
      for (const [i, s] of book.sheets.entries()) {
        progress(`Preparing ${s.name} (${i + 1} of ${book.sheets.length})…`);
        try {
          const img = await s.decode();
          const tif = `${rel}/${String(i + 1).padStart(3, "0")}.tif`;
          await img.pipeline.flatten({ background: "#ffffff" }).toColourspace("srgb").tiff(tiffFor(img.width, img.height)).toFile(join(this.dir, tif));
          const affine = s.place(img.width, img.height);
          const scale = s.workingWidth ? img.width / s.workingWidth : 1;
          sheets.push({
            id: `${id}-${gen ? `${gen}-` : ""}${i + 1}`,
            name: s.name,
            ...(s.depicts ? { depicts: s.depicts } : {}),
            tif,
            width: img.width,
            height: img.height,
            affine,
            outline: outlineOf(affine, img.width, img.height),
            ...(s.masks?.length ? { masks: s.masks.map((o) => o.map((p) => apply(affine, [p[0] * scale, p[1] * scale]))) } : {}),
            ...(s.cropOf ? { cropOf: s.cropOf } : {}),
          });
        } catch (err) {
          skipped.push({ name: s.name, why: (err as Error).message });
        }
      }
      if (!sheets.length) throw new Error(`None of the sheets in ${fileName} could be read (${skipped.map((s) => `${s.name}: ${s.why}`).join("; ")}).`);
    } catch (err) {
      rmSync(folder, { recursive: true, force: true });
      throw err;
    }
    if (old) {
      // Everything of the old sheets' goes; what you said about the map stays.
      for (const f of readdirSync(join(this.dir, id))) if (f !== gen) rmSync(join(this.dir, id, f), { recursive: true, force: true });
      Object.assign(old, { source: book.kind, file: fileName, updated: new Date().toISOString(), sheets, skipped, bbox: bboxOf(sheets), ...(opts.url ? { url: opts.url } : {}) });
      this.save();
      return old;
    }
    const entry: MapEntry = { id, ...clean(meta), source: book.kind, file: fileName, ...(opts.url ? { url: opts.url } : {}), added: new Date().toISOString(), sheets, skipped, bbox: bboxOf(sheets) };
    this.maps.push(entry);
    this.save();
    return entry;
  }

  /** A raster already on disk (a converted county aerial) with its placement: moved into the library. */
  async addRaster(path: string, affine: Affine, meta: MapMeta, source: MapEntry["source"], fileName?: string): Promise<MapEntry> {
    const id = this.newId(meta.title);
    mkdirSync(join(this.dir, id), { recursive: true });
    const tif = `${id}/001.tif`;
    renameSync(path, join(this.dir, tif));
    const m = await sharp(join(this.dir, tif), { limitInputPixels: false }).metadata();
    const sheet: MapSheet = { id: `${id}-1`, name: fileName ?? tif, tif, width: m.width!, height: m.height!, affine, outline: outlineOf(affine, m.width!, m.height!) };
    const entry: MapEntry = { id, ...clean(meta), source, file: fileName, added: new Date().toISOString(), sheets: [sheet], skipped: [], bbox: bboxOf([sheet]) };
    this.maps.push(entry);
    this.save();
    return entry;
  }

  update(id: string, meta: Partial<MapMeta>): MapEntry {
    const m = this.get(id);
    if (!m) throw new Error(`no map ${id}`);
    Object.assign(m, clean({ ...m, ...meta }));
    this.save();
    return m;
  }

  remove(id: string): boolean {
    const i = this.maps.findIndex((m) => m.id === id);
    if (i < 0) return false;
    this.maps.splice(i, 1);
    rmSync(join(this.dir, id), { recursive: true, force: true });
    this.save();
    return true;
  }

  /** Every sheet that shows this point (a sheet's blanked-out parts don't: its sub-map does). */
  at(lon: number, lat: number): { map: MapEntry; sheet: MapSheet }[] {
    const p = toMerc([lon, lat]);
    const out: { map: MapEntry; sheet: MapSheet }[] = [];
    for (const map of this.maps) {
      const [w, s, e, n] = map.bbox;
      if (lon < w || lon > e || lat < s || lat > n) continue;
      for (const sheet of map.sheets) {
        if (!inPolygon(p, sheet.outline)) continue;
        if (sheet.masks?.some((o) => inPolygon(p, o))) continue;
        out.push({ map, sheet });
      }
    }
    return out;
  }

  /** The sheet around the point, `radius` metres each way, north up. Cached. */
  async crop(sheet: MapSheet, lon: number, lat: number, radius: number): Promise<Crop | null> {
    const file = `${createHash("sha1").update(`${sheet.id}|${sheet.tif}|${lon.toFixed(6)}|${lat.toFixed(6)}|${radius}`).digest("hex").slice(0, 20)}.jpg`;
    const path = join(this.dir, "crops", file);
    if (existsSync(path)) {
      const m = await sharp(path).metadata();
      return { file, path, width: m.width!, height: m.height! };
    }
    const [px, py] = apply(invert(sheet.affine), toMerc([lon, lat]));
    if (px < 0 || py < 0 || px > sheet.width || py > sheet.height) return null;
    // Half the box, in the sheet's pixels; then enough round it to turn it north up.
    const half = Math.max(8, (radius * mercScale(lat)) / pixelSize(sheet.affine));
    const ext = Math.ceil(half * Math.SQRT2) + 2;
    const left = Math.round(px) - ext;
    const top = Math.round(py) - ext;
    const size = 2 * ext;
    const l = Math.max(0, left);
    const t = Math.max(0, top);
    const r = Math.min(sheet.width, left + size);
    const b = Math.min(sheet.height, top + size);
    if (r - l < 2 || b - t < 2) return null;
    const src = join(this.dir, sheet.tif);
    // Off the sheet's edge is white, so the place stays in the middle.
    let raw = await sharp(src, { limitInputPixels: false })
      .extract({ left: l, top: t, width: r - l, height: b - t })
      .extend({ left: l - left, top: t - top, right: left + size - r, bottom: top + size - b, background: "#ffffff" })
      .raw()
      .toBuffer({ resolveWithObject: true });
    const turn = (rotationOf(sheet.affine) * 180) / Math.PI;
    if (Math.abs(turn) > 0.2) {
      raw = await sharp(raw.data, { raw: raw.info }).rotate(-turn, { background: "#ffffff" }).raw().toBuffer({ resolveWithObject: true });
    }
    // The box itself, from the middle.
    const box = Math.min(Math.round(2 * half), raw.info.width, raw.info.height);
    const out = sharp(raw.data, { raw: raw.info }).extract({ left: Math.floor((raw.info.width - box) / 2), top: Math.floor((raw.info.height - box) / 2), width: box, height: box });
    const side = Math.min(box, MAX_CROP);
    await (side < box ? out.resize(side, side) : out).jpeg({ quality: 85 }).toFile(path);
    return { file, path, width: side, height: side };
  }

  cropPath(file: string): string | null {
    if (!/^[0-9a-f]{20}\.jpg$/.test(file)) return null;
    const p = join(this.dir, "crops", file);
    return existsSync(p) ? p : null;
  }

  private newId(title: string): string {
    const base = title.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 40) || "map";
    let id = base;
    for (let n = 2; this.get(id) || existsSync(join(this.dir, id)); n++) id = `${base}-${n}`;
    return id;
  }

  private save() {
    const tmp = join(this.dir, "index.json.tmp");
    writeFileSync(tmp, JSON.stringify({ maps: this.maps }, null, 1));
    renameSync(tmp, join(this.dir, "index.json"));
  }
}

function clean(m: MapMeta): MapMeta {
  const s = (v?: string) => (v && v.trim() ? v.trim() : undefined);
  const title = s(m.title);
  if (!title) throw new Error("a map needs a title");
  const out: MapMeta = { title, kind: MAP_KINDS.includes(m.kind) ? m.kind : "map" };
  for (const k of ["year", "description", "citation", "license"] as const) {
    const v = s(m[k]);
    if (v) out[k] = v;
  }
  return out;
}

function bboxOf(sheets: MapSheet[]): [number, number, number, number] {
  const pts = sheets.flatMap((s) => s.outline.map(fromMerc));
  const xs = pts.map((p) => p[0]);
  const ys = pts.map((p) => p[1]);
  return [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)];
}
