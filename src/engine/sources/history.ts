/**
 * Sources ported from DecayShark: georeferenced historic maps at the place
 * (Allmaps), OpenHistoricalMap's features around it with their dates, every
 * year of Indiana's statewide parcel boundaries at it (IGIO data harvest), and
 * Hoosier State Chronicles, Indiana's digitised newspapers.
 */
import { type Pos, metersBetween } from "../../core/geo";
import type { LookupContext, LookupItem, SourceImpl } from "./types";
import { LookupRefused } from "./types";
import { allPages, arcgisQuery, clip, enc, inYears, needPlace, needText, pool, stripHtml, yearOf } from "./util";
import { unique } from "../../core/names";
import { yourMaps } from "./mymaps";

// ------------------------------------------------------------------ Allmaps

export const ALLMAPS_ANNOTATIONS = "https://annotations.allmaps.org/maps";

/** Ground control points: (lon, lat) ↔ (x, y) on the image. */
type Gcp = [number, number, number, number];

/** Least-squares affine fit from (lon, lat) to image pixels. */
export function fitAffine(gcps: Gcp[]): { x: [number, number, number]; y: [number, number, number] } | null {
  if (gcps.length < 3) return null;
  const ata = [
    [0, 0, 0],
    [0, 0, 0],
    [0, 0, 0],
  ];
  const bx = [0, 0, 0];
  const by = [0, 0, 0];
  for (const [lon, lat, px, py] of gcps) {
    const row = [1, lon, lat];
    for (let i = 0; i < 3; i++) {
      bx[i]! += row[i]! * px;
      by[i]! += row[i]! * py;
      for (let j = 0; j < 3; j++) ata[i]![j]! += row[i]! * row[j]!;
    }
  }
  const solve = (b: number[]): [number, number, number] | null => {
    const m = ata.map((r, i) => [...r, b[i]!]);
    for (let c = 0; c < 3; c++) {
      let p = c;
      for (let r = c + 1; r < 3; r++) if (Math.abs(m[r]![c]!) > Math.abs(m[p]![c]!)) p = r;
      if (Math.abs(m[p]![c]!) < 1e-12) return null;
      [m[c], m[p]] = [m[p]!, m[c]!];
      for (let r = 0; r < 3; r++) {
        if (r === c) continue;
        const f = m[r]![c]! / m[c]![c]!;
        for (let k = c; k < 4; k++) m[r]![k]! -= f * m[c]![k]!;
      }
    }
    return [m[0]![3]! / m[0]![0]!, m[1]![3]! / m[1]![1]!, m[2]![3]! / m[2]![2]!];
  };
  const x = solve(bx);
  const y = solve(by);
  return x && y ? { x, y } : null;
}

/** The IIIF region (x, y, w, h) of an image showing `radius` metres around a point. */
export function cropRegion(gcps: Gcp[], center: Pos, radius: number, width: number, height: number): [number, number, number, number] | null {
  const fit = fitAffine(gcps);
  if (!fit) return null;
  const dLat = radius / 111_320;
  const dLon = radius / (111_320 * Math.max(Math.cos((center[1] * Math.PI) / 180), 1e-6));
  const corners: Pos[] = [
    [center[0] - dLon, center[1] - dLat],
    [center[0] - dLon, center[1] + dLat],
    [center[0] + dLon, center[1] - dLat],
    [center[0] + dLon, center[1] + dLat],
  ];
  const px = corners.map(([lo, la]) => fit.x[0] + fit.x[1] * lo + fit.x[2] * la);
  const py = corners.map(([lo, la]) => fit.y[0] + fit.y[1] * lo + fit.y[2] * la);
  const minX = Math.min(...px);
  const maxX = Math.max(...px);
  const minY = Math.min(...py);
  const maxY = Math.max(...py);
  // Off the image altogether: nothing to crop.
  if ((width && (maxX < 0 || minX > width)) || (height && (maxY < 0 || minY > height))) return null;
  // At least 128 px a side, kept centred on the place, then inside the image.
  let w = Math.max(128, Math.ceil(maxX - minX));
  let h = Math.max(128, Math.ceil(maxY - minY));
  if (width) w = Math.min(w, width);
  if (height) h = Math.min(h, height);
  let x0 = Math.round((minX + maxX) / 2 - w / 2);
  let y0 = Math.round((minY + maxY) / 2 - h / 2);
  x0 = Math.max(0, width ? Math.min(x0, width - w) : x0);
  y0 = Math.max(0, height ? Math.min(y0, height - h) : y0);
  return [x0, y0, w, h];
}

