/**
 * Where the subject is, and what was around it: the footprint's centre and
 * size, and (with a Decaynet site configured) the streets and pages near it on
 * a few dates, read from the site's read-only map API (GET /api/snapshot,
 * /api/geocode). Written into the article folder as PLACE.md for agents (a
 * vague stub gets something to work from) and place.json for the map in the UI.
 */
import { type Bundle, type BundlePage, addressesOf, asBundle, linksOf, pageName, shapesOf } from "./bundle";
import { tryDate } from "./fuzzydate";
import { type BBox, type Pos, areaOf, bboxOf, bearing, centerOf, distanceTo, padBBox } from "./geo";
import type { Subject } from "./types";

export interface PlaceFeature {
  name: string;
  slug: string | null;
  kind: string;
  status: string | null;
  statusLabel: string | null;
  tenant: string | null;
  extant: boolean;
  ghost: boolean;
  color: string | null;
  /** Meters from the subject's centre (0: it covers the centre). */
  distance: number;
  direction: string;
}

export interface PlaceSnapshot {
  at: string;
  /** Why this date: "today", "1925, when it was built"… */
  label: string;
  streets: PlaceFeature[];
  /** Pages whose shape covers the subject's centre (a district, a parcel, maybe a duplicate). */
  here: PlaceFeature[];
  nearby: PlaceFeature[];
  error?: string;
}

export interface Place {
  site: string | null;
  center: Pos | null;
  bbox: BBox | null;
  areaM2: number | null;
  /** Where the centre came from. */
  source: "footprint" | "shape" | "geocode" | "link" | "none";
  geocode?: { query: string; label: string; exact: boolean };
  /** For a subject without a shape of its own (an event, a business, a person): the linked place it was located by. */
  via?: { predicate: string; target: string; slug: string | null };
  /** That linked place's shapes. */
  linkedShapes?: unknown[];
  subject: { name: string; kind: string | null; shapes: unknown[] };
  snapshots: PlaceSnapshot[];
  /** Everything the snapshots returned, for drawing (GeoJSON). */
  features: { type: "FeatureCollection"; features: unknown[] };
  notes: string[];
  built: number;
}

type Http = typeof fetch;
type Json = Record<string, any>;

const SELF = (f: Json, slug?: string, id?: string, name?: string) =>
  (slug && f.slug === slug) || (id && f.id === id) || (!!name && typeof f.name === "string" && f.name.toLowerCase() === name.toLowerCase());

