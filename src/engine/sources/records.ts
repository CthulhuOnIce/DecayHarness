/**
 * Public records and surveys: Indiana's historic structures survey (SHAARD),
 * Indiana Landmarks' Gary Black Heritage survey, Lake County's assessor
 * parcels, and the US Census geocoder.
 */
import { metersBetween } from "../../core/geo";
import { houseNumbers, parseAddress } from "../../core/names";
import type { LookupItem, SourceImpl } from "./types";
import { arcgisQuery, clip, distFrom, enc, isoDate, likeName, needPlace, needText } from "./util";

export const SHAARD_LAYER = "https://gisdata.in.gov/server/rest/services/Hosted/IDNR_Historic_Structures/FeatureServer/0";

export const shaard: SourceImpl = async (q, ctx) => {
  const near = q.center && !q.args.q;
  const radius = Math.min(1000, Math.max(10, q.radius ?? 75));
  const features = near
    ? await arcgisQuery(ctx, SHAARD_LAYER, { center: q.center, distance: radius, limit: 100 })
    : await arcgisQuery(ctx, SHAARD_LAYER, { where: `UPPER(historicname) LIKE '${likeName(needText(q))}'`, limit: 100 });
  const items: LookupItem[] = features.map((f) => {
    const a = f.attributes;
    return {
      title: `${a.historicname ?? "Unnamed site"} (SHAARD ${a.shaard_id})`,
      url: `${SHAARD_LAYER}/${a.objectid}`,
      kind: "public_record",
      publisher: "Indiana DNR, Division of Historic Preservation and Archaeology: Indiana Historic Sites and Structures Survey",
      text: `Survey rating: ${a.rating ?? "not given"}. Survey number ${a.shaard_id}${a.shaard_id?.startsWith("089-") ? " (Lake County)" : ""}.`,
      distance: distFrom(q, f.geometry),
      data: { shaard_id: a.shaard_id, name: a.historicname ?? null, rating: a.rating, lat: f.geometry?.y, lon: f.geometry?.x },
    };
  });
  items.sort((a, b) => (a.distance ?? 1e9) - (b.distance ?? 1e9));
  return { query: near ? `surveyed sites within ${radius} m` : `surveyed sites named like "${q.q}"`, items: items.slice(0, Math.max(q.limit, 20)) };
};

export const HERITAGE_LAYER = "https://services7.arcgis.com/e1k4E2hGPJ6Cx1dv/arcgis/rest/services/survey123_11cf173db47844139310bcdfa5f35c3a_results/FeatureServer/0";

export const garyHeritage: SourceImpl = async (q, ctx) => {
  const near = q.center && !q.args.q;
  const radius = Math.min(1000, Math.max(10, q.radius ?? 75));
  let features;
  if (near) features = await arcgisQuery(ctx, HERITAGE_LAYER, { center: q.center, distance: radius, limit: 50 });
  else {
    const n = likeName(needText(q));
    features = await arcgisQuery(ctx, HERITAGE_LAYER, { where: `UPPER(historical_name) LIKE '${n}' OR UPPER(current_name) LIKE '${n}' OR UPPER(full_address) LIKE '${n}'`, limit: 50 });
  }
  const items: LookupItem[] = features.map((f) => {
    const a = f.attributes;
    const yes = (v: unknown) => String(v ?? "").toLowerCase() === "yes";
    const lines = [
      a.full_address && `Address: ${a.full_address}`,
      (a.historical_name || a.current_name) && `Names: ${[a.historical_name, a.current_name].filter(Boolean).join(" (historic); now ")}`,
      (a.const_date || a.est_const_date) && `Built: ${isoDate(a.const_date) ?? a.est_const_date ?? a.const_date}`,
      a.designer_builder && `Designer or builder: ${a.designer_builder}`,
      a.arch_style && `Style: ${a.arch_style === "other" ? a.arch_style_other : a.arch_style}`,
      a.resource_type && `Type: ${a.resource_type === "other" ? a.resource_type_other : a.resource_type}`,
      yes(a.demolished) && `Demolished${a.demo_date ? `: ${isoDate(a.demo_date) ?? a.demo_date}` : ""}${a.demo_notes ? `. ${a.demo_notes}` : ""}`,
      yes(a.moved) && `Moved${a.move_date ? `: ${isoDate(a.move_date) ?? a.move_date}` : ""}${a.move_notes ? `. ${a.move_notes}` : ""}`,
      (a.period_sign_start || a.period_sign_end) && `Period of significance: ${[a.period_sign_start, a.period_sign_end].filter(Boolean).join("–")}`,
      a.og_function_notes && `Original use: ${a.og_function_notes}`,
      a.current_function_notes && `Current use: ${a.current_function_notes}`,
      a.arch_desc && `Description: ${clip(String(a.arch_desc), 800)}`,
      a.hist_summary && `History: ${clip(String(a.hist_summary), 1500)}`,
      a.hist_summary_sources && `The survey's sources: ${clip(String(a.hist_summary_sources), 600)}`,
    ].filter(Boolean) as string[];
    return {
      title: `${a.historical_name || a.current_name || a.full_address || "Surveyed site"} (Gary Black Heritage survey)`,
      date: isoDate(a.survey_date),
      url: `${HERITAGE_LAYER}/${a.objectid}`,
      author: a.surveyed_by || undefined,
      kind: "public_record",
      publisher: "Indiana Landmarks, Black Heritage Preservation Program: Gary survey",
      text: lines.join("\n"),
      distance: distFrom(q, f.geometry),
      data: {
        demolished: yes(a.demolished),
        demolishedOn: isoDate(a.demo_date) ?? null,
        historicalName: a.historical_name || null,
        currentName: a.current_name || null,
        address: a.full_address || null,
        built: isoDate(a.const_date) ?? (a.est_const_date ? String(a.est_const_date) : null),
        designer: a.designer_builder || null,
        style: (a.arch_style === "other" ? a.arch_style_other : a.arch_style) || null,
        moved: yes(a.moved),
        movedOn: isoDate(a.move_date) ?? null,
        summary: a.hist_summary ? clip(String(a.hist_summary), 1500) : null,
      },
    };
  });
  items.sort((a, b) => (a.distance ?? 1e9) - (b.distance ?? 1e9));
  return { query: near ? `surveyed sites within ${radius} m` : `surveyed sites matching "${q.q}"`, items: items.slice(0, Math.max(q.limit, 20)) };
};

