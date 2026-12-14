/**
 * County aerial photographs that are only offered as downloads (one ECW file in a zip), converted
 * once with GDAL into the map library, where the aerial photos lookup crops them like any other.
 *
 * ECW can only be read with its maker's SDK. GDAL has it when it comes with QGIS (Windows and macOS
 * installers, OSGeo4W). Without it, the job says how to convert the file in QGIS; the GeoTIFF that
 * makes can then be added through Your maps as an aerial.
 */
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { delimiter, join } from "node:path";
import sharp from "sharp";
import { download, mb } from "./download";
import { affineFromWorld } from "./geo";
import type { MapEntry, MapLibrary } from "./library";

export interface CountyAerial {
  key: string;
  county: string;
  state: string;
  year: string;
  /** ArcGIS Online item id: the zip is its data. */
  item: string;
  /** The zip's size, in bytes. */
  size: number;
  /** The ECW's path inside the zip. */
  ecw: string;
}

/** What Lake County, Indiana, offers on its GIS hub (lakecountyhub-lakeingispro.hub.arcgis.com). */
export const COUNTY_AERIALS: CountyAerial[] = [
  { key: "lake-in-1978", county: "Lake", state: "Indiana", year: "1978", item: "b76fae64bf2643b58eda7bae795b14a9", size: 725_447_046, ecw: "1978/LakeIN-1978.ecw" },
  { key: "lake-in-1980", county: "Lake", state: "Indiana", year: "1980", item: "9c08241f659145b598d761f57a663287", size: 641_228_392, ecw: "1980/LakeIN-1980.ecw" },
  { key: "lake-in-1998", county: "Lake", state: "Indiana", year: "1998", item: "4dd2a7ef013f429588dbc1ee64b14702", size: 9_170_704_711, ecw: "1998/LakeCountyIN.ecw" },
];

const itemUrl = (a: CountyAerial) => `https://www.arcgis.com/sharing/rest/content/items/${a.item}/data`;

export const QGIS_STEPS =
  "Your GDAL can't read ECW (or there's no GDAL). Convert it in QGIS instead: unzip the download, open the .ecw (Layer › Add Layer › Add Raster Layer), " +
  "then Raster › Projections › Warp (Reproject) with target CRS EPSG:3857, output as GeoTIFF; or, in the OSGeo4W shell or a terminal with QGIS's GDAL, run: " +
  "gdalwarp -t_srs EPSG:3857 -co TILED=YES -co COMPRESS=JPEG -co BIGTIFF=IF_SAFER -co TFW=YES <file>.ecw out.tif. " +
  "Then zip out.tif with out.tfw and add it in Your maps as an aerial photo.";

export interface Gdal {
  /** The folder gdalwarp and gdalinfo are in ("" when they're on PATH). */
  dir: string | null;
  ecw: boolean;
  version?: string;
  why?: string;
}

/** GDAL: DECAYHARNESS_GDAL, then PATH, then QGIS's usual installs. It must read ECW. */
export async function findGdal(env: NodeJS.ProcessEnv = process.env): Promise<Gdal> {
  const dirs: string[] = [];
  if (env.DECAYHARNESS_GDAL) dirs.push(env.DECAYHARNESS_GDAL);
  dirs.push("");
  const globDirs = (root: string, match: RegExp, sub: string[]) => {
    try {
      for (const d of readdirSync(root).filter((n) => match.test(n)).sort().reverse()) for (const s of sub) dirs.push(join(root, d, s));
    } catch {}
  };
  globDirs("C:\\Program Files", /^QGIS/i, ["bin"]);
  dirs.push("C:\\OSGeo4W\\bin", "C:\\OSGeo4W64\\bin");
  globDirs("/Applications", /^QGIS.*\.app$/i, ["Contents/MacOS/bin", "Contents/MacOS"]);
  let found: Gdal | null = null;
  for (const dir of dirs) {
    const exe = dir ? join(dir, process.platform === "win32" ? "gdalinfo.exe" : "gdalinfo") : "gdalinfo";
    if (dir && !existsSync(exe)) continue;
    const formats = await run(exe, ["--formats"], { PATH: [dir, env.PATH].filter(Boolean).join(delimiter) }).catch(() => null);
    if (formats === null) continue;
    const version = (await run(exe, ["--version"], {}).catch(() => "")).trim();
    const g: Gdal = { dir, ecw: /\bECW\b/.test(formats), ...(version ? { version } : {}) };
    if (g.ecw) return g;
    found ??= { ...g, why: `${version || "GDAL"} can't read ECW` };
  }
  return found ?? { dir: null, ecw: false, why: "no GDAL found (it comes with QGIS)" };
}

export interface CountyJob {
  key: string;
  state: "downloading" | "converting" | "adding" | "done" | "failed";
  /** 0–1 within the current state. */
  progress: number;
  message: string;
  mapId?: string;
}

/** The county aerial jobs: one at a time per aerial; progress reported as it goes. */
export class CountyAerials {
  readonly jobs = new Map<string, CountyJob>();