export async function buildPlace(opts: { site: string | null; http?: Http; bundle: unknown; subject?: Subject; radius?: number; at?: string[]; now?: Date }): Promise<Place> {
  const http = opts.http ?? fetch;
  const site = opts.site?.replace(/\/+$/, "") ?? null;
  const b: Bundle = asBundle(opts.bundle);
  const page = b.pages[0];
  const name = page ? pageName(page) : (opts.subject?.name ?? "the subject");
  const kind = (page?.kind as string | undefined) ?? opts.subject?.kind ?? null;
  const shapes = page ? shapesOf(page).map((s) => s.geometry).filter((g) => g && typeof g === "object") : [];
  const notes: string[] = [];
  const place: Place = {
    site,
    center: null,
    bbox: null,
    areaM2: null,
    source: "none",
    subject: { name, kind, shapes },
    snapshots: [],
    features: { type: "FeatureCollection", features: [] },
    notes,
    built: Date.now(),
  };
  const get = async (path: string): Promise<unknown> => {
    const res = await http(`${site}${path}`, { signal: AbortSignal.timeout(20_000) });
    if (!res.ok) throw new Error(`${path.split("?")[0]} answered ${res.status}`);
    return res.json();
  };

  if (shapes.length) {
    place.center = centerOf(shapes);
    place.bbox = bboxOf(shapes);
    const area = shapes.reduce((n: number, g) => n + areaOf(g), 0);
    place.areaM2 = area > 0 ? Math.round(area) : null;
    place.source = shapesOf(page!).some((s) => s.role === "footprint") ? "footprint" : "shape";
  }
  // No shape of its own: an event happened somewhere, a business occupied somewhere, a person lived somewhere.
  const placeKind = !kind || ["building", "site", "space", "parcel", "district", "street", "infrastructure", "water", "landform"].includes(kind);
  const viaLink = async () => {
    if (place.center || !page) return;
    const hit = await linkedPlace(page, b.pages, site ? get : null);
    if (!hit) return;
    place.center = centerOf(hit.shapes);
    place.bbox = bboxOf(hit.shapes);
    place.source = "link";
    place.via = { predicate: hit.predicate, target: hit.target, slug: hit.slug };
    place.linkedShapes = hit.shapes;
  };
  if (!shapes.length && !placeKind) await viaLink().catch((err) => notes.push(`Couldn't follow its links: ${(err as Error).message}`));
  if (!shapes.length && !place.center) {
    const address = (page ? addressesOf(page)[0]?.raw : undefined) ?? opts.subject?.address;
    if (address && site) {
      try {
        const hits = (await get(`/api/geocode?q=${encodeURIComponent(address)}`)) as Json[];
        const hit = hits[0];
        if (hit && Number.isFinite(Number(hit.lon)) && Number.isFinite(Number(hit.lat))) {
          place.center = [Number(hit.lon), Number(hit.lat)];
          place.bbox = [place.center[0], place.center[1], place.center[0], place.center[1]];
          place.source = "geocode";
          place.geocode = { query: address, label: String(hit.display_name ?? hit.label ?? address), exact: hit.exact !== false };
          if (hit.exact === false) notes.push(`OpenStreetMap knows the road but not the house number of "${address}": the point is only on the right road.`);
        } else notes.push(`The site couldn't place the address "${address}" on today's map.`);
      } catch (err) {
        notes.push(`Couldn't geocode "${address}": ${(err as Error).message}`);
      }
    } else if (address) notes.push(`There is no footprint, and without a Decaynet site the address "${address}" can't be placed on the map.`);
    else if (placeKind) notes.push("The bundle has no footprint or address, so there is nothing to place on the map.");
  }
  if (!shapes.length && placeKind) await viaLink().catch(() => {});
  if (!place.center && !placeKind) notes.splice(0, notes.length, `Nothing to place it by yet: give it an address, or link it to a place (${LINK_ORDER.slice(0, 3).join(", ")}…).`);
  if (!place.center || !place.bbox) return place;
  if (!site) {
    notes.push("No Decaynet site is configured (Settings), so the surroundings aren't known. Configure one to see the streets and pages around the subject.");
    return place;
  }

  const radius = opts.radius ?? 200;
  const box = padBBox(place.bbox, radius);
  const dates = opts.at?.length ? opts.at.map((a) => ({ at: a, label: a })) : snapshotDates(page, kind, opts.now ?? new Date());
  const seen = new Map<string, Json>();
  for (const d of dates) {
    const snap: PlaceSnapshot = { at: d.at, label: d.label, streets: [], here: [], nearby: [] };
    try {
      const fc = (await get(`/api/snapshot?at=${d.at}&bbox=${box.map((x) => x.toFixed(6)).join(",")}`)) as { features?: Json[] };
      for (const f of fc.features ?? []) {
        const p = (f.properties ?? {}) as Json;
        if (SELF(p, page?.slug as string | undefined, page?.id as string | undefined, page ? pageName(page) : undefined)) continue;
        const dist = distanceTo(place.center, f.geometry);
        if (!Number.isFinite(dist)) continue;
        const pf: PlaceFeature = {
          name: String(p.name ?? p.place_name ?? "(unnamed)"),
          slug: p.slug ?? null,
          kind: String(p.kind ?? "?"),
          status: p.status ?? null,
          statusLabel: p.status_label ?? null,
          tenant: p.tenant ?? p.occupant ?? null,
          extant: p.extant !== false,
          ghost: !!p.ghost,
          color: p.color ?? null,
          distance: Math.round(dist),
          direction: dist === 0 ? "here" : nearestDirection(place.center, f.geometry),
        };
        if (pf.kind === "street") snap.streets.push(pf);
        else if (pf.distance === 0) snap.here.push(pf);
        else snap.nearby.push(pf);
        const key = `${p.id ?? pf.slug ?? pf.name}|${JSON.stringify(f.geometry).length}`;
        const prev = seen.get(key);
        if (prev) (prev.properties.years as string[]).push(d.at.slice(0, 4));
        else seen.set(key, { type: "Feature", geometry: f.geometry, properties: { ...p, distance: pf.distance, years: [d.at.slice(0, 4)] } });
      }
      const near = (xs: PlaceFeature[], n: number) => xs.sort((a, b) => a.distance - b.distance).slice(0, n);
      // A street only once (its pieces come as several features).
      const streets = new Map<string, PlaceFeature>();
      for (const s of snap.streets.sort((a, b) => a.distance - b.distance)) if (!streets.has(s.slug ?? s.name)) streets.set(s.slug ?? s.name, s);
      snap.streets = [...streets.values()].filter((s) => s.distance <= radius * 1.5).slice(0, 8);
      snap.here = near(snap.here, 10);
      snap.nearby = near(snap.nearby, 16);
    } catch (err) {
      snap.error = (err as Error).message;
    }
    place.snapshots.push(snap);
  }
  place.features.features = [...seen.values()];
  return place;
}