/** Whether a house number is in an assessor's number or range ("791", "765-95", "765-795"). */
export function inRange(n: number, s: string): boolean {
  const m = /^\s*(\d+)\s*(?:-\s*(\d+))?/.exec(s);
  if (!m) return false;
  const lo = Number(m[1]);
  if (!m[2]) return n === lo;
  // "765-95": the high end keeps the low end's leading digits.
  const hi = m[2].length < m[1]!.length ? Number(m[1]!.slice(0, m[1]!.length - m[2].length) + m[2]) : Number(m[2]);
  return n >= lo && n <= hi;
}

/** A parcel's centre (by area, so the closing point and uneven vertices don't pull it), as [lon, lat]. */
export function polygonCentre(g: unknown): [number, number] | undefined {
  const ring = (g as { rings?: number[][][] })?.rings?.[0];
  if (!ring?.length) return undefined;
  // Relative to the first vertex: products of raw longitudes (-87.3…) lose the digits that matter.
  const [ox, oy] = ring[0]! as [number, number];
  let a = 0;
  let cx = 0;
  let cy = 0;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const xi = ring[i]![0]! - ox;
    const yi = ring[i]![1]! - oy;
    const xj = ring[j]![0]! - ox;
    const yj = ring[j]![1]! - oy;
    const f = xj * yi - xi * yj;
    a += f;
    cx += (xj + xi) * f;
    cy += (yj + yi) * f;
  }
  if (Math.abs(a) < 1e-15) {
    // Degenerate: the average of the distinct vertices.
    const pts = ring.filter((p, i) => i < ring.length - 1 || p[0] !== ring[0]![0] || p[1] !== ring[0]![1]);
    return [pts.reduce((n, p) => n + p[0]!, 0) / pts.length, pts.reduce((n, p) => n + p[1]!, 0) / pts.length];
  }
  return [ox + cx / (3 * a), oy + cy / (3 * a)];
}

/** Metres from a point to a parcel's centre (0 when it's inside). */
function polygonDistance(p: [number, number], g: unknown): number {
  const rings = (g as { rings?: number[][][] })?.rings;
  if (!rings?.length) return Infinity;
  const ring = rings[0]!;
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const [xi, yi] = ring[i]!;
    const [xj, yj] = ring[j]!;
    if (yi! > p[1] !== yj! > p[1] && p[0] < ((xj! - xi!) * (p[1] - yi!)) / (yj! - yi!) + xi!) inside = !inside;
  }
  if (inside) return 0;
  const cx = ring.reduce((n, x) => n + x[0]!, 0) / ring.length;
  const cy = ring.reduce((n, x) => n + x[1]!, 0) / ring.length;
  return metersBetween(p, [cx, cy]);
}

export const PARCELS_LAYER = "https://services5.arcgis.com/8CXRnvSfSpwdf0R6/arcgis/rest/services/Lake_County_Parcels_Assessor_View/FeatureServer/0";

