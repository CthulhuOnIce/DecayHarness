/**
 * Dated aerial photographs of the place, cropped to the footprint: Indiana's
 * orthophotography (IndianaMap), Lake County's own flights (1978 onward), and USDA's NAIP (through Microsoft's Planetary
 * Computer, which keeps every year). Each crop is a stable image URL, so it
 * can be shown, cited and put in images.md.
 */
import type { BBox } from "../../core/geo";
import { type LookupItem, type SourceImpl } from "./types";
import { boxAround, cropSize, enc, inYears, needPlace } from "./util";
import { yourMaps } from "./mymaps";

export const INDIANA_IMAGERY = "https://di-ingov.img.arcgis.com/arcgis/rest/services/DynamicWebMercator";

/** One service per flight year (statewide), checked at the spot; and services that hold several years. */
const YEARLY = [
  { year: "1970s", service: "Indiana_1970s_Imagery" },
  // USDA NRCS's 1998 statewide flight (black and white).
  { year: "1998", service: "NRCS_1998" },
  ...["2005", "2011", "2012", "2013", "2014", "2015", "2016", "2017", "2018", "2019", "2021", "2022", "2023", "2024", "2025", "2026"].map((year) => ({ year, service: `Indiana_${year}_Imagery` })),
  // Counties' own 2024 flights, where they flew one.
  { year: "2024", service: "Indiana_County_Collect_2024_Imagery" },
];
const MULTI = ["Lake_Michigan_Rim_Historical_Imagery"];

/** Lake County, Indiana's own countywide flights, served live by the county's GIS (lcsogis.lakecountyin.org). */
export const LAKE_COUNTY_GIS = "https://lcsogis.lakecountyin.org/server/rest/services";
const COUNTY = ["1978", "1980", "1998", "2013", "2018", "2022", "2023"].map((year) => ({ year, service: `${year}_Lake_County_Aerial`, county: "Lake" }));
const COUNTY_PUBLISHER = "Lake County, Indiana, Surveyor's Office";

const exportUrl = (service: string, b: BBox, size: [number, number], lock?: number[]) =>
  `${INDIANA_IMAGERY}/${service}/ImageServer/exportImage?bbox=${b.map((x) => x.toFixed(6)).join(",")}&bboxSR=4326&imageSR=3857&size=${size.join(",")}&format=jpg&f=image` +
  (lock ? `&mosaicRule=${enc(JSON.stringify({ mosaicMethod: "esriMosaicLockRaster", lockRasterIds: lock }))}` : "");

export const indianaAerials: SourceImpl = async (q, ctx) => {
  const c = needPlace(q);
  const box = boxAround(q, Number(q.args.pad) || 60);
  const size = cropSize(box);
  const point = enc(JSON.stringify({ x: c[0], y: c[1], spatialReference: { wkid: 4326 } }));
  const items: LookupItem[] = [];
  const notes: string[] = [];
  const yearly = async (y: (typeof YEARLY)[number]) => {
    try {
      const d = await ctx.json<{ value?: string; error?: { message?: string } }>(
        `${INDIANA_IMAGERY}/${y.service}/ImageServer/identify?geometry=${point}&geometryType=esriGeometryPoint&returnGeometry=false&returnCatalogItems=false&f=json`,
      );
      if (d.error || !d.value || /nodata/i.test(d.value)) return;
      items.push(item(y.year, y.service, exportUrl(y.service, box, size)));
    } catch (err) {
      notes.push(`${y.year}: ${(err as Error).message}`);
    }
  };
  const multi = async (service: string) => {
    try {
      const env = `${c[0] - 0.0001},${c[1] - 0.0001},${c[0] + 0.0001},${c[1] + 0.0001}`;
      const d = await ctx.json<{ features?: { attributes: { OBJECTID: number; Name: string } }[] }>(
        `${INDIANA_IMAGERY}/${service}/ImageServer/query?geometry=${env}&geometryType=esriGeometryEnvelope&inSR=4326&spatialRel=esriSpatialRelIntersects&where=Category%3D1&outFields=OBJECTID,Name&returnGeometry=false&f=json`,
      );
      for (const f of d.features ?? []) {
        const year = /(19\d\d|20\d\d)/.exec(f.attributes.Name)?.[1];
        if (year) items.push(item(year, service, exportUrl(service, box, size, [f.attributes.OBJECTID]), f.attributes.Name));
      }
    } catch (err) {
      notes.push(`${service}: ${(err as Error).message}`);
    }
  };
  // The county's flights: identify answers with a pixel value where the flight covers the point, nothing outside the county.
  const county = async (y: (typeof COUNTY)[number]) => {
    try {
      const ext = `${c[0] - 0.01},${c[1] - 0.01},${c[0] + 0.01},${c[1] + 0.01}`;
      const d = await ctx.json<{ results?: unknown[]; error?: { message?: string } }>(
        `${LAKE_COUNTY_GIS}/${y.service}/MapServer/identify?geometry=${c[0]},${c[1]}&geometryType=esriGeometryPoint&sr=4326&layers=all&tolerance=0&mapExtent=${ext}&imageDisplay=400,400,96&returnGeometry=false&f=json`,
      );
      if (d.error || !d.results?.length) return;
      const image = `${LAKE_COUNTY_GIS}/${y.service}/MapServer/export?bbox=${box.map((x) => x.toFixed(6)).join(",")}&bboxSR=4326&imageSR=3857&size=${size.join(",")}&format=jpg&f=image`;
      items.push({
        title: `Aerial photograph, ${y.year} (${y.county} County, Indiana)`,
        date: y.year,
        url: image,
        image,
        kind: "photograph",
        publisher: COUNTY_PUBLISHER,
        license: `${y.county} County, Indiana, ${y.year} aerial photography. Credit: ${COUNTY_PUBLISHER}.`,
        text: `The county's ${y.year} countywide flight, cropped to the subject.`,
        data: { service: y.service, county: y.county },
      });
    } catch (err) {
      notes.push(`${y.county} County ${y.year}: ${(err as Error).message}`);
    }
  };
  // A few at a time: the state's server is shared.
  const jobs = [...YEARLY.map((y) => () => yearly(y)), ...MULTI.map((s) => () => multi(s)), ...COUNTY.map((y) => () => county(y))];
  for (let i = 0; i < jobs.length; i += 6) await Promise.all(jobs.slice(i, i + 6).map((j) => j()));
  // Your own aerials that show the place.
  const mine = await yourMaps(q, "aerial", Number(q.args.pad) || 60);
  // A county flight you already added yourself (converted from the county's download) isn't shown twice.
  const yours = new Set(mine.items.filter((it) => /\b(lake) county\b/i.test(it.title)).map((it) => String(it.date).slice(0, 4)));
  // One photo per year from each publisher (the state's statewide flight before its others), oldest first.
  const byYear = new Map<string, LookupItem>();
  for (const it of items) {
    if (it.publisher === COUNTY_PUBLISHER && yours.has(String(it.date))) continue;
    const k = `${it.date}|${it.publisher}`;
    const have = byYear.get(k);
    if (!have || (have.data?.raster && !it.data?.raster)) byYear.set(k, it);
  }
  const list = [...mine.items, ...inYears([...byYear.values()], q)].sort((a, b) => String(a.date).localeCompare(String(b.date)) || String(a.publisher).localeCompare(String(b.publisher)));
  return { query: `aerial photos at ${c[1].toFixed(5)}, ${c[0].toFixed(5)}`, items: list.slice(0, Math.max(q.limit, 40)), notes: [...mine.notes, ...notes] };
};

