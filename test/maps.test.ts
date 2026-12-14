import { describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import sharp from "sharp";
import { COUNTY_AERIALS, CountyAerials } from "../src/engine/maps/county";
import { directLink } from "../src/engine/maps/download";
import { MapLibrary } from "../src/engine/maps/library";
import { addImages } from "../src/engine/hydrate";
import { indianaAerials } from "../src/engine/sources/aerials";
import { allmaps } from "../src/engine/sources/history";
import { sanborn } from "../src/engine/sources/loc";
import { useMaps, yourMaps } from "../src/engine/sources/mymaps";
import { createApp } from "../src/server/app";
import { setup } from "./helpers";
import { BLUE, CENTRE, MASKED, RED, fakeGdal, workbenchZip } from "./maps-fixture";

const unique = <T>(xs: T[]) => [...new Set(xs)];
/** Bytes that start as a zip does ("PK"). */
const zipBytes = (n: number) => Object.assign(new Uint8Array(n), { 0: 0x50, 1: 0x4b });

const META = { title: "Sanborn, Gary 1915", year: "1915", kind: "map" as const, citation: "Sanborn Map Company, Insurance Maps of Gary, Indiana (1915), vol. 1", description: "Assembled in the Workbench" };

async function pixel(path: string, x: number, y: number) {
  const { data, info } = await sharp(path).raw().toBuffer({ resolveWithObject: true });
  const i = (Math.round(y) * info.width + Math.round(x)) * info.channels;
  return [data[i]!, data[i + 1]!, data[i + 2]!];
}
const isRed = ([r, g, b]: number[]) => r! > 180 && g! < 90 && b! < 90;
const isBlue = ([r, g, b]: number[]) => b! > 180 && r! < 90 && g! < 90;

test("a Workbench book: the sheet that shows a place is cropped there, north up", async () => {
  const lib = new MapLibrary(mkdtempSync(join(tmpdir(), "maps-")));
  const map = await lib.importZip(await workbenchZip(), "gary-1915.zip", META);
  expect(map.source).toBe("workbench");
  expect(map.sheets.map((s) => [s.name, s.depicts, s.width])).toEqual([["sheet-1.png", "1915", 800], ["sub-1.png", "1915", 120]]);
  expect(map.skipped).toEqual([]);

  const at = lib.at(RED[0], RED[1]);
  expect(at.map((x) => x.sheet.name)).toEqual(["sheet-1.png"]);
  const crop = (await lib.crop(at[0]!.sheet, RED[0], RED[1], 40))!;
  // 40 m each way at 0.5 m a pixel: 160 pixels across, the red mark in the middle…
  expect(crop.width).toBe(160);
  expect(isRed(await pixel(crop.path, 80, 80))).toBe(true);
  // …and the blue one, 20 m north on the ground, straight above it although the sheet is turned 30°.
  expect(isBlue(await pixel(crop.path, 80, 40))).toBe(true);
  // Cached: the same crop again is the same file.
  expect((await lib.crop(at[0]!.sheet, RED[0], RED[1], 40))!.file).toBe(crop.file);
  // Near the edge, what's off the sheet is white and the place stays in the middle.
  expect(lib.at(BLUE[0], BLUE[1]).length).toBe(1);
});

test("the part cut out as a sub-map is shown by the sub-map, not the sheet; a place off every sheet gets nothing", async () => {
  const lib = new MapLibrary(mkdtempSync(join(tmpdir(), "maps-")));
  await lib.importZip(await workbenchZip(), "gary-1915.zip", META);
  const at = lib.at(MASKED[0], MASKED[1]);
  expect(at.map((x) => x.sheet.name)).toEqual(["sub-1.png"]);
  const crop = (await lib.crop(at[0]!.sheet, MASKED[0], MASKED[1], 10))!;
  const [r, g, b] = await pixel(crop.path, crop.width / 2, crop.height / 2);
  expect(g! > 150 && r! < 80 && b! < 80).toBe(true);
  expect(lib.at(CENTRE[0] + 0.05, CENTRE[1])).toEqual([]);
});

test("a book exported without its scans says how to export it again; the library survives a restart", async () => {
  const dir = mkdtempSync(join(tmpdir(), "maps-"));
  const lib = new MapLibrary(dir);
  const map = await lib.importZip(await workbenchZip({ withScans: false }), "gary-1915.zip", META);
  // The sub-map's image always comes with the book; the sheet's scan didn't.
  expect(map.sheets.map((s) => s.name)).toEqual(["sub-1.png"]);
  expect(map.skipped).toEqual([{ name: "sheet-1.png", why: "its scan isn't in the zip: export the book again with “Put the scans in the export too” ticked" }]);
  expect(new MapLibrary(dir).list().map((m) => [m.title, m.citation, m.sheets.length])).toEqual([[META.title, META.citation, 1]]);
  expect(lib.remove(map.id)).toBe(true);
  expect(new MapLibrary(dir).list()).toEqual([]);
});

test("your maps come back in the regular map lookups: Sanborn books in the Sanborn lookup, others in historic maps", async () => {
  const lib = new MapLibrary(mkdtempSync(join(tmpdir(), "maps-")));
  await lib.importZip(await workbenchZip(), "gary-1915.zip", { ...META, kind: "sanborn" });
  await lib.importZip(await workbenchZip(), "plat.zip", { title: "Gary Land Company plat", year: "1906", kind: "map", citation: "Gary Land Company, First Subdivision plat (1906)" });
  useMaps(lib);
  try {
    const q = { center: RED, limit: 8, args: {} };
    const ctx = { json: async () => ({ items: [] }), get: async () => ({ status: 200, body: "", fromCache: false }), key: () => undefined } as never;
    // No town known: the Sanborn lookup still has your Sanborn book at the place.
    const s = await sanborn(q, ctx);
    expect(s.items.map((it) => [it.title, it.date, it.kind, it.publisher])).toEqual([["Sanborn, Gary 1915, sheet sheet-1", "1915", "map", "Your maps"]]);
    expect(s.items[0]!.image).toStartWith("/api/maps/crops/");
    expect(s.items[0]!.cite).toEqual({ title: "Sanborn, Gary 1915, sheet sheet-1", kind: "map", published: "1915", notes: META.citation });
    // The historic maps lookup has the plat (not the Sanborn book) besides what Allmaps has.
    const h = await allmaps(q, ctx);
    expect(h.items.map((it) => it.title)).toEqual(["Gary Land Company plat, sheet sheet-1"]);
  } finally {
    useMaps(null);
  }
});

test("county aerials: downloaded once, converted with GDAL, then in the aerial photos at every place they cover", async () => {
  const dir = mkdtempSync(join(tmpdir(), "county-"));
  const gdal = fakeGdal(join(dir, "gdal"));
  const lib = new MapLibrary(join(dir, "maps"));
  const body = zipBytes(1000);
  const fetchFn = (async () => new Response(body, { headers: { "content-length": "1000" } })) as unknown as typeof fetch;
  const jobs: string[] = [];
  const county = new CountyAerials(lib, join(dir, "downloads"), (j) => jobs.push(j.state), fetchFn, { ...process.env, DECAYHARNESS_GDAL: gdal });
  const entry = await county.add("lake-in-1978");
  expect([entry.title, entry.year, entry.kind, entry.source]).toEqual(["Lake County aerial photographs, 1978", "1978", "aerial", "county"]);
  expect(entry.citation).toContain("Lake County Surveyor's Office");
  expect(unique(jobs)).toEqual(["downloading", "converting", "adding", "done"]);
  const args = JSON.parse(readFileSync(join(gdal, "gdalwarp.args"), "utf8")) as string[];
  expect(args).toContain("EPSG:3857");
  expect(args.at(-2)).toBe(`/vsizip/${join(dir, "downloads", "lake-in-1978.zip")}/1978/LakeIN-1978.ecw`);
  // The download and GDAL's side files are cleaned up; the aerial is in the library.
  expect(existsSync(join(dir, "downloads", "lake-in-1978.zip"))).toBe(false);
  expect(county.list().find((a) => a.key === "lake-in-1978")!.added).toBe(entry.id);
  useMaps(lib);
  try {
    const mine = await yourMaps({ center: CENTRE, limit: 8, args: {} }, "aerial", 60);
    expect(mine.items.map((it) => [it.title, it.date, it.kind])).toEqual([["Lake County aerial photographs, 1978", "1978", "photograph"]]);
  } finally {
    useMaps(null);
  }
});

test("county aerials without a GDAL that reads ECW: the job says how to do it in QGIS", async () => {
  const dir = mkdtempSync(join(tmpdir(), "county-"));
  const gdal = fakeGdal(join(dir, "gdal"), { ecw: false });
  const county = new CountyAerials(new MapLibrary(join(dir, "maps")), join(dir, "downloads"), () => {}, fetch, { ...process.env, DECAYHARNESS_GDAL: gdal, PATH: "/nonexistent" });
  await expect(county.add("lake-in-1980")).rejects.toThrow(/GDAL 3\.10\.0.* can't read ECW\. .*Raster › Projections › Warp/);
  expect(county.jobs.get("lake-in-1980")!.state).toBe("failed");
});

test("a map added through the app: uploaded, added in the background, its crops served", async () => {
  const { engine } = await setup({ p: "name: x\nstages:\n  a: { type: end }\n" });
  const app = createApp(engine, { version: "test", webDir: mkdtempSync(join(tmpdir(), "web-")), trustAll: true });
  const req = (path: string, init?: RequestInit) => app.request(`http://127.0.0.1/api${path}`, init);
  const qs = new URLSearchParams({ title: META.title, year: "1915", kind: "sanborn", citation: META.citation, name: "gary-1915.zip" });
  const started = (await (await req(`/maps?${qs}`, { method: "POST", headers: { "content-type": "application/zip" }, body: (await workbenchZip()) as BodyInit })).json()) as { import: string };
  let list: { maps: { id: string; kind: string; sheets: unknown[] }[]; imports: { id: string; state: string; message: string }[] } = { maps: [], imports: [] };
  for (let i = 0; i < 100; i++) {
    list = (await (await req("/maps")).json()) as typeof list;
    if (list.imports.find((x) => x.id === started.import)?.state !== "working") break;
    await Bun.sleep(50);
  }
  expect(list.imports.find((x) => x.id === started.import)).toMatchObject({ state: "done", message: "Added 2 sheets." });
  expect(list.maps.map((m) => [m.kind, m.sheets.length])).toEqual([["sanborn", 2]]);
  const s = await sanborn({ center: RED, limit: 8, args: {} }, { json: async () => ({}), get: async () => ({ status: 200, body: "", fromCache: false }), key: () => undefined } as never);
  const img = await req(s.items[0]!.image!.replace(/^\/api/, ""));
  expect(img.status).toBe(200);
  expect(img.headers.get("content-type")).toBe("image/jpeg");
  expect((await req("/maps/crops/../index.json")).status).toBe(404);
  // Not as a form (which another site could send).
  expect((await req(`/maps?${qs}`, { method: "POST", headers: { "content-type": "text/plain" }, body: "x" })).status).toBe(415);
});

test("aerial photos: the state's 1998 flight and your 1978 aerial come before 2005, oldest first", async () => {
  const lib = new MapLibrary(mkdtempSync(join(tmpdir(), "maps-")));
  await lib.importZip(await workbenchZip(), "lake-1978.zip", { title: "Lake County aerial photographs, 1978", year: "1978", kind: "aerial", citation: "Lake County Surveyor's Office" });
  useMaps(lib);
  try {
    const asked: string[] = [];
    const ctx = {
      json: async (url: string) => {
        asked.push(url);
        const has = /\/(NRCS_1998|Indiana_2005_Imagery)\/ImageServer\/identify/.test(url);
        return (has ? { value: "42" } : /identify/.test(url) ? { value: "NoData" } : { features: [] }) as never;
      },
      get: async () => ({ status: 200, body: "", fromCache: false }),
      key: () => undefined,
    };
    const r = await indianaAerials({ center: RED, limit: 8, args: {} }, ctx as never);
    expect(r.items.map((it) => [it.date, it.publisher])).toEqual([
      ["1978", "Your maps"],
      ["1998", "State of Indiana, IndianaMap orthophotography"],
      ["2005", "State of Indiana, IndianaMap orthophotography"],
    ]);
    expect(asked.some((u) => u.includes("/Indiana_2026_Imagery/"))).toBe(true);
    // Your crop is served by DecayHarness only, so it isn't put in images.md as a web image.
    expect(addImages("", r.items as never, 10).added).toBe(2);
  } finally {
    useMaps(null);
  }
});

test("a county download that breaks off carries on from where it stopped", async () => {
  const dir = mkdtempSync(join(tmpdir(), "county-"));
  const gdal = fakeGdal(join(dir, "gdal"));
  const size = 1000;
  const ranges: (string | null)[] = [];
  let call = 0;
  const fetchFn = (async (_url: string, init?: RequestInit) => {
    const range = new Headers(init?.headers).get("range");
    ranges.push(range);
    if (call++ === 0) {
      // 600 bytes, then the connection drops.
      let sent = false;
      const body = new ReadableStream({
        pull(c) {
          if (sent) return c.error(new Error("connection reset"));
          sent = true;
          c.enqueue(zipBytes(600));
        },
      });
      return new Response(body, { headers: { "content-length": String(size) } });
    }
    const from = Number(/bytes=(\d+)-/.exec(range ?? "")?.[1] ?? 0);
    return new Response(new Uint8Array(size - from), { status: from ? 206 : 200, headers: { "content-length": String(size - from) } });
  }) as unknown as typeof fetch;
  const county = new CountyAerials(new MapLibrary(join(dir, "maps")), join(dir, "downloads"), () => {}, fetchFn, { ...process.env, DECAYHARNESS_GDAL: gdal });
  // The real zip's size, for the test: 1000 bytes.
  const real = COUNTY_AERIALS.find((a) => a.key === "lake-in-1980")!;
  const was = real.size;
  real.size = size;
  try {
    await expect(county.add("lake-in-1980")).rejects.toThrow(/connection reset/);
    const entry = await county.add("lake-in-1980");
    expect(entry.year).toBe("1980");
    expect(ranges).toEqual([null, "bytes=600-"]);
  } finally {
    real.size = was;
  }
});

describe("a map from a link", () => {
  async function linked(served: Record<string, () => Response>) {
    const asked: string[] = [];
    const fake = (async (u: string | URL | Request) => {
      const url = String(u instanceof Request ? u.url : u);
      asked.push(url);
      const f = served[url];
      return f ? f() : new Response("not found", { status: 404 });
    }) as typeof fetch;
    const { engine } = await setup({ p: "name: x\nstages:\n  a: { type: end }\n" }, undefined, { fetch: fake });
    const app = createApp(engine, { version: "test", webDir: mkdtempSync(join(tmpdir(), "web-")), trustAll: true });
    const req = async (path: string, body?: unknown) => {
      const r = await app.request(`http://127.0.0.1/api${path}`, body === undefined ? undefined : { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
      return { status: r.status, body: (await r.json()) as Record<string, any> };
    };
    const finish = async (importId: string) => {
      for (let i = 0; i < 200; i++) {
        const job = (await req("/maps")).body.imports.find((x: { id: string }) => x.id === importId);
        if (job.state !== "working") return job as { state: string; message: string; mapId?: string };
        await Bun.sleep(25);
      }
      throw new Error("the import didn't finish");
    };
    return { engine, req, finish, asked };
  }
  const zipResponse = async (opts?: Parameters<typeof workbenchZip>[0]) => {
    const bytes = await workbenchZip(opts);
    return () => new Response(bytes as BodyInit, { headers: { "content-type": "application/zip", "content-length": String(bytes.length) } });
  };

  test("downloaded on this machine and added; the lookups crop it; the link is kept", async () => {
    const link = "https://maps.example.org/exports/gary-sanborn-1915.zip";
    const { req, finish, engine } = await linked({ [link]: await zipResponse() });
    const r = await req("/maps/link", { url: link, title: META.title, kind: "sanborn", year: "1915", citation: META.citation });
    expect(r.status).toBe(200);
    const job = await finish(r.body.import);
    expect(job).toMatchObject({ state: "done", message: "Added 2 sheets." });
    const map = engine.maps.get(job.mapId!)!;
    expect([map.title, map.kind, map.url, map.file]).toEqual([META.title, "sanborn", link, "gary-sanborn-1915.zip"]);
    const s = await sanborn({ center: RED, limit: 8, args: {} }, { json: async () => ({}), get: async () => ({ status: 200, body: "", fromCache: false }), key: () => undefined } as never);
    expect(s.items.map((it) => it.title)).toEqual(["Sanborn, Gary 1915, sheet sheet-1"]);
    // The download isn't kept once it's added.
    expect(readdirSync(join(engine["opts"].dataDir, "maps", "downloads"))).toEqual([]);
  });

  test("Dropbox and Google Drive share links are fetched as direct downloads", async () => {
    const { req, finish, asked } = await linked({
      "https://www.dropbox.com/scl/fi/abc/plat.zip?rlkey=k&dl=1": await zipResponse(),
      "https://drive.usercontent.google.com/download?id=1AbC-d_E&export=download&confirm=t": await zipResponse(),
    });
    for (const url of ["https://www.dropbox.com/scl/fi/abc/plat.zip?rlkey=k&dl=0", "https://drive.google.com/file/d/1AbC-d_E/view?usp=sharing"]) {
      const job = await finish((await req("/maps/link", { url, title: "Plat", kind: "map" })).body.import);
      expect(job.state).toBe("done");
    }
    expect(asked).toEqual(["https://www.dropbox.com/scl/fi/abc/plat.zip?rlkey=k&dl=1", "https://drive.usercontent.google.com/download?id=1AbC-d_E&export=download&confirm=t"]);
    expect(directLink("https://github.com/me/maps/blob/main/gary.zip")).toBe("https://github.com/me/maps/raw/main/gary.zip");
  });

  test("a link to a web page is refused, and nothing is added", async () => {
    const page = "https://maps.example.org/share/gary";
    const { req, finish, engine } = await linked({
      [page]: () => new Response("<!doctype html><title>Sign in</title>", { headers: { "content-type": "text/html; charset=utf-8" } }),
      "https://maps.example.org/odd.zip": () => new Response("<html>sorry</html>", { headers: { "content-type": "application/octet-stream" } }),
    });
    for (const url of [page, "https://maps.example.org/odd.zip"]) {
      const job = await finish((await req("/maps/link", { url, title: "Gary" })).body.import);
      expect(job.state).toBe("failed");
      expect(job.message).toStartWith("the link gives a web page, not the zip");
    }
    expect(engine.maps.list()).toEqual([]);
    expect((await req("/maps/link", { url: "file:///etc/passwd", title: "x" })).body.error).toBe("the link must start with http:// or https://");
  });

  test("Download again: the re-export's sheets replace the old ones; the map keeps its id and what you said", async () => {
    const link = "https://maps.example.org/gary-1915.zip";
    let version = await zipResponse();
    const { req, finish, engine } = await linked({ [link]: () => version() });
    const first = await finish((await req("/maps/link", { url: link, title: META.title, kind: "sanborn", citation: META.citation })).body.import);
    const map = engine.maps.get(first.mapId!)!;
    const oldTifs = map.sheets.map((s) => s.tif);
    // The re-export lacks the sheet's scan: only the sub-map can be used.
    version = await zipResponse({ withScans: false });
    const again = await finish((await req(`/maps/${map.id}/refresh`, {})).body.import);
    expect(again).toMatchObject({ state: "done", mapId: map.id, message: "Replaced with 1 sheet; 1 couldn't be used." });
    const now = engine.maps.get(map.id)!;
    expect([now.title, now.citation, now.url]).toEqual([META.title, META.citation, link]);
    expect(now.sheets.map((s) => s.name)).toEqual(["sub-1.png"]);
    expect(now.sheets[0]!.id).not.toBe(map.id + "-1");
    for (const t of oldTifs) expect(existsSync(join(engine["opts"].dataDir, "maps", t))).toBe(false);
    expect(existsSync(join(engine["opts"].dataDir, "maps", now.sheets[0]!.tif))).toBe(true);
    expect(engine.maps.list()).toHaveLength(1);
  });
});
