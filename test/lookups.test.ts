import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { MockBackend } from "../src/backends/mock";
import { loadPipeline } from "../src/core/yamlio";
import { inRange } from "../src/engine/sources/records";
import { resolveSource } from "../src/core/lookups";
import { createApp } from "../src/server/app";
import { setup, until } from "./helpers";

const PALACE = { lat: 41.596924, lon: -87.336657 };
const GOOGLE_KEY = "AIzaFAKEKEY123";

/** A fake of every service the sources use, answering like the real ones (shapes taken from live responses). */
function fakeWeb() {
  const calls: { url: string; headers: Record<string, string> }[] = [];
  const json = (v: unknown, status = 200) => new Response(JSON.stringify(v), { status, headers: { "content-type": "application/json" } });
  const fetchFn = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    calls.push({ url: url.href, headers: Object.fromEntries([...(new Headers(init?.headers) as unknown as Iterable<[string, string]>)]) });
    const p = url.pathname;
    const h = url.host;
    const sp = url.searchParams;
    if (h === "di-ingov.img.arcgis.com") {
      if (p.endsWith("/identify")) return json({ value: /Indiana_(2005|2013|2018|2023)_/.test(p) ? "213, 222, 211" : "NoData" });
      if (p.includes("Lake_Michigan_Rim_Historical") && p.endsWith("/query"))
        return json({ features: [{ attributes: { OBJECTID: 3, Name: "LakeRim_2017_6in" } }, { attributes: { OBJECTID: 2, Name: "LakeRim_2018_6in" } }] });
      return json({ features: [] });
    }
    if (h === "planetarycomputer.microsoft.com" && p === "/api/stac/v1/search")
      return json({
        features: [
          { id: "in_m_4108730_nw_16_060_20220616", properties: { datetime: "2022-06-16T16:00:00Z", gsd: 0.6 } },
          { id: "in_m_4108730_nw_16_1_20120608_20120821", properties: { datetime: "2012-06-08T00:00:00Z", gsd: 1 } },
          { id: "in_m_4108730_nw_16_1_20120609", properties: { datetime: "2012-06-09T00:00:00Z", gsd: 1 } },
        ],
      });
    if (h === "maps.googleapis.com") {
      if (sp.get("key") !== GOOGLE_KEY) return json({ status: "REQUEST_DENIED", error_message: "The provided API key is invalid." });
      return json({ status: "OK", date: "2019-06", pano_id: "PANO1", location: { lat: PALACE.lat - 0.0002, lng: PALACE.lon }, copyright: "© Google" });
    }
    if (h === "commons.wikimedia.org" || h === "en.wikipedia.org" || h === "www.wikidata.org") {
      if (!/^DecayHarness\/\d/.test(new Headers(init?.headers).get("user-agent") ?? "")) return new Response("You are making too many requests", { status: 429 });
      if (h === "commons.wikimedia.org")
        return json({
          query: {
            pages: {
              "1": {
                title: "File:Palace Theater, Gary.jpg",
                index: 1,
                coordinates: [{ lat: PALACE.lat, lon: PALACE.lon }],
                imageinfo: [
                  {
                    thumburl: "https://upload.wikimedia.org/thumb/palace.jpg",
                    descriptionurl: "https://commons.wikimedia.org/wiki/File:Palace_Theater,_Gary.jpg",
                    extmetadata: { DateTimeOriginal: { value: "2008-06-14 10:00" }, Artist: { value: '<a href="x">A. Photographer</a>' }, LicenseShortName: { value: "CC BY-SA 3.0" } },
                  },
                ],
              },
            },
          },
        });
      if (h === "en.wikipedia.org")
        return json({ query: { pages: { "17794950": { title: "Palace Theater (Gary, Indiana)", index: 1, extract: "The Palace Theater is a 1925 movie theater, now closed, located at 791 Broadway in Gary, Indiana.", pageprops: { wikibase_item: "Q7126191" } } } } });
      if (sp.get("list") === "search") return json({ query: { search: [{ title: "Q7126191" }] } });
      if (sp.get("props") === "labels") return json({ entities: { Q1: { labels: { en: { value: "movie theater" } } }, Q2: { labels: { en: { value: "John Eberson" } } } } });
      return json({
        entities: {
          Q7126191: {
            id: "Q7126191",
            labels: { en: { value: "Palace Theater" } },
            descriptions: { en: { value: "former movie theater in Gary, Indiana" } },
            claims: {
              P31: [{ mainsnak: { datavalue: { type: "wikibase-entityid", value: { id: "Q1" } } } }],
              P1619: [{ mainsnak: { datavalue: { type: "time", value: { time: "+1925-00-00T00:00:00Z", precision: 9 } } } }],
              P3999: [{ mainsnak: { datavalue: { type: "time", value: { time: "+1972-00-00T00:00:00Z", precision: 9 } } } }],
              P84: [{ mainsnak: { datavalue: { type: "wikibase-entityid", value: { id: "Q2" } } } }],
            },
            sitelinks: { enwiki: { url: "https://en.wikipedia.org/wiki/Palace_Theater_(Gary,_Indiana)" } },
          },
        },
      });
    }
    if (h === "www.googleapis.com" && p === "/customsearch/v1") {
      if (sp.get("key") !== "GSKEY") return json({ error: { code: 400, message: "API key not valid. Please pass a valid API key.", status: "INVALID_ARGUMENT" } }, 400);
      if (sp.get("cx") === "closed") return json({ error: { code: 403, message: "This project does not have the access to Custom Search JSON API.", status: "PERMISSION_DENIED" } }, 403);
      return json({
        searchInformation: { totalResults: "1234" },
        items: [
          {
            title: "Palace Theater - <b>Gary</b>, Indiana",
            link: "https://historicgary.example/palace",
            displayLink: "historicgary.example",
            snippet: "The <b>Palace</b> opened in 1925 and closed in 1972.",
            pagemap: { metatags: [{ "article:published_time": "2019-03-02T10:00:00Z" }] },
          },
        ],
      });
    }
    if (h === "api.flickr.com") return json({ stat: "fail", code: 100, message: "Invalid API Key (Key has invalid format)" });
    if (h === "www.loc.gov" && p.startsWith("/collections/sanborn-maps"))
      return json({
        results: [
          { date: "1946", title: "Sanborn Fire Insurance Map from Gary, Lake County, Indiana.", url: "https://www.loc.gov/item/sanborn02345_006/", location_city: ["gary"] },
          { date: "1915", title: "Sanborn Fire Insurance Map from Gary, Lake County, Indiana.", url: "https://www.loc.gov/item/sanborn02345_004/", location_city: ["gary"] },
          { date: "1923-07", title: "Sanborn Fire Insurance Map from Gary, Lake County, Indiana.", url: "https://www.loc.gov/item/sanborn02345_013/", location_city: ["gary"] },
          { date: "1920", title: "Sanborn Fire Insurance Map from Hammond, Lake County, Indiana.", url: "https://www.loc.gov/item/sanborn02349_001/", location_city: ["hammond"] },
        ],
      });
    if (h === "www.loc.gov" && p.startsWith("/item/sanborn")) {
      const id = p.split("/")[2]!;
      const f = (name: string) => [
        { mimetype: "image/jpeg", url: `https://tile.loc.gov/iiif/${id}:${name}/full/pct:25/0/default.jpg` },
        { mimetype: "image/jp2", url: `https://tile.loc.gov/storage/${id}/${name}.jp2` },
      ];
      if (id.endsWith("_013")) return json({ item: { notes: ["Jul 1923.", "4 sheet(s).", "New, additional sheets."] }, resources: [] });
      const names = id.endsWith("_006") ? ["02345_02_1946-titl", "02345_02_1946-ind1", "02345_02_1946-ind2", "02345_02_1946-0201", "02345_02_1946-0207"] : ["02345_1915-titl", "02345_1915-ind1", "02345_1915-0001"];
      return json({ item: { notes: id.endsWith("_006") ? ["1946  Vol. 2.", "92 sheet(s)."] : ["1915.", "85 sheet(s)."] }, resources: [{ url: `https://www.loc.gov/resource/${id}/`, files: names.map(f) }] });
    }
    if (h === "www.loc.gov" && (p.startsWith("/search") || p.startsWith("/collections/historic-american")))
      return json({
        results: [
          { title: "Former Palace Theater, Broadway at 8th Ave., Gary, IN", date: "2023-10-09", url: "https://www.loc.gov/item/2024696182/", original_format: ["photo, print, drawing"], contributor: ["vergara, camilo j."], image_url: ["https://tile.loc.gov/vrg/20371_150px.jpg#h=150"] },
          { title: "Gary daily tribune, 1925", date: "1925", url: "https://www.loc.gov/item/x/", original_format: ["newspaper"] },
        ],
        pagination: { of: 2 },
      });
    if (h === "www.loc.gov")
      return json({
        results: [
          {
            date: "1931-07-11",
            partof_title: ["the indianapolis times (indianapolis [ind.]) 1922-1965"],
            number_page: ["0000000005"],
            url: "https://www.loc.gov/resource/sn82015313/1931-07-11/ed-1/?sp=5&q=palace",
            description: ["PALACE THEATER at Gary reopens with sound pictures"],
          },
        ],
        pagination: { of: 635 },
      });
    if (h === "archive.org") return json({ response: { numFound: 1, docs: [{ identifier: "polksgarycitydir1925", title: "Polk's Gary City Directory", year: "1925", mediatype: "texts", creator: "R.L. Polk & Co." }] } });
    if (h === "gisdata.in.gov") {
      if (p.includes("Indiana_CompositeLocator"))
        return json({
          candidates: /791 Broadway/i.test(sp.get("SingleLine") ?? "")
            ? [
                { address: "791 BROADWAY, GARY, IN, 46402", score: 100, location: { x: -87.336933, y: 41.59679 } },
                { address: "791 BROADWAY, GARY, IN, 46409", score: 100, location: { x: -87.336432, y: 41.560144 } },
              ]
            : [],
        });
      if (p.includes("IDNR_Historic_Structures"))
        return json({
          features: [
            { attributes: { objectid: 118017, shaard_id: "089-232-08078", historicname: "Palace Theatre", rating: "Outstanding" }, geometry: { x: -87.336657, y: 41.596924 } },
            { attributes: { objectid: 109145, shaard_id: "089-232-08014", historicname: "Gary Trust and Savings Bank", rating: "Demolished" }, geometry: { x: -87.3366, y: 41.5975 } },
          ],
        });
    }
    if (h === "geocoding.geo.census.gov")
      return json({ result: { addressMatches: /5th/i.test(sp.get("address") ?? "") ? [{ matchedAddress: "100 W 5TH AVE, GARY, IN, 46402", coordinates: { x: -87.3385, y: 41.6021 } }] : [] } });
    if (h === "services7.arcgis.com")
      return json({
        features: [
          {
            attributes: { objectid: 7, historical_name: "Roosevelt High School", full_address: "730 W 25th Ave", demolished: "no", const_date: -1262304000000, hist_summary: "Built in 1930 for Black students.", survey_date: 1759507200000, surveyed_by: "BHPP" },
            geometry: { x: PALACE.lon, y: PALACE.lat },
          },
        ],
      });
    if (h === "services5.arcgis.com") {
      const ring = (x: number, y: number) => [[[x - 0.0002, y - 0.0002], [x + 0.0002, y - 0.0002], [x + 0.0002, y + 0.0002], [x - 0.0002, y + 0.0002], [x - 0.0002, y - 0.0002]]];
      return json({
        features: [
          { attributes: { PARCELID: "45-08-04-479-024.000-004", LocstreetNumber: "784", Situs_Add: "784 BROADWAY", mpropertyclass: "Other retail structures", mdeededOwner: "A Person" }, geometry: { rings: ring(PALACE.lon - 0.0004, PALACE.lat) } },
          {
            attributes: { PARCELID: "45-08-03-351-007.000-004", LocstreetNumber: "765-95", Situs_Add: "765-95 BROADWAY", mpropertyclass: "Commercial Other structure", mlegalDescription: "GARY LAND CO'S 1ST SUB. BL.36", AssessorLink: "https://assessor.example/45-08-03-351-007", mdeededOwner: "Someone LLC" },
            geometry: { rings: ring(PALACE.lon + 0.0004, PALACE.lat) },
          },
        ],
      });
    }
    return new Response("not found", { status: 404 });
  }) as typeof fetch;
  return { fetchFn, calls };
}