function item(year: string, service: string, image: string, raster?: string): LookupItem {
  return {
    title: `Aerial photograph, ${year} (IndianaMap${raster ? `, ${raster}` : ""})`,
    date: year,
    url: image,
    image,
    kind: "photograph",
    publisher: "State of Indiana, IndianaMap orthophotography",
    license: "Public (State of Indiana)",
    text: `Orthophoto from the ${service.replace(/_/g, " ")} service, cropped to the subject.`,
    data: { service, ...(raster ? { raster } : {}) },
  };
}

const PC = "https://planetarycomputer.microsoft.com/api";

export const naip: SourceImpl = async (q, ctx) => {
  const c = needPlace(q);
  const box = boxAround(q, Number(q.args.pad) || 80);
  const size = cropSize(box, 600);
  const at = `${c[0] - 0.0001},${c[1] - 0.0001},${c[0] + 0.0001},${c[1] + 0.0001}`;
  const d = await ctx.json<{ features?: { id: string; properties: { datetime?: string; gsd?: number; "naip:year"?: string } }[] }>(
    `${PC}/stac/v1/search?collections=naip&bbox=${at}&limit=1000`,
    { timeoutMs: 40_000 },
  );
  const seen = new Set<string>();
  const items: LookupItem[] = [];
  for (const f of (d.features ?? []).sort((a, b) => String(a.properties.datetime).localeCompare(String(b.properties.datetime)))) {
    const date = String(f.properties.datetime ?? "").slice(0, 10);
    const year = date.slice(0, 4);
    if (!year || seen.has(year)) continue;
    seen.add(year);
    const image = `${PC}/data/v1/item/bbox/${box.map((x) => x.toFixed(6)).join(",")}/${size[0]}x${size[1]}.jpg?collection=naip&item=${enc(f.id)}&assets=image&asset_bidx=image%7C1%2C2%2C3`;
    const gsd = f.properties.gsd ? `${Math.round(f.properties.gsd * 100) / 100} m` : "";
    items.push({
      title: `NAIP aerial photograph, ${date}${gsd ? ` (${gsd})` : ""}`,
      date,
      url: image,
      image,
      kind: "photograph",
      publisher: "USDA Farm Production and Conservation, National Agriculture Imagery Program",
      license: "Public domain (USDA)",
      text: `NAIP scene ${f.id}, cropped to the subject.`,
      data: { item: f.id },
    });
  }
  return { query: `NAIP at ${c[1].toFixed(5)}, ${c[0].toFixed(5)}`, items: inYears(items, q).slice(0, Math.max(q.limit, 20)) };
};
