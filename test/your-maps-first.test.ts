// Your own maps are never buried, and thousands of historic maps of the state and the world don't crowd the town's.
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { NoBackend } from "../src/backends/none";
import { buildDigest, digestMarkdown } from "../src/engine/digest";
import { addResearch, readResearch } from "../src/engine/research";
import { allmaps, mapScale } from "../src/engine/sources/history";
import { fakeWeb, PALACE } from "./fake-web";
import { setup, tempDir, until } from "./helpers";

const STAGE = { id: "research", title: "Research" };

/** An Allmaps annotation of a square map of about `km2` centred on the place. */
function annotation(id: string, km2: number) {
  const half = Math.sqrt(km2) / 2;
  const dLat = half / 111.32;
  const dLon = half / (111.32 * Math.cos((PALACE.lat * Math.PI) / 180));
  const corner = (sx: number, sy: number, rx: number, ry: number) => ({ properties: { resourceCoords: [rx, ry] }, geometry: { coordinates: [PALACE.lon + sx * dLon, PALACE.lat + sy * dLat] } });
  return {
    id: `https://annotations.allmaps.org/maps/${id}`,
    target: { source: { id: `https://iiif.example.org/${id}`, width: 1000, height: 1000 } },
    body: { features: [corner(-1, 1, 0, 0), corner(1, 1, 1000, 0), corner(-1, -1, 0, 1000), corner(1, -1, 1000, 1000)] },
  };
}

test("each historic map is classed by how much ground it covers", async () => {
  expect([1, 249, 300, 9_000, 100_000, 1_000_000].map(mapScale)).toEqual(["town", "town", "region", "region", "state", "world"]);
  const sizes: [string, number][] = [["neighbourhood", 1], ["county", 1_600], ["region", 5_000], ["indiana", 94_000], ["us", 8_000_000]];
  const ctx = {
    json: async (url: string) => (url.includes("annotations.allmaps.org") ? { items: sizes.map(([id, km2]) => annotation(id, km2)) } : {}),
    get: async () => ({ status: 404, body: "", fromCache: false }),
    key: () => undefined,
  } as never;
  const r = await allmaps({ center: [PALACE.lon, PALACE.lat], limit: Infinity, args: {} } as never, ctx);
  // Every one, most detailed first.
  expect(r.items.map((it) => [String(it.data?.annotation).split("/").pop(), it.data?.scale])).toEqual([
    ["neighbourhood", "town"],
    ["county", "region"],
    ["region", "region"],
    ["indiana", "state"],
    ["us", "world"],
  ]);
  expect((r.notes ?? []).join(" ")).toContain("1 of the town or smaller; 4 of the county, the state, the country or the world");
});

test("your maps head the readback, all of them, even added after thousands of others; larger maps stay out of At the place", () => {
  const ws = tempDir();
  // The Library of Congress's atlases first, then 3,000 historic maps of every scale, then (later: a map you added, then Look it all up again) your crops.
  addResearch(ws, {
    stage: STAGE,
    source: "sanborn",
    sourceTitle: "Sanborn maps",
    items: Array.from({ length: 13 }, (_, i) => ({ item: { title: `Sanborn map of Gary, Indiana, ${1907 + i * 3}`, url: `https://www.loc.gov/item/sanborn02345_${i}/`, date: String(1907 + i * 3), kind: "map" } as never, terms: [] })),
  });
  const scales = ["town", "region", "state", "world"];
  addResearch(ws, {
    stage: STAGE,
    source: "allmaps",
    sourceTitle: "Historic maps",
    items: Array.from({ length: 3000 }, (_, i) => {
      const scale = i < 20 ? "town" : scales[1 + (i % 3)]!;
      const area = scale === "town" ? 1 + i : scale === "region" ? 2000 + i : scale === "state" ? 90_000 + i : 9_000_000 + i;
      return { item: { title: `Map ${i}`, url: `https://viewer.allmaps.org/?url=${i}`, kind: "map", data: { scale, area_km2: area } } as never, terms: [] };
    }),
  });
  addResearch(ws, {
    stage: STAGE,
    source: "sanborn",
    sourceTitle: "Sanborn maps",
    items: [1917, 1915].map((y) => ({
      item: { title: `Sanborn, Gary ${y}, sheet 12`, url: `/api/maps/crops/${y}.jpg`, image: `/api/maps/crops/${y}.jpg`, date: String(y), kind: "map", publisher: "Your maps", data: { yours: true } } as never,
      terms: [],
    })),
  });
  const hits = readResearch(ws);
  expect(hits).toHaveLength(13 + 3000 + 2);
  const d = buildDigest(hits);
  expect(d.yours.map((h) => h.item.title)).toEqual(["Sanborn, Gary 1915, sheet 12", "Sanborn, Gary 1917, sheet 12"]);
  // Not twice: they're not in At the place too, and no map larger than the town is.
  expect(d.place.some((h) => h.item.data?.yours)).toBe(false);
  expect(d.place.filter((h) => h.source === "allmaps").map((h) => h.item.title)).toEqual(["Map 0", "Map 1", "Map 2"]);
  const md = digestMarkdown(d, "Palace Theater");
  expect(md).toContain("## Your maps");
  expect(md).toContain("![Sanborn, Gary 1915, sheet 12](/api/maps/crops/1915.jpg)");
  expect(md.indexOf("## Your maps")).toBeLessThan(md.indexOf("## At the place"));
});

test("the research checklist splits historic maps by scale", async () => {
  const web = fakeWeb();
  const PACK = readFileSync(join(import.meta.dir, "../pipelines/research-pack.yaml"), "utf8");
  const { engine } = await setup({ p: PACK }, new NoBackend(), { fetch: web.fetchFn });
  const run = await engine.createRun({ pipelineId: "p", title: "Palace Theater", issue: "", subjects: [{ name: "Palace Theater", kind: "building", address: "791 Broadway, Gary, IN" }] });
  await until(engine, run.id, "waiting", "failed", "succeeded");
  const card = engine.store.log(run.id).find((e) => e.data?.research)!.body;
  // The fake Allmaps has a Sanborn sheet of the block and a map of the world.
  expect(card).toMatch(/Historic maps 2 \(1 of the town or smaller; 1 larger, folded by scale in the Research tab\)/);
});
