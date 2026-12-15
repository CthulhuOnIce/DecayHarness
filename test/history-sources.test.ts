import { describe, expect, test } from "bun:test";
import { MockBackend } from "../src/backends/mock";
import { resolveSource } from "../src/core/lookups";
import { autoHydration } from "../src/engine/hydrate";
import { cropRegion, fitAffine, parseVeridian, veridianDate } from "../src/engine/sources/history";
import { PALACE, fakeWeb } from "./fake-web";
import { setup } from "./helpers";

const NOOP = "name: X\nstages:\n  done: { type: end }\n";

describe("sources from DecayShark", () => {
  test("Allmaps: the most detailed maps at the place, titled from their manifests, with a crop around it", async () => {
    const web = fakeWeb();
    const { engine } = await setup(NOOP, new MockBackend(), { fetch: web.fetchFn });
    const r = await engine.lookups.run("allmaps", { ...PALACE, radius: 50 }, null);
    expect(r.error).toBeUndefined();
    // Every map over the place, the most detailed first: the world map comes last. max_area leaves big ones out.
    expect(r.items).toHaveLength(2);
    expect((await engine.lookups.run("allmaps", { ...PALACE, radius: 50, max_area: 2500 }, null)).items).toHaveLength(1);
    const m = r.items[0]!;
    expect(m).toMatchObject({ title: "Insurance maps of Gary, Lake County, Indiana. Sheet 12", date: "1925", url: "https://www.loc.gov/item/sanborn02383_005/", kind: "map", publisher: "Library of Congress" });
    // 50 m around the middle of a 4000 × 5000 image covering ±0.002°: a box around (2000, 2500).
    const [x, y, w, h] = String(m.image).split("/").at(-4)!.split(",").map(Number);
    expect(x! + w! / 2).toBeCloseTo(2000, -2);
    expect(y! + h! / 2).toBeCloseTo(2500, -2);
    expect(m.image).toEndWith("/!1200,1200/0/default.jpg");
    expect(m.data?.viewer).toBe("https://viewer.allmaps.org/?url=https%3A%2F%2Fannotations.allmaps.org%2Fmaps%2Faaaa1111bbbb2222");
  });

  test("the affine fit and the crop it gives", () => {
    const gcps: [number, number, number, number][] = [
      [0, 0, 0, 1000],
      [1, 0, 1000, 1000],
      [0, 1, 0, 0],
      [1, 1, 1000, 0],
    ];
    const fit = fitAffine(gcps)!;
    expect(fit.x[1]).toBeCloseTo(1000);
    expect(fit.y[2]).toBeCloseTo(-1000);
    expect(fitAffine(gcps.slice(0, 2))).toBeNull();
    const r = cropRegion(gcps, [0.5, 0.5], 5000, 1000, 1000)!;
    expect(r[0] + r[2] / 2).toBeCloseTo(500, -1);
  });

  test("OpenHistoricalMap: named and dated features, nearest first; a building it ends reads as demolished", async () => {
    const web = fakeWeb();
    const { engine } = await setup(NOOP, new MockBackend(), { fetch: web.fetchFn });
    const r = await engine.lookups.run("ohm", PALACE, null);
    expect(r.source).toBe("openhistoricalmap");
    expect(r.items.map((i) => i.title)).toEqual(["Palace Theater (1925–2009)", "A building (?–2013)"]);
    expect(r.items[0]!.text).toBe("A theatre on OpenHistoricalMap, mapped from 1925 until 2009.");
    const h = autoHydration("openhistoricalmap", r.items[0]!, "building");
    expect(h.names).toEqual([{ name: "Palace Theater", type: "historic", from: "1925", until: "2009" }]);
    expect(h.conditions).toEqual([{ status: "demolished", from: "2009", confidence: "probable", note: "OpenHistoricalMap maps the building until this year." }]);
  });

  test("Indiana parcel history: every year's layer, and when the address changed", async () => {
    const web = fakeWeb();
    const { engine } = await setup(NOOP, new MockBackend(), { fetch: web.fetchFn });
    const r = await engine.lookups.run("parcel history", PALACE, null);
    expect(r.source).toBe("indiana_parcel_history");
    expect(r.items.map((i) => i.title)).toEqual([
      "2013: no address in this year's layer (parcel 45-08-03-351-007.000-004)",
      "2018: no address in this year's layer (parcel 45-08-03-351-007.000-004)",
      "2019: 765-95 BROADWAY (parcel 45-08-03-351-007.000-004)",
      "Current: 791 BROADWAY (parcel 45-08-03-351-007.000-004)",
    ]);
    expect(r.notes).toContain("The address changed: 765-95 BROADWAY (2019), 791 BROADWAY (Current).");
    const h = autoHydration("indiana_parcel_history", r.items[2]!, "building");
    expect(h.addresses).toEqual([{ raw: "765-95 Broadway", note: "In Indiana's statewide parcel layer for 2019." }]);
    expect(h.facts).toEqual([{ key: "parcel_number", value: "45-08-03-351-007.000-004" }]);
  });

  test("Hoosier State Chronicles: hits from Veridian's page with their dates and snippets; a Cloudflare check is said plainly", async () => {
    const web = fakeWeb();
    const { engine } = await setup(NOOP, new MockBackend(), { fetch: web.fetchFn });
    const r = await engine.lookups.run("hoosier", { q: "Palace Theater", from: 1920 }, null);
    expect(r.items.map((i) => [i.title, i.date])).toEqual([
      ["Palace Theater Opens Tonight", "1925-05-12"],
      ["Palace Closes", "1972-11-01"],
    ]);
    expect(r.items[0]!.text).toContain("The new Palace Theater on Broadway opens its doors tonight");
    expect(r.items[0]!.url).toBe("https://newspapers.library.in.gov/?a=d&d=GPT19250512-01.1.3&e=-------en-20");
    expect(web.calls.find((c) => c.url.includes("newspapers.library.in.gov"))!.url).toContain("dafyq=1920");
    const blocked = await engine.lookups.run("hoosier_chronicles", { q: "blocked" }, null);
    expect(blocked.refused).toBe(true);
    expect(blocked.error).toContain("Cloudflare");
    expect(veridianDate("LPD19010203-01")).toBe("1901-02-03");
    expect(parseVeridian('<a href="?a=d&amp;d=X19000101">A</a>')[0]!.id).toBe("X19000101");
  });

  test("what people call them", () => {
    expect(resolveSource("historic maps")).toBe("allmaps");
    expect(resolveSource("OHM")).toBe("openhistoricalmap");
    expect(resolveSource("Hoosier State Chronicles")).toBe("hoosier_chronicles");
    expect(resolveSource("my files")).toBe("corpus");
    expect(resolveSource("city directory")).toBe("corpus");
  });
});
