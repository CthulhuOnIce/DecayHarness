/**
 * Lookup results written into an article without an agent: which results are
 * about the subject, what each source's results mean for the page (dates,
 * names, addresses, conditions, facts), the bundle source they're cited as,
 * and photographs for images.md.
 */
import type { BundleSource } from "../core/bundle";
import { type Hydration, type Row, emptyHydration, flatVars, namesSubject } from "../core/hydrate";
import { parseImageDoc } from "../core/imagedoc";
import type { Subject } from "../core/types";
import type { LookupSave } from "../core/schema";
import type { FormattedItem } from "./sources";
import { type Vocabulary, lookup } from "../core/vocabulary";
import { matchName } from "../core/names";

/** Sources whose results are photographs that may go in images.md (aerials may not; Street View's terms forbid it). */
const PHOTO_SOURCES = new Set(["commons", "flickr", "loc"]);

/** The results a save uses: the one about the subject (best), the first, or all. */
export function pickItems(items: FormattedItem[], save: Pick<LookupSave, "pick" | "within">, subject: Subject | undefined): FormattedItem[] {
  if (save.pick === "all") return items;
  if (save.pick === "first") return items.slice(0, 1);
  const name = subject?.name;
  // 1. A result that names the subject (and, if it has a place, isn't far off).
  const named = name ? items.find((it) => namesSubject(it.title, name) && (it.distance === undefined || it.distance <= Math.max(save.within, 500))) : undefined;
  if (named) return [named];
  // 2. A result at the subject's address.
  const at = subject?.address ? items.find((it) => sameAddress(String(it.data?.address ?? it.title), subject.address!)) : undefined;
  if (at) return [at];
  // 3. The nearest result, close enough to be it, unless it is named as something else.
  const otherName = (t: string) => !!name && !/^\s*\d/.test(t) && !namesSubject(t, name);
  const near = items.filter((it) => it.distance !== undefined && it.distance <= save.within && !otherName(it.title)).sort((a, b) => a.distance! - b.distance!)[0];
  return near ? [near] : [];
}

/**
 * The same place: "791 Broadway" is on the parcel "765-95 BROADWAY", and the
 * parcel "900-14 BROADWAY" covers "900-910 Broadway" (either may be a range;
 * numbers on the same side of the street; Bway is Broadway). "784 Broadway"
 * and "916 BROADWAY" are neighbours.
 */
export function sameAddress(candidate: string, address: string): boolean {
  const a = address.split(",")[0]!.trim();
  return !!a && matchName(a, candidate, "address").score >= 1;
}

const prefixed = (items: FormattedItem[], prefix: string): Record<string, string[]> =>
  Object.fromEntries(Object.entries(allItemVars(items)).map(([k, v]) => [`${prefix}.${k.slice(4)}`, v]));

/** Every result at one of these addresses (a parcel covering part of a range: there may be several), as `at.…` variables. */
export function atAddress(items: FormattedItem[], addresses: string[]): Record<string, string[]> {
  return prefixed(
    items.filter((it) => addresses.some((a) => sameAddress(String(it.data?.address ?? it.title), a))),
    "at",
  );
}

/** Every result the subject's point is in (the parcel it falls on, which may be another than the one its address names), as `here.…`. */
export function atPoint(items: FormattedItem[]): Record<string, string[]> {
  return prefixed(
    items.filter((it) => it.distance === 0),
    "here",
  );
}

/** A result as a bundle source. */
export function itemSource(item: FormattedItem): BundleSource {
  if (item.cite) {
    const { detail: _, ...c } = item.cite;
    return { key: c.title, ...c, kind: c.kind ?? item.kind ?? "other" };
  }
  const notes = [item.license, item.text ? clip(item.text.replace(/\s+/g, " "), 300) : ""].filter(Boolean).join(". ");
  return {
    key: item.title,
    title: item.title,
    kind: item.kind ?? "website",
    ...(item.url ? { url: item.url } : {}),
    ...(item.date ? { published: item.date } : {}),
    ...(item.author ? { author: item.author } : {}),
    ...(item.publisher ? { publisher: item.publisher } : {}),
    ...(notes ? { notes } : {}),
  };
}