/** Links that say where a subject was, best first. */
export const LINK_ORDER = ["occurred_at", "occupies", "resides_at", "located_in", "part_of", "affected", "depicts", "located_on", "owns"];

/** The first linked place with a shape: a page in the bundle, else (with a site) the site's page. */
async function linkedPlace(page: BundlePage, pages: BundlePage[], get: ((path: string) => Promise<unknown>) | null): Promise<{ predicate: string; target: string; slug: string | null; shapes: unknown[] } | null> {
  const norm = (s: unknown) => String(s ?? "").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
  const links = linksOf(page)
    .filter((l) => l.target && l.predicate && LINK_ORDER.includes(String(l.predicate).replace(/\s+/g, "_")))
    .sort((a, b) => LINK_ORDER.indexOf(String(a.predicate)) - LINK_ORDER.indexOf(String(b.predicate)));
  for (const l of links) {
    const local = pages.find((p) => p !== page && (norm(p.slug) === norm(l.target) || norm(pageName(p)) === norm(l.target)));
    const own = local ? shapesOf(local).map((s) => s.geometry).filter(Boolean) : [];
    if (own.length) return { predicate: String(l.predicate), target: l.target!, slug: (local?.slug as string) ?? null, shapes: own };
    if (!get) continue;
    const looksSlug = /^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(l.target!);
    let slug: string | null = looksSlug ? l.target! : null;
    if (!slug) {
      const hits = (await get(`/api/search?q=${encodeURIComponent(l.target!)}&limit=5`)) as Json[];
      slug = hits.find((h) => norm(h.name) === norm(l.target) || norm(h.matched_name) === norm(l.target))?.slug ?? null;
    }
    if (!slug) continue;
    const bundle = asBundle(await get(`/api/bundle?slugs=${encodeURIComponent(slug)}`));
    const sh = bundle.pages[0] ? shapesOf(bundle.pages[0]).map((s) => s.geometry).filter(Boolean) : [];
    if (sh.length) return { predicate: String(l.predicate), target: l.target!, slug, shapes: sh };
  }
  return null;
}