const NOOP = "name: X\nstages:\n  done: { type: end }\n";

describe("the sources", () => {
  test("each one, from its service's own answers", async () => {
    const web = fakeWeb();
    const { engine } = await setup(NOOP, new MockBackend(), { fetch: web.fetchFn });
    engine.updateSettings({ region: "Gary, Indiana" });
    const run = (s: string, a: Record<string, unknown>) => engine.lookups.run(s, a, null);

    const aerials = await run("indiana_aerials", PALACE);
    expect(aerials.items.map((i) => i.date)).toEqual(["2005", "2013", "2017", "2018", "2023"]); // 2018: the statewide flight, not the rim raster
    expect(aerials.items[0]!.image).toContain("/Indiana_2005_Imagery/ImageServer/exportImage?bbox=");
    expect(aerials.items.find((i) => i.date === "2017")!.image).toContain("lockRasterIds%22%3A%5B3%5D");
    expect(aerials.items[0]!.libraryId).toMatch(/^src_/);
    expect((await run("indiana_aerials", { ...PALACE, from: 2015 })).items.map((i) => i.date)).toEqual(["2017", "2018", "2023"]);

    const n = await run("naip", PALACE);
    expect(n.items.map((i) => i.date)).toEqual(["2012-06-08", "2022-06-16"]); // one per year
    expect(n.items[0]!.image).toContain("/api/data/v1/item/bbox/");

    expect(await run("commons", PALACE)).toMatchObject({ items: [{ title: "Palace Theater, Gary", date: "2008-06-14", author: "A. Photographer", license: "CC BY-SA 3.0", distance: 0 }] });
    expect((await run("wikipedia", { q: "Palace Theater Gary" })).items[0]).toMatchObject({ title: "Palace Theater (Gary, Indiana)", url: "https://en.wikipedia.org/wiki/Palace_Theater_(Gary%2C_Indiana)" });
    const wd = (await run("wikidata", { q: "Palace Theater Gary" })).items[0]!;
    expect(wd.title).toBe("Palace Theater (former movie theater in Gary, Indiana)");
    expect(wd.text).toContain("instance of: movie theater");
    expect(wd.text).toContain("official closure: 1972");
    expect(wd.text).toContain("architect: John Eberson");
    // Wikimedia asks for a descriptive user agent; every Wikimedia call sent one.
    expect(web.calls.filter((c) => /wiki(media|pedia|data)/.test(c.url)).every((c) => c.headers["user-agent"]?.startsWith("DecayHarness/"))).toBe(true);

    expect((await run("loc_newspapers", { q: "palace theater", state: "Indiana", from: 1925, to: 1940 })).items[0]).toMatchObject({
      title: "The Indianapolis Times (Indianapolis [Ind.]) 1922-1965, 1931-07-11, page 5",
      url: "https://www.loc.gov/resource/sn82015313/1931-07-11/ed-1/?sp=5",
      kind: "newspaper",
    });
    expect(web.calls.find((c) => c.url.includes("loc.gov"))!.url).toContain("fa=location_state%3Aindiana");
    expect((await run("internet_archive", { q: "Gary directory" })).items[0]).toMatchObject({ url: "https://archive.org/details/polksgarycitydir1925", kind: "book" });

    const sh = await run("shaard", PALACE);
    expect(sh.items.map((i) => i.title)).toEqual(["Palace Theatre (SHAARD 089-232-08078)", "Gary Trust and Savings Bank (SHAARD 089-232-08014)"]);
    expect(sh.items[1]!.text).toContain("Survey rating: Demolished");
    expect((await run("gary_heritage_survey", PALACE)).items[0]!.text).toContain("Built: 1930-01-01");

    // The parcel whose number range holds 791 comes first; owners only when asked.
    const parcels = await run("lake_county_parcels", { address: "791 Broadway" });
    expect(parcels.items[0]!.title).toBe("Lake County parcel 45-08-03-351-007.000-004, 765-95 BROADWAY");
    expect(parcels.items[0]!.text).not.toContain("Someone LLC");
    expect((await run("lake_county_parcels", { ...PALACE, owners: "true" })).items.some((i) => i.text?.includes("Deeded owner"))).toBe(true);
    expect([inRange(791, "765-95"), inRange(791, "765-795"), inRange(801, "765-95"), inRange(784, "784")]).toEqual([true, true, false, true]);

    // Indiana's geocoder for Indiana addresses (the region is added); the Census when it has nothing.
    const g = await run("geocode", { q: "791 Broadway" });
    expect(g.query).toBe('where "791 Broadway, Gary, Indiana" is');
    expect(g.items[0]!.title).toBe("791 BROADWAY, GARY, IN, 46402");
    expect(g.notes.join(" ")).toContain("matches 2 places equally well");
    expect((await run("geocode", { q: "100 W 5th Ave, Gary, IN" })).items[0]!.data).toMatchObject({ by: "US Census geocoder" });
  });

  test("keys: refused without one, never stored in the cache or shown to the browser", async () => {
    const web = fakeWeb();
    const { engine } = await setup(NOOP, new MockBackend(), { fetch: web.fetchFn });
    expect(await engine.lookups.run("streetview", PALACE, null)).toMatchObject({ refused: true, error: "needs a Google Maps Platform API key (Settings › Sources)" });
    engine.updateSettings({ sourceKeys: { google: GOOGLE_KEY } });
    const sv = await engine.lookups.run("streetview", PALACE, null);
    expect(sv.items[0]).toMatchObject({ title: "Google Street View, imagery dated 2019-06", date: "2019-06" });
    expect(sv.items[0]!.url).toContain("pano=PANO1&heading=0");
    expect(sv.items[0]!.url).not.toContain(GOOGLE_KEY);
    expect(JSON.stringify(engine.cache.list({ limit: 500 }))).not.toContain(GOOGLE_KEY);
    expect(JSON.stringify(engine.cache.list({ limit: 500 }))).toContain("key=KEY");

    const app = createApp(engine, { version: "t", trustAll: true });
    const s = (await (await app.request("/api/settings")).json()) as { sourceKeys: Record<string, unknown> };
    expect(s.sourceKeys).toEqual({ google: true });
    // Saving the settings the browser was shown keeps the key; "" removes it.
    await app.request("/api/settings", { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({ ...s, region: "Gary, Indiana" }) });
    expect(engine.settings.key("google")).toBe(GOOGLE_KEY);
    const sources = (await (await app.request("/api/sources")).json()) as { id: string; keySet?: boolean; enabled: boolean }[];
    expect(sources.find((x) => x.id === "streetview")).toMatchObject({ keySet: true, enabled: true });
    engine.updateSettings({ sourceKeys: { google: "" }, disabledSources: ["naip"] });
    expect(engine.settings.key("google")).toBeUndefined();
    expect(await engine.lookups.run("naip", PALACE, null)).toMatchObject({ refused: true, error: "this source is turned off (Settings › Sources)" });
    // A service's own refusal is a failure, with its message.
    engine.updateSettings({ sourceKeys: { flickr: "abc" } });
    expect(await engine.lookups.run("flickr", PALACE, null)).toMatchObject({ refused: false, error: "Flickr: Invalid API Key (Key has invalid format)" });
    expect(await engine.lookups.run("nope", {}, null)).toMatchObject({ refused: true });
  });
});

