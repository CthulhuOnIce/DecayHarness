/**
 * More places to look: USGS historical topographic maps (cropped at the place,
 * every edition), National Register of Historic Places listings (through
 * Wikidata, with NPGallery's record and nomination), DPLA (Indiana Memory and
 * the other state hubs' photographs, postcards and documents) and HathiTrust's
 * full text (directories, county histories, trade journals).
 */
import { existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { download } from "../maps/download";
import { type Affine, type XY, apply, fitAffine, invert, toMerc } from "../maps/geo";
import { readGeoTiff } from "../maps/geotiff";
import type { MapLibrary } from "../maps/library";
import { cropUrl } from "./mymaps";
import { type LookupItem, LookupRefused, type SourceImpl } from "./types";
import { clip, enc, inYears, needPlace, needText, stripHtml } from "./util";

// --- USGS historical topographic maps ---------------------------------------

let topo: { library: MapLibrary; fetch: typeof fetch } | null = null;
/** Where quads are kept and cropped (beside your maps), and how they're downloaded. */
export function useTopo(library: MapLibrary | null, fetchFn: typeof fetch) {
  topo = library ? { library, fetch: fetchFn } : null;
}

const TNM = "https://tnmaccess.nationalmap.gov/api/v1/products";

interface TnmItem {
  title: string;
  sourceId: string;
  downloadURL?: string;
  moreInfo?: string;
  metaUrl?: string;
  publicationDate?: string;
  sizeInBytes?: number;
  boundingBox?: { minX: number; maxX: number; minY: number; maxY: number };
}

/** The quad around the point: downloaded once, its placement fitted around the point (exact to well under a metre there). */
async function cropQuad(it: TnmItem, lon: number, lat: number, radius: number): Promise<{ file: string } | null> {
  if (!topo || !it.downloadURL) return null;
  const dir = join(topo.library.dir, "topo");
  mkdirSync(dir, { recursive: true });
  const name = `${it.sourceId.replace(/[^\w-]/g, "")}.tif`;
  const path = join(dir, name);
  if (!existsSync(path)) await download(topo.fetch, it.downloadURL, path, it.sizeInBytes ? { size: it.sizeInBytes } : {});
  const info = readGeoTiff(path);
  // A first guess from the corners, then a fit in a window around the point.
  const corners: XY[] = [
    [0, 0],
    [info.width, 0],
    [info.width, info.height],
    [0, info.height],
  ];
  const rough = fitAffine(corners, corners.map(([x, y]) => toMerc(info.toLonLat(x, y))));
  const [px, py] = apply(invert(rough), toMerc([lon, lat]));
  if (px < 0 || py < 0 || px > info.width || py > info.height) return null;
  const w = 600;
  const from: XY[] = [];
  for (const dx of [-w, 0, w]) for (const dy of [-w, 0, w]) from.push([px + dx, py + dy]);
  const affine: Affine = fitAffine(from, from.map(([x, y]) => toMerc(info.toLonLat(x, y))));
  const crop = await topo.library.crop({ id: `topo-${it.sourceId}`, name: it.title, tif: `topo/${name}`, width: info.width, height: info.height, affine, outline: [] }, lon, lat, radius);
  return crop ? { file: crop.file } : null;
}

export const usgsTopo: SourceImpl = async (q, ctx) => {
  const [lon, lat] = needPlace(q);
  const d = 0.0005;
  // The National Map's search often times out at first (its gateway gives up after 30 s): ask again.
  let res: { items?: TnmItem[]; total?: number; message?: string } = {};
  for (let attempt = 0; attempt < 4 && !res.items; attempt++) {
    if (attempt) await Bun.sleep(2000 * attempt);
    try {
      res = await ctx.json(`${TNM}?datasets=${enc("Historical Topographic Maps")}&bbox=${lon - d},${lat - d},${lon + d},${lat + d}&prodFormats=GeoTIFF&max=100${attempt ? `&try=${attempt}` : ""}`, { timeoutMs: 60_000 });
    } catch (err) {
      res = { message: (err as Error).message };
    }
    if (!res.items && !/timed out|timeout|50[234]/i.test(res.message ?? "")) break;
  }
  if (!res.items) throw new Error(`the National Map didn't answer (${res.message ?? "no results"})`);
  const maxScale = Number(q.args.max_scale) || 62_500;
  const seen = new Set<string>();
  const quads = res.items
    .map((it) => ({ it, scale: Number(/1:(\d+)/.exec(it.title)?.[1] ?? 0), year: /\b(1[89]\d\d|20\d\d)\b/.exec(it.title)?.[1] }))
    .filter((x) => x.scale && x.scale <= maxScale && x.year)
    // One sheet per edition: the same quad and year printed more than once is one map.
    .filter((x) => {
      const k = `${x.it.title}`;
      if (seen.has(k)) return false;
      seen.add(k);
      return true;
    })
    .sort((a, b) => Number(a.year) - Number(b.year) || a.scale - b.scale);
  const notes: string[] = [];
  if (!quads.length) notes.push(res.items.length ? `Only smaller-scale maps (above 1:${maxScale.toLocaleString("en-US")}) cover the place; give max_scale to include them.` : "No USGS topographic map covers the place.");
  const radius = Number(q.args.radius) || 400;
  const items: LookupItem[] = [];
  for (const { it, scale, year } of inYears(quads.map((x) => ({ ...x, date: x.year })), q).slice(0, q.limit)) {
    const quad = /Quadrangle for ([^,]+, [A-Z]{2})/.exec(it.title)?.[1] ?? it.title;
    let image: string | undefined;
    try {
      const c = await cropQuad(it, lon, lat, radius);
      if (c) image = cropUrl(c.file);
    } catch (err) {
      notes.push(`${quad} ${year}: couldn't crop it (${(err as Error).message})`);
    }
    items.push({
      title: `USGS topographic map, ${quad}, ${year} (1:${scale.toLocaleString("en-US")})`,
      date: year,
      url: it.moreInfo?.startsWith("http") ? it.moreInfo : (it.metaUrl ?? it.downloadURL),
      ...(image ? { image } : {}),
      kind: "map",
      publisher: "U.S. Geological Survey",
      license: "Public domain (U.S. Government work)",
      text: `${it.title}. ${image ? `Cropped to ${radius} m around the place.` : "Not cropped."} The whole sheet: ${it.downloadURL ?? ""}`,
      data: { scale, quad, sourceId: it.sourceId, download: it.downloadURL },
    });
  }
  return { query: `USGS topographic maps at ${lat.toFixed(5)}, ${lon.toFixed(5)}`, items, notes };
};

// --- National Register of Historic Places -------------------------------------

const SPARQL = "https://query.wikidata.org/sparql";

export const nrhp: SourceImpl = async (q, ctx) => {
  const fields = `?item ?itemLabel ?ref ?coord ?listed ?address`;
  const tail = `?item wdt:P649 ?ref . OPTIONAL { ?item wdt:P625 ?coord } OPTIONAL { ?item wdt:P6375 ?address } OPTIONAL { ?item p:P1435 ?st . ?st ps:P1435 wd:Q19558910 . OPTIONAL { ?st pq:P580 ?listed } } SERVICE wikibase:label { bd:serviceParam wikibase:language "en". }`;
  let query: string;
  let what: string;
  if (q.center) {
    const [lon, lat] = q.center;
    const km = Math.min(5, (Number(q.radius) || 1000) / 1000);
    query = `SELECT ${fields} ?dist WHERE { SERVICE wikibase:around { ?item wdt:P625 ?coord . bd:serviceParam wikibase:center "Point(${lon} ${lat})"^^geo:wktLiteral . bd:serviceParam wikibase:radius "${km}" . bd:serviceParam wikibase:distance ?dist . } ${tail} } ORDER BY ?dist LIMIT 60`;
    what = `National Register listings within ${km} km of ${lat.toFixed(5)}, ${lon.toFixed(5)}`;
  } else {
    const text = needText(q);
    const hits = await ctx.json<{ query?: { search?: { title: string }[] } }>(`https://www.wikidata.org/w/api.php?action=query&list=search&srsearch=${enc(`haswbstatement:P649 ${text}`)}&srlimit=20&format=json`);
    const ids = (hits.query?.search ?? []).map((s) => s.title).filter((t) => /^Q\d+$/.test(t));
    if (!ids.length) return { query: `National Register listings named "${text}"`, items: [] };
    query = `SELECT ${fields} WHERE { VALUES ?item { ${ids.map((i) => `wd:${i}`).join(" ")} } ${tail} }`;
    what = `National Register listings named "${text}"`;
  }
  const r = await ctx.json<{ results: { bindings: Record<string, { value: string }>[] } }>(`${SPARQL}?format=json&query=${enc(query)}`, { headers: { accept: "application/sparql-results+json" } });
  const seen = new Set<string>();
  const items: LookupItem[] = [];
  for (const b of r.results.bindings) {
    const ref = b.ref?.value;
    if (!ref || seen.has(ref)) continue;
    seen.add(ref);
    const name = b.itemLabel?.value ?? ref;
    const listed = b.listed?.value?.slice(0, 10);
    const dist = b.dist ? Math.round(Number(b.dist.value) * 1000) : undefined;
    items.push({
      title: `${name} (National Register of Historic Places, ${ref})`,
      ...(listed ? { date: listed } : {}),
      url: `https://npgallery.nps.gov/AssetDetail/NRIS/${ref}`,
      kind: "public_record",
      publisher: "National Park Service",
      license: "Public domain (U.S. Government work)",
      ...(dist !== undefined ? { distance: dist } : {}),
      text: [
        `Listed on the National Register${listed ? ` on ${listed}` : ""} as ${name}, reference number ${ref}.`,
        b.address?.value ? `Address: ${b.address.value}.` : "",
        `The nomination (its history, description and photographs): https://npgallery.nps.gov/NRHP/GetAsset/NRHP/${ref}_text`,
      ]
        .filter(Boolean)
        .join(" "),
      data: { ref, wikidata: b.item?.value?.split("/").pop(), nomination: `https://npgallery.nps.gov/NRHP/GetAsset/NRHP/${ref}_text`, ...(b.address?.value ? { address: b.address.value } : {}) },
    });
  }
  return { query: what, items: items.slice(0, q.limit) };
};

// --- DPLA (Indiana Memory and the other state hubs) -----------------------------

interface DplaDoc {
  id: string;
  isShownAt?: string;
  object?: string;
  provider?: { name?: string };
  dataProvider?: string | string[] | { name?: string };
  sourceResource?: { title?: string | string[]; date?: { displayDate?: string } | { displayDate?: string }[]; description?: string | string[]; type?: string | string[]; spatial?: { name?: string }[]; rights?: string | string[] };
  rights?: string;
}
const one = (v: unknown): string | undefined => (Array.isArray(v) ? (v[0] as string | undefined) : typeof v === "string" ? v : undefined);

export const dpla: SourceImpl = async (q, ctx) => {
  const key = ctx.key("dpla");
  if (!key) throw new LookupRefused("needs a DPLA API key (free, from pro.dp.la/developers): add it in Settings › Sources");
  const text = needText(q);
  const where = q.args.state ? `&sourceResource.spatial.state=${enc(q.args.state)}` : "";
  const r = await ctx.json<{ count?: number; docs?: DplaDoc[] }>(`https://api.dp.la/v2/items?q=${enc(text)}${where}&page_size=${Math.min(100, q.limit)}&api_key=${key}`, { secret: key });
  const items: LookupItem[] = (r.docs ?? []).map((d) => {
    const s = d.sourceResource ?? {};
    const date = (Array.isArray(s.date) ? s.date[0] : s.date)?.displayDate;
    const type = one(s.type);
    const holder = typeof d.dataProvider === "object" && !Array.isArray(d.dataProvider) ? d.dataProvider.name : one(d.dataProvider);
    return {
      title: one(s.title) ?? "Untitled",
      ...(date ? { date } : {}),
      url: d.isShownAt ?? `https://dp.la/item/${d.id}`,
      ...(d.object ? { image: d.object } : {}),
      kind: type === "image" ? "photograph" : type === "text" ? "archive" : "archive",
      publisher: holder ?? d.provider?.name,
      ...(d.rights || one(s.rights) ? { license: d.rights ?? one(s.rights) } : {}),
      text: clip(stripHtml([one(s.description), s.spatial?.map((x) => x.name).filter(Boolean).join("; ")].filter(Boolean).join(" · ")), 900),
      data: { dpla: d.id, provider: d.provider?.name },
    };
  });
  return { query: `"${text}" in DPLA${q.args.state ? ` (${q.args.state})` : ""}`, items: inYears(items, q), notes: r.count ? [`${r.count.toLocaleString("en-US")} results in all.`] : [] };
};

// --- HathiTrust full text ---------------------------------------------------------

export const hathitrust: SourceImpl = async (q, ctx) => {
  const text = needText(q);
  const res = await ctx.get(`https://babel.hathitrust.org/cgi/ls?q1=${enc(text)};anyall1=phrase;lmt=ft;a=srchls;pn=1`, { timeoutMs: 45_000 });
  if (res.status === 403 || /Blocked from HathiTrust/i.test(res.body)) throw new LookupRefused("HathiTrust blocks automated searches from this network");
  if (res.status >= 400) throw new Error(`HathiTrust answered ${res.status}`);
  // Each result links to its volume (pt?id=…); its title is the link's text, its snippets the matches shown under it.
  const items: LookupItem[] = [];
  const seen = new Set<string>();
  const re = /<a[^>]+href="(https:\/\/babel\.hathitrust\.org\/cgi\/pt\?id=([^"&;]+)[^"]*)"[^>]*>([\s\S]*?)<\/a>/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(res.body)) && items.length < q.limit) {
    const id = m[2]!;
    const title = stripHtml(m[3]).trim();
    if (seen.has(id) || !title || /^(full view|limited|search|view)/i.test(title)) continue;
    seen.add(id);
    const after = res.body.slice(m.index, m.index + 4000);
    const snippet = stripHtml(/<(?:ul|div)[^>]*class="[^"]*(?:kwic|snippet|matches)[^"]*"[^>]*>([\s\S]*?)<\/(?:ul|div)>/i.exec(after)?.[1] ?? "");
    const date = /\b(1[789]\d\d|20\d\d)\b/.exec(stripHtml(after.slice(0, 1500)))?.[1];
    items.push({ title, ...(date ? { date } : {}), url: `https://babel.hathitrust.org/cgi/pt?id=${id}`, kind: "book", publisher: "HathiTrust Digital Library", ...(snippet ? { text: clip(snippet, 900) } : {}), data: { hathitrust: id } });
  }
  return { query: `"${text}" in HathiTrust's full text`, items };
};