/** A IIIF label in v2 or v3 shape, as text. */
const label = (v: unknown): string | undefined => {
  if (!v) return undefined;
  if (typeof v === "string") return v;
  if (Array.isArray(v)) return label(v[0]);
  if (typeof v === "object") {
    const o = v as Record<string, unknown>;
    if ("@value" in o) return String(o["@value"]);
    const langs = Object.values(o).flat();
    return langs.length ? String(langs[0]) : undefined;
  }
  return String(v);
};

/**
 * Allmaps maps over a point, none larger than `maxKm2`. One request unless `every` is asked for:
 * the service sends at most 50 a request and has no paging, but it filters by the map's area (m²),
 * so a band that comes back full is split in two until none is.
 */
async function allmapsAt(ctx: Parameters<SourceImpl>[1], c: [number, number], maxKm2: number, every: boolean): Promise<any[]> {
  const PAGE = 50;
  const top = Number.isFinite(maxKm2) ? maxKm2 * 1e6 : 6e14;
  const at = `${ALLMAPS_ANNOTATIONS}?intersects=${c[1].toFixed(6)},${c[0].toFixed(6)}&limit=${PAGE}`;
  const first = await ctx.json<{ items?: any[] }>(`${at}&maxarea=${Math.ceil(top)}`);
  if (!every || (first.items ?? []).length < PAGE) return first.items ?? [];
  const seen = new Map<string, any>();
  const band = async (lo: number, hi: number): Promise<void> => {
    const d = await ctx.json<{ items?: any[] }>(`${at}&minarea=${Math.floor(lo)}&maxarea=${Math.ceil(hi)}`);
    const items = d.items ?? [];
    // Full, and still splittable: the two halves (on a log scale) instead.
    if (items.length >= PAGE && hi - lo > 1) {
      const mid = Math.sqrt(Math.max(lo, 1) * hi);
      const cut = mid > lo + 0.5 && mid < hi - 0.5 ? mid : (lo + hi) / 2;
      await band(lo, cut);
      await band(cut, hi);
      return;
    }
    for (const it of items) seen.set(String(it.id), it);
  };
  await band(0, top);
  return [...seen.values()];
}