describe("Sanborn maps and the Library of Congress", () => {
  test("atlases of the subject's town, sheet links, and the catalogue (newspapers left to their own source)", async () => {
    const web = fakeWeb();
    const { engine } = await setup(NOOP, new MockBackend(), { fetch: web.fetchFn });
    engine.updateSettings({ region: "Gary, Indiana" });
    const atlases = await engine.lookups.run("sanborn", {}, null);
    expect(atlases.query).toBe("Sanborn atlases of Gary, Indiana");
    expect(atlases.items.map((i) => i.title)).toEqual([
      "Sanborn map of Gary, Indiana, 1915 (85 sheets)",
      "Sanborn map of Gary, Indiana, 1923-07 (4 sheets)",
      "Sanborn map of Gary, Indiana, 1946, vol. 2 (92 sheets)",
    ]); // not Hammond's
    expect(atlases.items[2]!.text).toContain("Street index (address → sheet): https://www.loc.gov/resource/sanborn02345_006/?sp=2 ; https://www.loc.gov/resource/sanborn02345_006/?sp=3");
    expect(atlases.items[1]!.text).toContain("Not scanned");
    expect(atlases.items[0]!.kind).toBe("map");
    expect(web.calls.find((c) => c.url.includes("sanborn-maps"))!.url).toContain("fa=location_state%3Aindiana");
    const sheet = await engine.lookups.run("Sanborn maps", { sheet: 207, address: "791 Broadway, Gary, IN 46402" }, null);
    expect(sheet.items.find((i) => i.date === "1946")).toMatchObject({ title: "Sanborn map of Gary, Indiana, 1946, vol. 2 (92 sheets): sheet 207", url: "https://www.loc.gov/resource/sanborn02345_006/?sp=5" });
    expect(sheet.items.find((i) => i.date === "1915")!.text).toContain("Sheet 207 isn't in this volume.");
    expect((await engine.lookups.run("sanborn", { state: "Indiana" }, null)).error).toBeUndefined(); // the region gives the town

    const found = await engine.lookups.run("loc", { q: "Palace Theater Gary", format: "photo", state: "IN" }, null);
    expect(found.items).toEqual([expect.objectContaining({ title: "Former Palace Theater, Broadway at 8th Ave., Gary, IN", kind: "photograph", author: "vergara, camilo j.", image: "https://tile.loc.gov/vrg/20371_150px.jpg" })]);
    expect(decodeURIComponent(web.calls.at(-1)!.url.replace(/\+/g, " "))).toContain("fa=original-format:photo, print, drawing|location_state:indiana");
    await engine.lookups.run("loc", { q: "Gary", format: "habs" }, null);
    expect(web.calls.at(-1)!.url).toContain("/collections/historic-american-buildings-landscapes-and-engineering-records/");
  });

  test("decay_lookup: names as people say them, several at once, and the list when it's unclear", async () => {
    const web = fakeWeb();
    const { engine } = await setup(NOOP, new MockBackend(), { fetch: web.fetchFn });
    expect(["aerial", "Aerial photos", "street view", "newspapers", "Library of Congress", "Sanborn", "fire insurance maps", "photos", "parcels", "aerial photos please", "lake", "decay_shaard"].map(resolveSource)).toEqual([
      "indiana_aerials",
      "indiana_aerials",
      "streetview",
      "loc_newspapers",
      "loc",
      "sanborn",
      "sanborn",
      "commons",
      "lake_county_parcels",
      "indiana_aerials",
      "lake_county_parcels",
      "shaard",
    ]);
    expect(resolveSource("loc_")).toBe("loc");
    expect(resolveSource("banana")).toBeUndefined();
    const list = await engine.lookupTool(null, {});
    expect(list).toContain("- `indiana_aerials`: Indiana aerial photos (IndianaMap). Needs a place; Indiana.");
    expect(list).toContain("- `sanborn`: Sanborn fire insurance maps (Library of Congress). Needs a town");
    expect(await engine.lookupTool(null, { source: "list" })).toBe(list);
    const unknown = await engine.lookupTool(null, { source: "aerial imagery of the moon" });
    expect(unknown).toContain("**Indiana aerial photos (IndianaMap)**"); // resolved: "aerial" (and it needs a place)
    const nope = await engine.lookupTool(null, { source: "banana" });
    expect(nope).toContain('There\'s no source called "banana"');
    expect(nope).toContain("- `naip`");
    const both = await engine.lookupTool(null, { source: "aerial, shaard", ...PALACE });
    expect(both).toContain("Aerial photograph, 2005");
    expect(both).toContain("Palace Theatre (SHAARD 089-232-08078)");
    expect(await engine.lookupTool(null, { sources: ["wikidata", "internet_archive"], q: "Palace Theater Gary" })).toContain("polksgarycitydir1925");
  });
});

