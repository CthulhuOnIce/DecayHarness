// USGS topographic maps (read from their own GeoTIFF placement), the National Register, DPLA and HathiTrust.
import { expect, test } from "bun:test";
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { NoBackend } from "../src/backends/none";
import { readGeoTiff } from "../src/engine/maps/geotiff";
import { fakeWeb } from "./fake-web";
import { setup, tempDir } from "./helpers";

/**
 * A small GeoTIFF with the placement of the USGS 1900 Tolleston quad (Polyconic, NAD27, centred on
 * -87.375), its pixels scaled up so the same ground fits in 64 × 79 pixels.
 */
function quadTiff(): Uint8Array {
  const w = 64;
  const h = 79;
  const scale = [(5125 * 5.291666666666666) / w, (6283 * 5.291666666666716) / h, 0];
  const tie = [0, 0, 0, -13285.77048891397, 4625656.507513545, 0];
  const keys = [1, 1, 0, 17, 1024, 0, 1, 1, 1025, 0, 1, 1, 1026, 34737, 8, 0, 2048, 0, 1, 4267, 2049, 34737, 6, 8, 2054, 0, 1, 9102, 2057, 34736, 1, 6, 2059, 34736, 1, 5, 3072, 0, 1, 32767, 3074, 0, 1, 32767, 3075, 0, 1, 22, 3076, 0, 1, 9001, 3080, 34736, 1, 1, 3081, 34736, 1, 0, 3082, 34736, 1, 3, 3083, 34736, 1, 4, 3092, 34736, 1, 2];
  const doubles = [0, -87.375, 1, 0, 0, 294.9786982139006, 6378206.4];
  const ascii = "unnamed|NAD27|\0";
  const tags: [number, number, number[] | string][] = [
    [256, 3, [w]],
    [257, 3, [h]],
    [258, 3, [8]],
    [259, 3, [1]],
    [262, 3, [1]],
    [273, 4, [0]], // filled in below
    [277, 3, [1]],
    [278, 3, [h]],
    [279, 4, [w * h]],
    [33550, 12, scale],
    [33922, 12, tie],
    [34735, 3, keys],
    [34736, 12, doubles],
    [34737, 2, ascii],
  ];
  const size = (t: number, v: number[] | string) => (t === 2 ? (v as string).length : (v as number[]).length * (t === 3 ? 2 : t === 4 ? 4 : 8));
  const ifdLen = 2 + tags.length * 12 + 4;
  let extra = 8 + ifdLen;
  const blocks: { at: number; t: number; v: number[] | string }[] = [];
  const placed = tags.map(([tag, t, v]) => {
    const n = size(t, v);
    if (n <= 4) return { tag, t, v, at: -1 };
    const at = extra;
    extra += n + (n % 2);
    blocks.push({ at, t, v });
    return { tag, t, v, at };
  });
  const imageAt = extra;
  const buf = Buffer.alloc(imageAt + w * h, 0);
  buf.write("II", 0, "latin1");
  buf.writeUInt16LE(42, 2);
  buf.writeUInt32LE(8, 4);
  buf.writeUInt16LE(tags.length, 8);
  const put = (off: number, t: number, v: number[] | string) => {
    if (t === 2) buf.write(v as string, off, "latin1");
    else (v as number[]).forEach((x, i) => (t === 3 ? buf.writeUInt16LE(x, off + 2 * i) : t === 4 ? buf.writeUInt32LE(x, off + 4 * i) : buf.writeDoubleLE(x, off + 8 * i)));
  };
  placed.forEach((p, i) => {
    const e = 10 + i * 12;
    const v = p.tag === 273 ? [imageAt] : p.v;
    buf.writeUInt16LE(p.tag, e);
    buf.writeUInt16LE(p.t, e + 2);
    buf.writeUInt32LE(p.t === 2 ? (v as string).length : (v as number[]).length, e + 4);
    if (p.at < 0) put(e + 8, p.t, v);
    else buf.writeUInt32LE(p.at, e + 8);
  });
  for (const b of blocks) put(b.at, b.t, b.v);
  for (let i = 0; i < w * h; i++) buf[imageAt + i] = (i % w) % 8 === 0 || Math.floor(i / w) % 8 === 0 ? 40 : 230;
  return new Uint8Array(buf);
}