/** Every result's values as lists, for vars: ${all.title}, ${all.data.address}, ${all.date}… */
export function allItemVars(items: FormattedItem[]): Record<string, string[]> {
  const out: Record<string, string[]> = {};
  for (const it of items) {
    for (const [k, v] of Object.entries(itemVars(it))) {
      if (/\.\d+(\.|$)/.test(k)) continue;
      const key = `all.${k}`;
      (out[key] ??= []).push(v);
    }
  }
  return out;
}

/** A result's template variables: title, date, year, url, image, text, author, publisher, license, kind, distance, data.*. */
export function itemVars(item: FormattedItem): Record<string, string> {
  const { data, libraryId: _, cite, ...rest } = item;
  return { ...flatVars({ ...rest, year: /\d{4}/.exec(item.date ?? "")?.[0], data: data ?? {}, ...(cite ? { cite } : {}) }) };
}

/** "1930-01-01" from an epoch is most likely a year. */
const yearish = (d: unknown): string | undefined => {
  const s = String(d ?? "").trim();
  if (!s) return undefined;
  return /^\d{4}-01-01$/.test(s) ? s.slice(0, 4) : s;
};
const titleCase = (s: string) => s.toLowerCase().replace(/\b([a-z])/g, (m) => m.toUpperCase()).replace(/\b(\d+)(St|Nd|Rd|Th)\b/g, (_m, n, x) => `${n}${x.toLowerCase()}`);
const first = (v: unknown): string | undefined => (Array.isArray(v) ? (v[0] === undefined ? undefined : String(v[0])) : v === undefined || v === null || v === "" ? undefined : String(v));

/**
 * What a source's result says about the page, read the way the source means
 * it. Only the site's own ids (kinds, conditions, fact keys): the caller drops
 * what the site's vocabulary doesn't have.
 */
export function autoHydration(sourceId: string, item: FormattedItem, kind: string | undefined): Hydration {
  const h = emptyHydration();
  const d = (item.data ?? {}) as Record<string, unknown>;
  const place = !kind || !["person", "organization", "event", "media"].includes(kind);
  const fact = (key: string, value: unknown, extra: Row = {}) => {
    const v = first(value);
    if (v) h.facts.push({ key, value: /^-?\d+(\.\d+)?$/.test(v) ? Number(v) : v, ...extra });
  };
  switch (sourceId) {
    case "wikidata": {
      if (kind === "person") {
        if (first(d["date of birth"])) h.set.from = first(d["date of birth"]);
        if (first(d["date of death"])) h.set.until = first(d["date of death"]);
      } else {
        const began = first(d["official opening"]) ?? first(d["inception"]);
        if (began) h.set.from = began;
        const ended = first(d["dissolved, abolished or demolished"]);
        if (ended) {
          h.set.until = ended;
          if (place) h.conditions.push({ status: "demolished", from: ended });
        }
        const closed = first(d["official closure"]);
        if (closed && place) h.conditions.push({ status: "closed", from: closed });
      }
      const addr = first(d["street address"]);
      if (addr && place) h.addresses.push({ raw: addr });
      if (place) {
        fact("architect", d["architect"]);
        fact("architectural_style", d["architectural style"]);
      }
      fact("nrhp_ref", d["NRHP reference number"]);
      if (d.id) fact("wikidata", d.id);
      break;
    }
    case "gary_heritage_survey": {
      const built = yearish(d.built);
      if (built) h.set.from = built;
      if (d.demolished) {
        const on = yearish(d.demolishedOn);
        if (on) h.set.until = on;
        h.conditions.push({ status: "demolished", ...(on ? { from: on } : {}) });
      }
      if (d.historicalName) h.names.push({ name: String(d.historicalName), type: "historic" });
      if (d.currentName && d.currentName !== d.historicalName) h.names.push({ name: String(d.currentName), type: "common" });
      if (d.address) h.addresses.push({ raw: String(d.address) });
      fact("architect", d.designer);
      fact("architectural_style", d.style);
      break;
    }
    case "shaard": {
      if (d.name) h.names.push({ name: titleCase(String(d.name)), type: "historic" });
      if (/demolish/i.test(String(d.rating ?? ""))) h.conditions.push({ status: "demolished", note: "Rated Demolished in the Indiana Historic Sites and Structures Survey." });
      break;
    }
    case "indiana_parcel_history": {
      if (d.address && place) h.addresses.push({ raw: titleCase(String(d.address)), note: `In Indiana's statewide parcel layer for ${d.harvest}.` });
      fact("parcel_number", d.parcel);
      break;
    }
    case "openhistoricalmap": {
      const name = first(d.name) ?? first(d.old_name);
      if (name) h.names.push({ name, type: "historic", ...(d.start_date ? { from: String(d.start_date) } : {}), ...(d.end_date ? { until: String(d.end_date) } : {}) });
      if (place && d.building && d.end_date) h.conditions.push({ status: "demolished", from: String(d.end_date), confidence: "probable", note: "OpenHistoricalMap maps the building until this year." });
      if (place && d.address) h.addresses.push({ raw: String(d.address) });
      break;
    }
    case "lake_county_parcels": {
      if (d.address) h.addresses.push({ raw: titleCase(String(d.address)) });
      fact("parcel_number", d.parcel);
      break;
    }
  }
  return h;
}