describe("Google web search", () => {
  test("results with snippets; both settings needed; the key kept out of the cache; Google's refusals explained", async () => {
    const web = fakeWeb();
    const { engine } = await setup(NOOP, new MockBackend(), { fetch: web.fetchFn });
    expect(await engine.lookups.run("google", { q: "Palace Theater Gary" }, null)).toMatchObject({ source: "google_search", refused: true, error: "needs a Google Custom Search API key and a Programmable Search Engine ID (Settings › Sources)" });
    engine.updateSettings({ sourceKeys: { google_search: "GSKEY", google_cx: "engine1" } });
    expect(engine.lookups.catalog().find((s) => s.id === "google_search")).toMatchObject({ keySet: true });
    const r = await engine.lookups.run("web search", { q: "Palace Theater Gary", site: "historicgary.example", limit: 5 }, null);
    expect(r.items).toEqual([
      expect.objectContaining({ title: "Palace Theater - Gary, Indiana", url: "https://historicgary.example/palace", date: "2019-03-02", publisher: "historicgary.example", text: "The Palace opened in 1925 and closed in 1972.", kind: "website" }),
    ]);
    expect(r.query).toBe('Google results for "Palace Theater Gary" on historicgary.example');
    const call = web.calls.find((c) => c.url.includes("customsearch"))!.url;
    expect(call).toContain("siteSearch=historicgary.example");
    expect(call).toContain("num=5");
    expect(JSON.stringify(engine.cache.list({ limit: 500 }))).not.toContain("GSKEY");
    engine.updateSettings({ sourceKeys: { google_cx: "closed" } });
    expect((await engine.lookups.run("google_search", { q: "x" }, null)).error).toContain("closed to new customers and ends on 1 January 2027");
    const app = createApp(engine, { version: "t", trustAll: true });
    expect(((await (await app.request("/api/settings")).json()) as { sourceKeys: unknown }).sourceKeys).toEqual({ google_search: true, google_cx: true });
  });
});