test("a USGS quad's own GeoTIFF placement: Polyconic on NAD27, to WGS84", () => {
  const dir = tempDir();
  const f = join(dir, "quad.tif");
  writeFileSync(f, quadTiff());
  const info = readGeoTiff(f);
  expect(info.projection).toBe("Polyconic");
  // The real 1900 Tolleston sheet's corners, collar included.
  const [lon0, lat0] = info.toLonLat(0, 0);
  const [lon1, lat1] = info.toLonLat(64, 79);
  expect(lon0).toBeCloseTo(-87.53479, 4);
  expect(lat0).toBeCloseTo(41.76792, 4);
  expect(lon1).toBeCloseTo(-87.2094, 4);
  expect(lat1).toBeCloseTo(41.46856, 4);
});

const TIFF = quadTiff();
function fakes() {
  const web = fakeWeb();
  const fetchFn = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    const json = (v: unknown, status = 200) => new Response(JSON.stringify(v), { status, headers: { "content-type": "application/json" } });
    if (url.host === "tnmaccess.nationalmap.gov") {
      const quad = (id: string, title: string, scale = "24000") => ({ title: title.replace("SCALE", scale), sourceId: id, downloadURL: `https://prd-tnm.s3.amazonaws.com/${id}.tif`, moreInfo: "USGS Historical Quadrangle in GeoPDF.", metaUrl: `https://www.sciencebase.gov/catalog/item/${id}` });
      return json({
        total: 4,
        items: [
          quad("q1953", "USGS 1:SCALE-scale Quadrangle for Gary, IN 1953"),
          quad("q1953b", "USGS 1:SCALE-scale Quadrangle for Gary, IN 1953"),
          quad("q1900", "USGS 1:SCALE-scale Quadrangle for Tolleston, IN 1900", "62500"),
          quad("q1953w", "USGS 1:SCALE-scale Quadrangle for Chicago, IL 1953", "250000"),
        ],
      });
    }
    if (url.host === "prd-tnm.s3.amazonaws.com") return new Response(TIFF as unknown as BodyInit, { headers: { "content-type": "image/tiff", "content-length": String(TIFF.length) } });
    if (url.host === "query.wikidata.org")
      return json({
        results: {
          bindings: [
            { item: { value: "http://www.wikidata.org/entity/Q5525155" }, itemLabel: { value: "Gary Land Company Building" }, ref: { value: "79000021" }, listed: { value: "1979-05-08T00:00:00Z" }, dist: { value: "0.855" } },
            { item: { value: "http://www.wikidata.org/entity/Q1" }, itemLabel: { value: "Gary City Center Historic District" }, ref: { value: "94001352" }, dist: { value: "0.376" } },
          ],
        },
      });
    if (url.host === "api.dp.la") {
      if (url.searchParams.get("api_key") !== "dpla-key") return json({ error: "invalid_api_key" }, 403);
      return json({ count: 1, docs: [{ id: "abc", isShownAt: "https://indianamemory.example/palace", object: "https://indianamemory.example/palace.jpg", dataProvider: "Calumet Regional Archives", provider: { name: "Indiana Memory" }, sourceResource: { title: ["Palace Theater, Gary"], date: { displayDate: "1925" }, type: "image", description: ["The Palace on Broadway, opening week."] } }] });
    }
    if (url.host === "babel.hathitrust.org") {
      if (url.searchParams.get("q1")?.includes("blocked")) return new Response("<title>Error - Blocked from HathiTrust</title>", { status: 403 });
      return new Response(
        `<article class="record"><h3><a href="https://babel.hathitrust.org/cgi/pt?id=uiug.30112012345678;seq=214">Polk's Gary City Directory 1925</a></h3><span>1925</span><ul class="kwic"><li>Palace Theater 791 Bway</li></ul></article>`,
        { headers: { "content-type": "text/html" } },
      );
    }
    return web.fetchFn(input as never, init);
  }) as typeof fetch;
  return fetchFn;
}

