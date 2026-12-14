/** A Decaynet Workbench book zip built in the test: a turned sheet with marks at known places, and a sub-map. */
import { zipSync } from "fflate";
import sharp from "sharp";
import { type XY, apply, fromMerc, invert, mercScale, toMerc } from "../src/engine/maps/geo";

export const CENTRE: XY = [-87.3372, 41.601];
/** Ground metres per pixel, and how far the sheet is turned on the map (counter-clockwise). */
const RES = 0.5;
const TURN = (30 * Math.PI) / 180;
export const W = 800;
export const H = 600;

/** The sheet's affine (pixels → Mercator metres): turned 30°, 0.5 m a pixel, its middle at CENTRE. */
export function sheetAffine(): [number, number, number, number, number, number] {
  const s = RES * mercScale(CENTRE[1]);
  const [X0, Y0] = toMerc(CENTRE);
  const c = Math.cos(TURN), n = Math.sin(TURN);
  // [X, Y] = origin + s·R(turn)·[x, −y]
  const a = s * c, b = s * n, d = s * n, e = -s * c;
  return [a, b, X0 - a * (W / 2) - b * (H / 2), d, e, Y0 - d * (W / 2) - e * (H / 2)];
}

export const lonLatOf = (px: XY): XY => fromMerc(apply(sheetAffine(), px));
export const pixelOf = (ll: XY): XY => apply(invert(sheetAffine()), toMerc(ll));

/** Where the red mark is, the blue one 20 m north of it on the ground, and the masked-out part's middle. */
export const RED_PX: XY = [500, 200];
export const RED = lonLatOf(RED_PX);
export const BLUE = fromMerc([toMerc(RED)[0], toMerc(RED)[1] + 20 * mercScale(RED[1])]);
export const MASK_PX: XY[] = [[100, 400], [220, 400], [220, 520], [100, 520]];
export const MASKED = lonLatOf([160, 460]);

const square = async (colour: string, size = 16) => sharp({ create: { width: size, height: size, channels: 3, background: colour } }).png().toBuffer();

export async function sheetPng(): Promise<Buffer> {
  const blue = pixelOf(BLUE);
  return sharp({ create: { width: W, height: H, channels: 3, background: "#ffffff" } })
    .composite([
      { input: await square("#ff0000"), left: RED_PX[0] - 8, top: RED_PX[1] - 8 },
      { input: await square("#0000ff"), left: Math.round(blue[0]) - 8, top: Math.round(blue[1]) - 8 },
    ])
    .png()
    .toBuffer();
}

/** The book: sheet-1.png (aligned, with a part blanked out) and its sub-map sub-1.png (green) where that part was. */
export async function workbenchZip(opts: { withScans?: boolean } = {}): Promise<Uint8Array> {
  const enc = (o: unknown) => new TextEncoder().encode(JSON.stringify(o));
  // The alignment is made at half size, as the Workbench does for a big scan.
  const corners = ([[0, 0], [W, 0], [W, H], [0, H]] as XY[]).map(lonLatOf);
  const half = (o: XY[]) => o.map(([x, y]) => [x / 2, y / 2]);
  const sheet = { decaynet_alignment: 1, file: "sheet-1.png", width: W / 2, height: H / 2, full_width: W, full_height: H, depicts: "1915", corners, pins: [], aligned: true, masks: [half(MASK_PX)] };
  const sub = { decaynet_alignment: 1, file: "sub-1.png", width: 120, height: 120, full_width: 120, full_height: 120, depicts: "1915", corners: MASK_PX.map(lonLatOf), pins: [], aligned: true, crop_of: "sheet-1.png", crop: [100, 400, 120, 120] };
  const files: Record<string, Uint8Array> = {
    "sheet-1.alignment.json": enc(sheet),
    "sub-1.alignment.json": enc(sub),
    "book.json": enc({ decaynet_book: 1, crs: "EPSG:3857", sheets: [sheet, sub] }),
    "sub-1.png": new Uint8Array(await sharp({ create: { width: 120, height: 120, channels: 3, background: "#00c000" } }).png().toBuffer()),
  };
  if (opts.withScans !== false) files["sheet-1.png"] = new Uint8Array(await sheetPng());
  return zipSync(files);
}

/**
 * A stand-in for QGIS's GDAL: gdalinfo lists formats (with ECW, or without), gdalwarp logs its
 * arguments, prints progress as GDAL does and writes a small grey GeoTIFF round CENTRE with a world file.
 */
export function fakeGdal(dir: string, opts: { ecw?: boolean } = {}): string {
  const { mkdirSync, writeFileSync, chmodSync } = require("node:fs") as typeof import("node:fs");
  const { join } = require("node:path") as typeof import("node:path");
  mkdirSync(dir, { recursive: true });
  const sharpPath = require.resolve("sharp");
  const [X0, Y0] = toMerc(CENTRE);
  writeFileSync(join(dir, "gdalinfo"), `#!${process.execPath}\nif (process.argv.includes("--version")) console.log("GDAL 3.10.0, released 2025/01/01");\nelse console.log("Supported Formats:\\n  GTiff -raster- (rw+vs): GeoTIFF\\n${opts.ecw === false ? "" : "  ECW -raster- (rov): ERDAS Compressed Wavelets (SDK 5.5)\\n"}");\n`);
  writeFileSync(
    join(dir, "gdalwarp"),
    `#!${process.execPath}
const sharp = (await import(${JSON.stringify(sharpPath)})).default;
const args = process.argv.slice(2);
require("node:fs").writeFileSync(${JSON.stringify(join(dir, "gdalwarp.args"))}, JSON.stringify(args));
const out = args.at(-1);
process.stdout.write("0...10...20...30...40...50...60...70...80...90...100 - done.\\n");
await sharp({ create: { width: 400, height: 400, channels: 3, background: "#808080" } }).tiff({ compression: "jpeg" }).toFile(out);
require("node:fs").writeFileSync(out.replace(/\\.tif$/, ".tfw"), [1, 0, 0, -1, ${X0} - 200 + 0.5, ${Y0} + 200 - 0.5].join("\\n"));
`,
  );
  chmodSync(join(dir, "gdalinfo"), 0o755);
  chmodSync(join(dir, "gdalwarp"), 0o755);
  return dir;
}