  constructor(
    private library: MapLibrary,
    private dir: string,
    private onChange: (job: CountyJob) => void = () => {},
    private fetchFn: typeof fetch = fetch,
    private env: NodeJS.ProcessEnv = process.env,
  ) {}

  list() {
    return COUNTY_AERIALS.map((a) => ({ ...a, job: this.jobs.get(a.key) ?? null, added: this.library.list().find((m) => m.source === "county" && m.file === a.key)?.id ?? null }));
  }

  /** Download, convert and add. Resolves when the job ends (the API doesn't wait for it). */
  async add(key: string): Promise<MapEntry> {
    const a = COUNTY_AERIALS.find((x) => x.key === key);
    if (!a) throw new Error(`no county aerial ${key}`);
    const busy = this.jobs.get(key);
    if (busy && !["done", "failed"].includes(busy.state)) throw new Error(`${a.county} County ${a.year} is already being added`);
    const set = (patch: Partial<CountyJob>) => {
      const job = { ...(this.jobs.get(key) ?? { key, state: "downloading", progress: 0, message: "" }), ...patch } as CountyJob;
      this.jobs.set(key, job);
      this.onChange(job);
    };
    set({ state: "downloading", progress: 0, message: "Looking for GDAL…", mapId: undefined });
    try {
      const gdal = await findGdal(this.env);
      if (!gdal.ecw) throw new Error(`${gdal.why}. ${QGIS_STEPS}`);
      mkdirSync(this.dir, { recursive: true });
      const zip = join(this.dir, `${key}.zip`);
      await download(this.fetchFn, itemUrl(a), zip, { size: a.size, zip: true, progress: (p, got) => set({ progress: p, message: `Downloading ${a.county} County's ${a.year} aerials (${mb(got)} of ${mb(a.size)})…` }) });
      const out = join(this.dir, `${key}.tif`);
      rmSync(out, { force: true });
      set({ state: "converting", progress: 0, message: "Converting with GDAL (Web Mercator, tiled JPEG)…" });
      const exe = gdal.dir ? join(gdal.dir, process.platform === "win32" ? "gdalwarp.exe" : "gdalwarp") : "gdalwarp";
      const args = ["-t_srs", "EPSG:3857", "-r", "bilinear", "-multi", "-wo", "NUM_THREADS=ALL_CPUS", "-of", "GTiff", "-co", "TILED=YES", "-co", "COMPRESS=JPEG", "-co", "JPEG_QUALITY=85", "-co", "BIGTIFF=IF_SAFER", "-co", "TFW=YES", `/vsizip/${zip}/${a.ecw}`, out];
      await run(exe, args, { PATH: [gdal.dir, this.env.PATH].filter(Boolean).join(delimiter) }, (chunk) => {
        // gdalwarp prints 0...10...20... as it goes
        const pct = [...chunk.matchAll(/(\d{1,3})(?=\.|\s-\s)/g)].map((m) => Number(m[1])).filter((n) => n <= 100).at(-1);
        if (pct !== undefined) set({ progress: pct / 100, message: `Converting with GDAL… ${pct}%` });
      });
      set({ state: "adding", progress: 0, message: "Adding to Your maps…" });
      const tfw = out.replace(/\.tif$/, ".tfw");
      const world = readFileSync(tfw, "utf8").split(/\s+/).filter(Boolean).map(Number);
      const m = await sharp(out, { limitInputPixels: false }).metadata();
      const entry = await this.library.addRaster(
        out,
        affineFromWorld(world, m.width!, m.height!),
        {
          title: `${a.county} County aerial photographs, ${a.year}`,
          year: a.year,
          kind: "aerial",
          description: `${a.county} County, ${a.state}: the ${a.year} countywide aerial photography, from the county's GIS hub.`,
          citation: `${a.county} County, ${a.state}, ${a.year} aerial photography. ${a.county} County Surveyor's Office (${a.county} County GIS).`,
          license: `Attribution to the ${a.county} County Surveyor's Office required; not for commercial use.`,
        },
        "county",
        key,
      );
      rmSync(tfw, { force: true });
      rmSync(zip, { force: true });
      set({ state: "done", progress: 1, message: `Added: every aerial photos lookup in ${a.county} County now includes ${a.year}.`, mapId: entry.id });
      return entry;
    } catch (err) {
      set({ state: "failed", message: (err as Error).message });
      throw err;
    }
  }

}

/** Run a program; its output, or an error with what it said. */
function run(exe: string, args: string[], env: Record<string, string | undefined>, onOutput?: (s: string) => void): Promise<string> {
  return new Promise((resolve, reject) => {
    const p = spawn(exe, args, { env: { ...process.env, ...env }, windowsHide: true });
    let out = "";
    let err = "";
    p.stdout.on("data", (b) => {
      out += String(b);
      onOutput?.(String(b));
    });
    p.stderr.on("data", (b) => (err += String(b)));
    p.on("error", reject);
    p.on("close", (code) => (code === 0 ? resolve(out) : reject(new Error(`${exe} failed (${code}): ${(err || out).trim().slice(-600)}`))));
  });
}