export const allmaps: SourceImpl = async (q, ctx) => {
  const c = needPlace(q);
  const radius = Math.min(2000, Math.max(20, q.radius ?? 120));
  // Maps of the county or smaller unless asked (max_area, in km²): one of the state or the world says little about a building.
  const maxArea = q.args.max_area ? Number(q.args.max_area) : 2500;
  const annotations = await allmapsAt(ctx, c, maxArea, q.limit === Infinity);
  const maps = annotations.map((anno) => {
    const id = String(anno.id ?? "");
    const mapId = id.replace(/\/+$/, "").split("/").pop() ?? "";
    const src = anno.target?.source ?? {};
    const service = String(src.id ?? anno.target?.id ?? "").replace(/\/+$/, "");
    const gcps: Gcp[] = (anno.body?.features ?? [])
      .map((f: any) => [f.geometry?.coordinates?.[0], f.geometry?.coordinates?.[1], f.properties?.resourceCoords?.[0], f.properties?.resourceCoords?.[1]].map(Number))
      .filter((g: number[]) => g.every(Number.isFinite)) as Gcp[];
    let area: number | undefined;
    if (gcps.length >= 3) {
      const lons = gcps.map((g) => g[0]);
      const lats = gcps.map((g) => g[1]);
      area = metersBetween([Math.min(...lons), c[1]], [Math.max(...lons), c[1]]) * metersBetween([c[0], Math.min(...lats)], [c[0], Math.max(...lats)]) / 1e6;
    }
    const manifest = (src.partOf ?? []).flatMap((cv: any) => cv.partOf ?? []).find((p: any) => p.type === "Manifest")?.id as string | undefined;
    const provider = label(src.provider?.[0]?.label);
    return { id, mapId, service, width: Number(src.width) || 0, height: Number(src.height) || 0, gcps, area, manifest, provider };
  });
  const wanted = maps
    .filter((m) => m.service && m.area !== undefined && m.area <= maxArea)
    .sort((a, b) => a.area! - b.area!)
    .slice(0, q.limit);
  // Each map's title and date, from its manifest: several at once (they're cached for the next subject nearby).
  const infos = new Map<string, Awaited<ReturnType<typeof manifestInfo>>>();
  await pool(unique(wanted.map((m) => m.manifest).filter((x): x is string => !!x)), 8, async (url) => {
    infos.set(url, await manifestInfo(ctx, url));
  });
  const items: LookupItem[] = [];
  for (const m of wanted) {
    const info = (m.manifest && infos.get(m.manifest)) || {};
    const region = cropRegion(m.gcps, c, radius, m.width, m.height);
    // At most 1200 px; never more than the region itself (IIIF servers refuse to scale up: HTTP 400).
    const crop = region ? `${m.service}/${region.join(",")}/${region[2] > 1200 || region[3] > 1200 ? "!1200,1200" : `${region[2]},`}/0/default.jpg` : undefined;
    const viewer = `https://viewer.allmaps.org/?url=${enc(m.id)}`;
    items.push({
      title: info.title ?? `Map ${m.mapId.slice(0, 8)}${info.collection ? ` from ${info.collection}` : ""}${m.provider ? ` (${m.provider})` : ""}`,
      date: info.date,
      url: info.homepage ?? viewer,
      image: crop,
      kind: "map",
      publisher: m.provider,
      license: info.rights,
      text: [`Covers about ${m.area! < 1 ? m.area!.toFixed(2) : Math.round(m.area!)} km²${m.provider ? `; held by ${m.provider}` : ""}.`, crop ? `A crop of ${radius} m around the place: ${crop}` : "The place couldn't be cropped from it.", `In the Allmaps viewer: ${viewer}`].join(" "),
      data: { map_id: m.mapId, annotation: m.id, viewer, crop, iiif: m.service, manifest: m.manifest, area_km2: Math.round(m.area! * 1000) / 1000, scale: mapScale(m.area!), gcps: m.gcps.length },
    });
  }
  // Your own maps (Workbench exports) that show the place, cropped there, first.
  const mine = await yourMaps(q, "map", radius);
  const town = items.filter((it) => it.data?.scale === "town").length;
  return {
    query: `georeferenced maps covering the place (at most ${maxArea} km², the most detailed first)${mine.items.length ? ", and your maps of it" : ""}`,
    items: [...mine.items, ...inYears(items, q)],
    notes: [
      ...(maps.length && !wanted.length ? [`${maps.length} maps cover the place, all of them larger than ${maxArea} km² (give max_area to see them).`] : []),
      ...(items.length > town ? [`${town} of the town or smaller; ${items.length - town} of the county, the state, the country or the world (data.scale says which).`] : []),
    ],
  };
};

/** How much ground a map covers: the town or less, a county or region, a state, or more. */
export type MapScale = "town" | "region" | "state" | "world";
export const MAP_SCALES: { scale: MapScale; upTo: number; label: string }[] = [
  { scale: "town", upTo: 250, label: "the town or smaller" },
  { scale: "region", upTo: 10_000, label: "the county or region" },
  { scale: "state", upTo: 500_000, label: "the state" },
  { scale: "world", upTo: Infinity, label: "the country or the world" },
];
export const mapScale = (km2: number): MapScale => MAP_SCALES.find((s) => km2 <= s.upTo)!.scale;

async function manifestInfo(ctx: LookupContext, url: string): Promise<{ title?: string; date?: string; homepage?: string; rights?: string; collection?: string }> {
  try {
    const m = await ctx.json<any>(url, { timeoutMs: 20_000 });
    const title = label(m.label);
    const meta: { label: string; value: string }[] = (m.metadata ?? []).map((x: any) => ({ label: label(x.label) ?? "", value: label(x.value) ?? "" }));
    const dateText = meta.find((x) => /date|year|created|issued/i.test(x.label))?.value ?? title ?? "";
    const homepage = m.homepage?.[0]?.id ?? (typeof m.related === "string" ? m.related : m.related?.["@id"] ?? m.related?.[0]?.["@id"]);
    const rights = m.rights ?? m.license ?? label(m.requiredStatement?.value) ?? label(m.attribution);
    const summary = label(m.summary ?? m.description);
    return { ...(title ? { title: stripHtml(title) } : {}), ...(summary ? { collection: clip(stripHtml(summary).replace(/\.$/, ""), 80) } : {}), ...(yearOf(dateText) ? { date: String(yearOf(dateText)) } : {}), ...(homepage ? { homepage: String(homepage) } : {}), ...(rights ? { rights: stripHtml(String(rights)) } : {}) };
  } catch {
    return {};
  }
}