test("the four sources through a run's lookups: crops, listings, a key kept out of the cache, refusals", async () => {
  const { engine } = await setup("name: X\nstages:\n  done: { type: end }\n", new NoBackend(), { fetch: fakes() });
  const at = { lat: "41.5969", lon: "-87.3367" };

  const topo = await engine.lookups.run("usgs_topo", at, null);
  expect(topo.error).toBeUndefined();
  // One sheet per edition, small-scale maps left out, oldest first, each cropped.
  expect(topo.items.map((i) => i.title)).toEqual(["USGS topographic map, Tolleston, IN, 1900 (1:62,500)", "USGS topographic map, Gary, IN, 1953 (1:24,000)"]);
  expect(topo.items.every((i) => i.image?.startsWith("/api/maps/crops/"))).toBe(true);
  expect(existsSync(join(engine.maps.dir, "crops", topo.items[0]!.image!.split("/").pop()!))).toBe(true);
  expect(topo.items[1]!.url).toBe("https://www.sciencebase.gov/catalog/item/q1953");

  const reg = await engine.lookups.run("nrhp", at, null);
  expect(reg.items[0]).toMatchObject({ title: "Gary Land Company Building (National Register of Historic Places, 79000021)", date: "1979-05-08", url: "https://npgallery.nps.gov/AssetDetail/NRIS/79000021", distance: 855 });
  expect(reg.items[0]!.text).toContain("https://npgallery.nps.gov/NRHP/GetAsset/NRHP/79000021_text");

  const refused = await engine.lookups.run("dpla", { q: "Palace Theater Gary" }, null);
  expect(refused.refused).toBe(true);
  expect(refused.markdown).toContain("DPLA API key");
  engine.updateSettings({ sourceKeys: { dpla: "dpla-key" } });
  const d = await engine.lookups.run("dpla", { q: "Palace Theater Gary" }, null);
  expect(d.items[0]).toMatchObject({ title: "Palace Theater, Gary", date: "1925", url: "https://indianamemory.example/palace", publisher: "Calumet Regional Archives", kind: "photograph" });
  expect(JSON.stringify(engine.cache.stats())).not.toContain("dpla-key");

  const h = await engine.lookups.run("hathitrust", { q: "Palace Theater" }, null);
  expect(h.items[0]).toMatchObject({ title: "Polk's Gary City Directory 1925", url: "https://babel.hathitrust.org/cgi/pt?id=uiug.30112012345678", date: "1925", text: "Palace Theater 791 Bway" });
  const blocked = await engine.lookups.run("hathitrust", { q: "blocked" }, null);
  expect(blocked.refused).toBe(true);
  expect(blocked.markdown).toContain("blocks automated searches");
});

test("a newspaper clipping in Your files is found like a listing and shown as a newspaper, not a directory row", async () => {
  const PACK = (await import("node:fs")).readFileSync(join(import.meta.dir, "../pipelines/research-pack.yaml"), "utf8");
  const { engine } = await setup({ p: PACK }, new NoBackend(), { fetch: fakes() });
  engine.corpus.add({
    collection: "clippings",
    name: "gary-post-tribune-1925-03-14-p-6.txt",
    content: "PALACE THEATER OPENS. The new Palace Theater at 791 Broadway opened last night to a crowd of two thousand.",
    meta: { title: "The Gary Post-Tribune, 1925-03-14, p. 6", kind: "newspaper", publisher: "The Gary Post-Tribune", published: "1925-03-14", url: "https://www.newspapers.com/article/palace-opens/1/", image: "https://img.example/clip.jpg" },
  });
  const run = await engine.createRun({ pipelineId: "p", title: "Palace Theater", issue: "", subjects: [{ name: "Palace Theater", kind: "building", address: "791 Broadway, Gary, IN" }] });
  const { until } = await import("./helpers");
  await until(engine, run.id, "waiting", "failed", "succeeded");
  await engine.background.drained();
  const clip = engine.research(run.id).find((h) => h.item.kind === "newspaper" && h.source === "corpus")!;
  expect(clip).toBeTruthy();
  expect(clip.item).toMatchObject({ url: "https://www.newspapers.com/article/palace-opens/1/", image: "https://img.example/clip.jpg" });
  expect(clip.item.cite).toMatchObject({ title: "The Gary Post-Tribune, 1925-03-14, p. 6", kind: "newspaper" });
  const d = engine.researchDigest(run.id);
  expect(d.timeline.some((t) => t.hit === clip.id)).toBe(false);
  expect(d.first.some((h) => h.id === clip.id)).toBe(true);
});