export const lakeCountyParcels: SourceImpl = async (q, ctx) => {
  const c = needPlace(q);
  const owners = q.args.owners === "true";
  // A footprint's centre is inside its parcel; an address point is often on the street, so look a little around it.
  const distance = q.radius && q.radius > 0 ? Math.min(200, q.radius) : q.bbox ? undefined : 30;
  const features = await arcgisQuery(ctx, PARCELS_LAYER, { center: c, distance, limit: 30 });
  // A parcel covering any number of the address (each of a range's, on its side of the street) comes first.
  const numbers = houseNumbers(parseAddress(q.args.address ?? q.q ?? "")?.number ?? "");
  const scored = features
    .map((f) => ({ f, d: polygonDistance(c, f.geometry), match: numbers.some((n) => inRange(n, String(f.attributes.LocstreetNumber ?? ""))) }))
    .sort((a, b) => Number(b.match) - Number(a.match) || a.d - b.d);
  // The nearest three unless more were asked for (a radius, or all of them).
  const items: LookupItem[] = scored.slice(0, q.radius || q.limit === Infinity ? q.limit : 3).map(({ f, d }) => {
    const a = f.attributes;
    const address = a.Situs_Add?.trim() || [a.LocstreetNumber, a.LocstreetName].filter(Boolean).join(" ");
    const centre = polygonCentre(f.geometry);
    return {
      title: `Lake County parcel ${a.PARCELID}${address ? `, ${address}` : ""}`,
      url: a.AssessorLink || undefined,
      kind: "public_record",
      publisher: "Lake County, Indiana: Assessor",
      text: [
        a.mpropertyclass && `Property class: ${a.mpropertyclass}${a.mpropertyclasscode ? ` (${a.mpropertyclasscode})` : ""}`,
        a.mlegalDescription && `Legal description: ${a.mlegalDescription}`,
        a.macres && `Area: ${Number(a.macres).toFixed(2)} acres`,
        a.mtaxsetdescr && `Tax district: ${String(a.mtaxsetdescr).trim()}${a.mTIF ? `; TIF: ${a.mTIF}` : ""}`,
        owners && a.mdeededOwner && `Deeded owner: ${a.mdeededOwner}`,
        a.RecorderLink && `Recorder: ${a.RecorderLink}`,
      ]
        .filter(Boolean)
        .join("\n"),
      distance: Number.isFinite(d) ? Math.round(d) : undefined,
      // Its centre: where to look up this parcel in other layers (its history), not the geocoded point next door.
      data: { parcel: a.PARCELID, address, propertyClass: a.mpropertyclass, ...(centre ? { lat: Number(centre[1].toFixed(7)), lon: Number(centre[0].toFixed(7)) } : {}) },
    };
  });
  return { query: `parcels at ${c[1].toFixed(5)}, ${c[0].toFixed(5)}`, items };
};

const INDIANA_LOCATOR = "https://gisdata.in.gov/server/rest/services/Indiana_CompositeLocator_WGS84/GeocodeServer/findAddressCandidates";

const point = (title: string, lat: number, lon: number, by: string, extra: Record<string, unknown> = {}): LookupItem => ({
  title,
  text: `${lat.toFixed(6)}, ${lon.toFixed(6)} (${by})`,
  data: { lat, lon, by, ...extra },
});

export const geocode: SourceImpl = async (q, ctx) => {
  const t = needText(q);
  const notes: string[] = [];
  const indiana = async (): Promise<LookupItem[]> => {
    const d = await ctx.json<{ candidates?: { address: string; score: number; location: { x: number; y: number }; attributes?: { Addr_type?: string } }[] }>(
      `${INDIANA_LOCATOR}?SingleLine=${enc(t)}&outFields=Addr_type&maxLocations=5&f=json`,
    );
    const good = (d.candidates ?? []).filter((c) => c.score >= 90);
    const best = good[0]?.score;
    const top = good.filter((c) => c.score === best);
    if (top.length > 1) notes.push(`"${t}" matches ${top.length} places equally well (${top.map((c) => c.address).join("; ")}): give the ZIP code to choose.`);
    return good.map((c) => point(c.address, c.location.y, c.location.x, "Indiana statewide geocoder", { score: c.score, type: c.attributes?.Addr_type }));
  };
  const census = async (): Promise<LookupItem[]> => {
    const d = await ctx.json<{ result?: { addressMatches?: { matchedAddress: string; coordinates: { x: number; y: number } }[] } }>(
      `https://geocoding.geo.census.gov/geocoder/locations/onelineaddress?address=${enc(t)}&benchmark=Public_AR_Current&format=json`,
      { timeoutMs: 30_000 },
    );
    return (d.result?.addressMatches ?? []).map((m) => point(m.matchedAddress, m.coordinates.y, m.coordinates.x, "US Census geocoder"));
  };
  const inIndiana = /\b(IN|Indiana)\b/.test(t);
  let items: LookupItem[] = [];
  for (const g of inIndiana ? [indiana, census] : [census, indiana]) {
    try {
      items = await g();
    } catch (err) {
      notes.push((err as Error).message);
    }
    if (items.length) break;
  }
  return { query: `where "${t}" is`, items: items.slice(0, q.limit), notes };
};