/** Whether a source's results can go in images.md. */
export const photoSource = (sourceId: string) => PHOTO_SOURCES.has(sourceId);

/**
 * Photographs added to images.md: free-licence images the file doesn't have
 * yet, numbered after the ones it has. Returns the new file and how many were
 * added.
 */
export function addImages(images: string, items: FormattedItem[], max: number): { images: string; added: number } {
  const have = parseImageDoc(images).images;
  const urls = new Set(have.flatMap((i) => [i.url, i.sourceUrl]));
  let n = have.length;
  const blocks: string[] = [];
  for (const it of items) {
    if (blocks.length >= max) break;
    if (!it.image || urls.has(it.image) || (it.url && urls.has(it.url))) continue;
    // A crop of your own map is served by DecayHarness only, not a web address the site can use.
    if (!/^https?:\/\//.test(it.image)) continue;
    if (/link and cite only/i.test(it.license ?? "")) continue;
    n++;
    const alt = `${it.title.replace(/[[\]]/g, "")}${it.date ? `, ${it.date}` : ""}`;
    const desc = [it.title, it.author ? `By ${it.author}` : "", it.publisher ?? "", it.license ?? ""].filter(Boolean).join(". ").replace(/\.\./g, ".");
    blocks.push(`## Image ${n}\n\n![${alt}](${it.image})\n\n**Source URL**: ${it.url ?? it.image}\n**Taken Date**: ${it.date ?? "unknown"}\n**Description**: ${desc}.`);
    urls.add(it.image);
  }
  if (!blocks.length) return { images, added: 0 };
  return { images: `${images.trim() ? `${images.trim()}\n\n` : ""}${blocks.join("\n\n")}\n`, added: blocks.length };
}

const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);

/** Only what the site's vocabulary has: conditions, fact keys and link types it doesn't know are dropped. */
export function withVocabulary(h: Hydration, v: Vocabulary): Hydration {
  const has = (entries: { id: string; label: string }[], id: unknown) => !!lookup(entries, id);
  return {
    ...h,
    conditions: h.conditions.filter((r) => has(v.conditions, r.status)),
    facts: h.facts.filter((r) => has(v.facts, r.key)),
    links: h.links.filter((r) => has(v.link_types, r.predicate)),
  };
}