/** Today; the year it began; the middle of its life; the year before it ended. At most four. */
function snapshotDates(page: Json | undefined, kind: string | null, now: Date): { at: string; label: string }[] {
  const out: { at: string; label: string }[] = [{ at: now.toISOString().slice(0, 10), label: "today" }];
  const verbs: Record<string, [string, string]> = { building: ["built", "demolished"], organization: ["founded", "dissolved"], site: ["established", "closed"], street: ["laid out", "vacated"] };
  const [begun, ended] = verbs[kind ?? ""] ?? ["it began", "it ended"];
  const y = (raw: unknown) => {
    const d = tryDate(raw);
    return d ? Number(d.date.slice(0, 4)) : null;
  };
  const from = y(page?.from);
  const until = y(page?.until);
  const year = now.getFullYear();
  const add = (yr: number, label: string) => {
    if (yr < 1600 || yr > year) return;
    const at = `${yr}-07-01`;
    if (!out.some((o) => o.at.slice(0, 4) === at.slice(0, 4))) out.push({ at, label });
  };
  if (from) add(from + 1, `${from + 1}, after it was ${begun}`);
  if (from && (until ?? year) - from > 20) add(Math.round((from + (until ?? year)) / 2), `${Math.round((from + (until ?? year)) / 2)}, mid-life`);
  if (until) add(until - 1, `${until - 1}, before it was ${ended}`);
  return out.slice(0, 4);
}

function nearestDirection(from: Pos, g: unknown): string {
  const c = centerOf([g]);
  return c ? bearing(from, c) : "";
}

const fmtFeature = (f: PlaceFeature) =>
  `**${f.name}**${f.slug ? ` (\`${f.slug}\`)` : ""} · ${f.kind}${f.statusLabel ? ` · ${f.statusLabel}` : ""}${f.ghost ? " · gone" : ""}${f.tenant && f.tenant !== f.name ? ` · ${f.tenant}` : ""}${f.distance ? ` · ${f.distance} m ${f.direction}` : ""}`;

/** PLACE.md: for agents. */
export function formatPlace(p: Place): string {
  const lines: string[] = [`# Where ${p.subject.name} is`];
  if (p.center) {
    const [lon, lat] = p.center;
    lines.push(
      [
        `Centre: ${lat.toFixed(6)}, ${lon.toFixed(6)} (latitude, longitude)` +
          (p.source === "footprint"
            ? ", from the page's footprint"
            : p.source === "shape"
              ? ", from the page's shape"
              : p.source === "geocode"
                ? `, geocoded from "${p.geocode?.query}" (${p.geocode?.label})`
                : p.source === "link"
                  ? `, from the place it's linked to: ${p.via?.predicate} **${p.via?.target}**${p.via?.slug ? ` (\`${p.via.slug}\`)` : ""}`
                  : "") +
          (p.areaM2 ? ` · footprint about ${p.areaM2.toLocaleString("en-US")} m² (${Math.round(p.areaM2 * 10.7639).toLocaleString("en-US")} sq ft)` : ""),
        `OpenStreetMap today: https://www.openstreetmap.org/?mlat=${lat.toFixed(6)}&mlon=${lon.toFixed(6)}#map=19/${lat.toFixed(6)}/${lon.toFixed(6)}`,
      ].join("\n"),
    );
  }
  for (const n of p.notes) lines.push(`> ${n}`);
  for (const s of p.snapshots) {
    const part = [`## On ${p.site} in ${s.at.slice(0, 4)} (${s.label})`];
    if (s.error) part.push(`Couldn't read the map: ${s.error}`);
    else {
      part.push(s.streets.length ? `Streets: ${s.streets.map((x) => `${x.name}${x.slug ? ` (\`${x.slug}\`)` : ""} ${x.distance} m ${x.direction}`).join("; ")}` : "No street pages nearby.");
      if (s.here.length) part.push(`Pages whose shape covers this spot (the district or parcel it is in, or a duplicate of this page):\n${s.here.map((f) => `- ${fmtFeature(f)}`).join("\n")}`);
      part.push(s.nearby.length ? `Nearby:\n${s.nearby.map((f) => `- ${fmtFeature(f)}`).join("\n")}` : "No other pages nearby.");
    }
    lines.push(part.join("\n\n"));
  }
  if (p.snapshots.length)
    lines.push(
      "These are the site's own pages as its map shows them on those dates: leads, not sources. Link to them by slug (the street it fronts with `located_on`, " +
        "the district it's in with `located_in`), check a page that covers the same spot before making a new one, and cite real sources for anything you say about them.",
    );
  return lines.join("\n\n") + "\n";
}