// ------------------------------------------------------------------ OpenHistoricalMap

export const OHM_OVERPASS = "https://overpass-api.openhistoricalmap.org/api/interpreter";

export const openHistoricalMap: SourceImpl = async (q, ctx) => {
  const c = needPlace(q);
  const radius = Math.min(500, Math.max(10, q.radius ?? 60));
  const ql = `[out:json][timeout:20];nwr(around:${radius},${c[1].toFixed(6)},${c[0].toFixed(6)})[~"^(addr:.*|name|old_name|alt_name|start_date|end_date)$"~"."];out tags center 200;`;
  const d = await ctx.json<{ elements?: { type: string; id: number; center?: { lat: number; lon: number }; lat?: number; lon?: number; tags?: Record<string, string> }[] }>(`${OHM_OVERPASS}?data=${enc(ql)}`, { timeoutMs: 40_000 });
  const what = (t: Record<string, string>) => t.amenity ?? t.shop ?? t.building ?? t.highway ?? t.landuse ?? t.railway ?? t.historic ?? t.boundary ?? "feature";
  const items: LookupItem[] = [];
  for (const e of d.elements ?? []) {
    const t = e.tags ?? {};
    // Roads and boundaries without a name are noise; buildings with dates aren't.
    if (!t.name && !t.old_name && !t["addr:housenumber"] && !(t.building && (t.start_date || t.end_date))) continue;
    const lat = e.center?.lat ?? e.lat;
    const lon = e.center?.lon ?? e.lon;
    const addr = t["addr:housenumber"] ? `${t["addr:housenumber"]} ${t["addr:street"] ?? ""}`.trim() : undefined;
    const kind = what(t) === "yes" ? "building" : what(t).replace(/_/g, " ");
    const span = t.start_date || t.end_date ? `${t.start_date ?? "?"}–${t.end_date ?? ""}` : "";
    items.push({
      title: `${t.name ?? t.old_name ?? addr ?? `A ${kind}`}${span ? ` (${span})` : ""}`,
      date: t.start_date,
      url: `https://www.openhistoricalmap.org/${e.type}/${e.id}`,
      kind: "map",
      license: "CC0 (OpenHistoricalMap)",
      distance: lat !== undefined && lon !== undefined ? Math.round(metersBetween(c, [lon, lat])) : undefined,
      text: [`A ${kind} on OpenHistoricalMap`, span ? `mapped ${[t.start_date && `from ${t.start_date}`, t.end_date && `until ${t.end_date}`].filter(Boolean).join(" ")}` : "", addr ? `at ${addr}` : "", t.old_name ? `formerly ${t.old_name}` : "", t.alt_name ? `also ${t.alt_name}` : ""].filter(Boolean).join(", ") + ".",
      data: { ...t, osm_type: e.type, osm_id: e.id, feature: kind, ...(addr ? { address: addr } : {}), ...(lat !== undefined ? { lat, lon } : {}) },
    });
  }
  items.sort((a, b) => (a.distance ?? 1e9) - (b.distance ?? 1e9));
  return { query: `mapped features within ${radius} m`, items: inYears(items, q).slice(0, Math.max(q.limit, 20)) };
};

// ------------------------------------------------------------------ Indiana parcel history

export const IGIO_HOSTED = "https://gisdata.in.gov/server/rest/services/Hosted";
const PARCEL_SERVICE = /^Hosted\/(?:Parcels?_Boundaries(?:_of_Indiana)?)_(\d{4}|Current)$/i;

const firstOf = (a: Record<string, unknown>, ...keys: string[]) => {
  for (const k of keys) if (a[k] !== undefined && a[k] !== null && a[k] !== "") return String(a[k]);
  return undefined;
};