describe("lookups in a run", () => {
  test("a lookup stage per subject: the conversation, the dossier, the library, and the writer sees it; decay_lookup too", async () => {
    const web = fakeWeb();
    const yaml = `name: Procedural
stages:
  aerials:
    type: lookup
    title: Aerial photos
    source: indiana_aerials
    args: { from: 2000 }
    on: { found: survey, empty: survey, error: survey }
  survey:
    type: lookup
    title: Historic survey
    source: shaard
    args: { q: "\${subject.name}" }
    each: run
    on: { found: write, empty: write }
  write:
    type: agent
    role: worker
    prompt: Write it from the dossier.
    on: { submitted: done }
  done: { type: end }
`;
    expect(loadPipeline(yaml).diagnostics.filter((d) => d.severity === "error")).toEqual([]);
    expect(loadPipeline(yaml.replace("source: shaard", "source: nowhere")).diagnostics.some((d) => d.severity === "error")).toBe(true);
    const { engine, store } = await setup({ p: yaml }, new MockBackend(), { fetch: web.fetchFn, guidesDir: join(import.meta.dir, "..", "guides") });
    const run = await engine.createRun({
      pipelineId: "p",
      title: "Palace Theater",
      issue: "",
      subjects: [{ name: "Palace Theater", kind: "building", address: "791 Broadway" }, { name: "Nowhere Place", kind: "building" }],
      seed: { pages: [{ name: "Palace Theater", kind: "building", shapes: [{ role: "footprint", geometry: { type: "Point", coordinates: [PALACE.lon, PALACE.lat] } }] }, { name: "Nowhere Place", kind: "building" }] },
    });
    const done = await until(engine, run.id, "succeeded", "failed");
    expect(done.status).toBe("succeeded");
    expect(store.visits(run.id).map((v) => `${v.stage}:${v.outcome}`)).toEqual(["aerials:found", "survey:found", "write:submitted"]);
    const entry = store.log(run.id).find((e) => e.kind === "lookup")!;
    expect(entry.body).toContain("### Palace Theater");
    expect(entry.body).toContain("Aerial photograph, 2005 (IndianaMap)");
    expect(entry.body).toContain("### Nowhere Place");
    expect(entry.body).toContain("Failed: needs a place");
    expect(entry.data).toMatchObject({ source: "indiana_aerials", found: 5, failed: 1 });
    const dossier = readFileSync(join(done.workspace, "DOSSIER.md"), "utf8");
    expect(dossier).toContain("## Aerial photos · Palace Theater");
    expect(dossier).toContain("## Historic survey");
    expect(dossier).toContain("Palace Theatre (SHAARD 089-232-08078)");
    // The writer's first turn has both lookups in its conversation, and knows about decay_lookup.
    const prompt = store.activity(run.id, { stage: "write" }).find((a) => a.kind === "prompt")!.body;
    expect(prompt).toContain("Palace Theatre (SHAARD 089-232-08078)");
    expect(prompt).toContain("`decay_lookup`");
    expect(prompt).toContain("DOSSIER.md");
    expect(engine.library.search("", { origin: "lookup", limit: 50 }).length).toBeGreaterThanOrEqual(6);

    // An agent's own lookup: the subject's name filled in, added to the dossier.
    const out = await engine.handleTool(run.id, "decay_lookup", { source: "wikidata" });
    expect(out).toContain("official closure: 1972");
    expect(out).toContain("Also added to DOSSIER.md");
    expect(readFileSync(join(done.workspace, "DOSSIER.md"), "utf8")).toContain('## Wikidata: items matching "Palace Theater"');
    expect(await engine.handleTool(run.id, "decay_lookup", {})).toContain("The sources `decay_lookup` can query");

    // The same over MCP and HTTP.
    const app = createApp(engine, { version: "t", trustAll: true });
    const mcp = async (name: string, args: Record<string, unknown>) =>
      ((await (await app.request("/mcp", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }) })).json()) as any).result.content[0].text as string;
    expect(await mcp("list_sources", {})).toContain('"id": "indiana_aerials"');
    expect(await mcp("lookup", { source: "shaard", run: run.id })).toContain("Palace Theatre");
    const http = (await (await app.request("/api/lookup", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ source: "internet_archive", q: "Gary" }) })).json()) as { items: unknown[] };
    expect(http.items).toHaveLength(1);
    expect(existsSync(join(done.workspace, "DOSSIER.md"))).toBe(true);
  });

  test("nothing found is empty, every lookup failing is error", async () => {
    const web = fakeWeb();
    const yaml = (source: string) => `name: L\nstages:\n  l: { type: lookup, source: ${source}, on: { found: yes, empty: none, error: broke } }\n  yes: { type: end }\n  none: { type: end }\n  broke: { type: end, status: failure }\n`;
    const { engine, store } = await setup({ a: yaml("geocode"), b: yaml("lake_county_parcels") }, new MockBackend(), { fetch: web.fetchFn });
    const a = await engine.createRun({ pipelineId: "a", title: "Nowhere", issue: "", subjects: [{ name: "Nowhere", address: "1 Nowhere Road, Indiana" }] });
    await until(engine, a.id, "succeeded", "failed");
    expect(store.visits(a.id).map((v) => v.outcome)).toEqual(["empty"]);
    const b = await engine.createRun({ pipelineId: "b", title: "Unplaced", issue: "" });
    expect((await until(engine, b.id, "succeeded", "failed")).status).toBe("failed");
    expect(store.log(b.id).find((e) => e.kind === "lookup")!.body).toContain("needs a place");
  });
});
