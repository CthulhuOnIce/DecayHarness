/** Fakes of the services lookups use, answering like the real ones. */
export const PALACE = { lat: 41.596924, lon: -87.336657 };
export const GOOGLE_KEY = "AIzaFAKEKEY123";

/** A fake of every service the sources use, answering like the real ones (shapes taken from live responses). */
export function fakeWeb() {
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
    // Lake County's own aerial flights: a pixel value inside the county, nothing outside it.
    if (h === "lcsogis.lakecountyin.org" && p.endsWith("/MapServer/identify")) {
      const [x, y] = (sp.get("geometry") ?? "").split(",").map(Number);
      const inside = x! > -87.53 && x! < -87.21 && y! > 41.2 && y! < 41.77;
      return json({ results: inside ? [{ layerId: 0, layerName: "LakeIN.tif", attributes: { "Stretch.Pixel Value": "132" } }] : [] });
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
    // The newer sources: nothing at the place unless a test says otherwise.
    if (h === "tnmaccess.nationalmap.gov") return json({ total: 0, items: [] });
    if (h === "query.wikidata.org") return json({ results: { bindings: [] } });
    if (h === "babel.hathitrust.org") return new Response("<html><body>No results</body></html>", { headers: { "content-type": "text/html" } });
    if (h === "api.dp.la") return json({ count: 0, docs: [] });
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
      // The statewide parcel layers, a year each: no address before 2019, then the range.
      if (p === "/server/rest/services/Hosted")
        return json({ services: ["Hosted/Parcels_Boundaries_of_Indiana_2013", "Hosted/Parcel_Boundaries_of_Indiana_2018", "Hosted/Parcel_Boundaries_2019", "Hosted/Parcel_Boundaries_of_Indiana_Current", "Hosted/Parcels_Dissolved", "Hosted/IDNR_Historic_Structures"].map((name) => ({ name, type: "FeatureServer" })) });
      const layer = /\/Hosted\/(Parcels?_Boundaries(?:_of_Indiana)?_(\d{4}|Current))\/FeatureServer(\/\d+)?(\/query)?$/.exec(p);
      if (layer) {
        if (!layer[4]) return json({ layers: [{ id: 3 }] });
        const year = layer[2]!;
        const a: Record<string, unknown> = { permanent_identifier: "45-08-03-351-007.000-004", parcel_id: "450803351007000004", assessment_year: year === "Current" ? 2025 : Number(year), class_code_2: "640" };
        if (year === "2019") Object.assign(a, { prop_add: "765-95 BROADWAY", prop_city: "GARY" });
        if (year === "Current") Object.assign(a, { prop_add: "791 BROADWAY", prop_city: "GARY", dlgf_prop_class_code: "499" });
        return json({ features: [{ attributes: a }] });
      }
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
    if (h === "annotations.allmaps.org")
      return json({
        items: [
          {
            id: "https://annotations.allmaps.org/maps/aaaa1111bbbb2222",
            target: { source: { id: "https://iiif.example.org/sanborn/sheet12", width: 4000, height: 5000, partOf: [{ type: "Canvas", partOf: [{ id: "https://iiif.example.org/sanborn/manifest.json", type: "Manifest" }] }], provider: [{ label: { none: ["Library of Congress"] } }] } },
            body: {
              features: [
                { properties: { resourceCoords: [0, 0] }, geometry: { coordinates: [PALACE.lon - 0.002, PALACE.lat + 0.002] } },
                { properties: { resourceCoords: [4000, 0] }, geometry: { coordinates: [PALACE.lon + 0.002, PALACE.lat + 0.002] } },
                { properties: { resourceCoords: [0, 5000] }, geometry: { coordinates: [PALACE.lon - 0.002, PALACE.lat - 0.002] } },
                { properties: { resourceCoords: [4000, 5000] }, geometry: { coordinates: [PALACE.lon + 0.002, PALACE.lat - 0.002] } },
              ],
            },
          },
          {
            id: "https://annotations.allmaps.org/maps/ffff",
            target: { source: { id: "https://iiif.example.org/world", width: 100, height: 100 } },
            body: { features: [[-170, 80, 0, 0], [170, 80, 100, 0], [-170, -80, 0, 100]].map(([x, y, a, b]) => ({ properties: { resourceCoords: [a, b] }, geometry: { coordinates: [x, y] } })) },
          },
        ],
      });
    if (h === "iiif.example.org" && p.endsWith("manifest.json"))
      return json({ label: { en: ["Insurance maps of Gary, Lake County, Indiana. Sheet 12"] }, metadata: [{ label: { en: ["Date"] }, value: { en: ["1925"] } }], homepage: [{ id: "https://www.loc.gov/item/sanborn02383_005/" }], rights: "http://rightsstatements.org/vocab/NoC-US/1.0/" });
    if (h === "overpass-api.openhistoricalmap.org")
      return json({
        elements: [
          { type: "way", id: 1, center: { lat: PALACE.lat + 0.00003, lon: PALACE.lon }, tags: { amenity: "theatre", building: "yes", name: "Palace Theater", start_date: "1925", end_date: "2009" } },
          { type: "way", id: 2, center: { lat: PALACE.lat, lon: PALACE.lon + 0.0004 }, tags: { highway: "primary" } },
          { type: "way", id: 3, center: { lat: PALACE.lat - 0.0003, lon: PALACE.lon }, tags: { building: "yes", end_date: "2013" } },
        ],
      });
    if (h === "newspapers.library.in.gov") {
      if (sp.get("txq")?.includes("blocked")) return new Response("<html><title>Just a moment...</title></html>", { status: 403 });
      return new Response(
        `<html><body><p>Results 1 - 2 of 2 matching articles</p>
        <div class="result"><a href="/?a=d&amp;d=GPT19250512-01.1.3&amp;e=-------en-20">Palace Theater Opens Tonight</a> <span>Gary Post-Tribune, 12 May 1925</span>
        <div class="snippet">The new <b>Palace</b> <b>Theater</b> on Broadway opens its doors tonight to the public.</div></div>
        <div class="result"><a href="/?a=d&amp;d=GPT19721101-01.1.7&amp;e=-------en-20">Palace Closes</a> <div class="snippet">The <b>Palace</b> closed its doors.</div></div>
        <a href="/?a=d&amp;d=GPT19721101-01.1.7&amp;e=-------en-20">Palace Closes</a>
        </body></html>`,
        { headers: { "content-type": "text/html" } },
      );
    }
    return new Response("not found", { status: 404 });
  }) as typeof fetch;
  return { fetchFn, calls };
}