export const indianaParcelHistory: SourceImpl = async (q, ctx) => {
  const c = needPlace(q);
  const catalog = await ctx.json<{ services?: { name: string; type: string }[] }>(`${IGIO_HOSTED}?f=json`);
  const services = (catalog.services ?? [])
    .map((s) => ({ name: s.name, year: PARCEL_SERVICE.exec(s.name)?.[1] }))
    .filter((s): s is { name: string; year: string } => !!s.year)
    .sort((a, b) => (a.year === "Current" ? 1 : b.year === "Current" ? -1 : Number(a.year) - Number(b.year)));
  if (!services.length) throw new Error("IndianaMap lists no parcel boundary services");
  const items: LookupItem[] = [];
  const failed: string[] = [];
  await Promise.all(
    services.map(async (s) => {
      const base = `https://gisdata.in.gov/server/rest/services/${s.name}/FeatureServer`;
      try {
        const meta = await ctx.json<{ layers?: { id: number }[] }>(`${base}?f=json`);
        const layer = `${base}/${meta.layers?.[0]?.id ?? 0}`;
        let features = await arcgisQuery(ctx, layer, { center: c });
        if (!features.length) features = await arcgisQuery(ctx, layer, { center: c, distance: 25 });
        const a = features[0]?.attributes;
        if (!a) return;
        const year = firstOf(a, "assessment_year", "assess_yr", "ASSESSMENT_YEAR") ?? (s.year === "Current" ? undefined : s.year);
        const address = firstOf(a, "prop_add", "property_address", "dlgf_prop_address", "PROP_ADD");
        // The dashed form where a layer has it (45-08-03-351-007.000-004).
        const parcel = firstOf(a, "permanent_identifier", "parcel_id", "PARCEL_ID");
        const city = firstOf(a, "prop_city", "property_address_city", "dlgf_prop_address_city", "esri_poname");
        const cls = firstOf(a, "dlgf_prop_class_code", "property_class_code", "prop_ccode", "class_code_2", "class_code_general");
        // The record's own address (the feature), so two parcels' records of a year stay two results.
        const oid = firstOf(a, "objectid", "OBJECTID", "FID", "fid");
        items.push({
          title: `${s.year === "Current" ? "Current" : s.year}: ${address ?? "no address in this year's layer"}${parcel ? ` (parcel ${parcel})` : ""}`,
          date: year,
          url: oid ? `${layer}/${oid}` : parcel ? `${layer}#parcel-${parcel}` : layer,
          kind: "public_record",
          publisher: "Indiana Geographic Information Office: statewide parcel boundaries (data harvest)",
          text: [address && `Address: ${address}${city ? `, ${city}` : ""}`, parcel && `Parcel ${parcel}`, cls && `Property class ${cls}`, `From the ${s.year === "Current" ? "current" : s.year} statewide parcel layer.`].filter(Boolean).join(". "),
          data: { service: s.name, harvest: s.year, year, address, city, parcel, state_parcel_id: firstOf(a, "state_parcel_id", "STATE_PARCEL_ID"), class_code: cls, tax_district: firstOf(a, "cnty_tax_dist_cd", "taxdistrict") },
        });
      } catch (err) {
        failed.push(`${s.year} (${(err as Error).message})`);
      }
    }),
  );
  if (!items.length && failed.length) throw new Error(`every parcel layer failed: ${failed.join("; ")}`);
  const order = (it: LookupItem) => (it.data?.harvest === "Current" ? 9999 : Number(it.data?.harvest));
  items.sort((a, b) => order(a) - order(b));
  // When the address changed, say so: it's what a person would look for.
  const runs: string[] = [];
  for (const it of items) {
    if (!it.data?.address) continue;
    const addr = String(it.data.address);
    const last = runs.at(-1);
    if (!last || !last.startsWith(`${addr} (`)) runs.push(`${addr} (${it.data?.harvest}`);
    else runs[runs.length - 1] = `${addr} (${last.slice(addr.length + 2).split("–")[0]}–${it.data?.harvest}`;
  }
  const notes = [runs.length > 1 ? `The address changed: ${runs.map((r) => `${r})`).join(", ")}.` : "", failed.length ? `Some years failed: ${failed.join("; ")}.` : ""].filter(Boolean);
  return { query: `the parcel at the place in every statewide parcel layer (${services.map((s) => s.year).join(", ")})`, items, notes };
};

// ------------------------------------------------------------------ Hoosier State Chronicles

export const HOOSIER_CHRONICLES = "https://newspapers.library.in.gov/";

/** Veridian's search results page: each hit's link, title and snippet. */
export function parseVeridian(html: string, base = HOOSIER_CHRONICLES): { title: string; url: string; id: string; snippet: string }[] {
  const out: { title: string; url: string; id: string; snippet: string }[] = [];
  const re = /<a\b[^>]*href="([^"]*\ba=d\b[^"]*\bd=[^"]*)"[^>]*>([\s\S]*?)<\/a>/gi;
  const found: { href: string; title: string; end: number; start: number }[] = [];
  let m: RegExpExecArray | null;
  while ((m = re.exec(html))) found.push({ href: m[1]!.replace(/&amp;/g, "&"), title: stripHtml(m[2]), start: m.index, end: m.index + m[0].length });
  found.forEach((f, i) => {
    if (!f.title) return;
    let url: string;
    try {
      url = new URL(f.href, base).href;
    } catch {
      return;
    }
    const id = new URL(url).searchParams.get("d") ?? "";
    if (out.some((o) => o.id === id)) return;
    const next = found.slice(i + 1).find((x) => (new URL(x.href, base).searchParams.get("d") ?? "") !== id);
    const snippet = clip(stripHtml(html.slice(f.end, next ? next.start : f.end + 1500)), 500);
    out.push({ title: f.title, url, id, snippet });
  });
  return out;
}

/** A Veridian document id's date: GPT19250512-01.2.3 → 1925-05-12. */
export const veridianDate = (id: string) => {
  const m = /(1[6-9]\d\d|20\d\d)(\d\d)(\d\d)/.exec(id);
  return m ? `${m[1]}-${m[2]}-${m[3]}` : undefined;
};

export const hoosierChronicles: SourceImpl = async (q, ctx) => {
  const text = needText(q);
  const p = new URLSearchParams({ a: "q", hs: "1", results: "1", txq: text, txf: "txIN", ssnip: "txt" });
  if (q.from) p.set("dafyq", String(q.from));
  if (q.to) p.set("datyq", String(q.to));
  if (q.args.paper) p.set("puq", q.args.paper);
  const url = `${HOOSIER_CHRONICLES}?${p}`;
  let total: string | undefined;
  // Veridian: r is the first result's number, o how many a page.
  const all = await allPages(q.limit, 50, async (page, size) => {
    p.set("o", String(size));
    p.set("r", String(page * size + 1));
    const r = await ctx.get(`${HOOSIER_CHRONICLES}?${p}`, { timeoutMs: 40_000, headers: { "user-agent": "DecayHarness/0.1 (local research tool; read-only)" } });
    if (r.status === 403 || r.status === 503 || /Just a moment\.\.\.|cf-challenge|challenge-platform/i.test(r.body))
      throw new LookupRefused("Hoosier State Chronicles asked for a browser check (Cloudflare) from this network, so it can't be searched from here; search it at newspapers.library.in.gov");
    if (r.status >= 400) throw new Error(`newspapers.library.in.gov answered HTTP ${r.status}`);
    total = /of\s+([\d,]+)\s+(?:matching\s+)?(?:articles|results|items)/i.exec(r.body)?.[1] ?? total;
    const hits = parseVeridian(r.body);
    const n = total ? Number(total.replace(/,/g, "")) : 0;
    return { items: hits, more: hits.length >= size && (!n || (page + 1) * size < n) };
  }, ctx);
  const hits = all.items;
  const items: LookupItem[] = hits.map((h) => ({
    title: h.title,
    date: veridianDate(h.id),
    url: h.url,
    kind: "newspaper",
    publisher: "Hoosier State Chronicles (Indiana State Library)",
    text: h.snippet || undefined,
    data: { document: h.id },
  }));
  return { query: `"${text}"${q.from || q.to ? ` (${q.from ?? ""}–${q.to ?? ""})` : ""}`, items: items.slice(0, q.limit), notes: total ? [`About ${total} matches in all; ${url}`] : [] };
};
