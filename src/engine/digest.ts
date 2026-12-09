/**
 * What to read first, out of everything the lookups found: the directories'
 * timeline (what each edition lists at the address and under the name, and
 * which editions don't), the strongest few results from each source, and
 * what the place-based sources have. Shown at the top of the Research tab
 * and written to RESEARCH.md in the article folder, so that a person (or a
 * writer) consults a page of evidence, not hundreds of hits.
 */
import { SOURCE_CATALOG } from "../core/lookups";
import { houseNumbers, parseAddress } from "../core/names";
import type { ResearchHit } from "./research";

export const DIGEST_FILE = "RESEARCH.md";

/** A directory edition, to say which ones don't list the subject. */
export interface Edition {
  title: string;
  year: string;
}

export interface TimelineRow {
  year: string;
  edition: string;
  /** What the listing says (name, address, occupation…), as printed. */
  listing: string;
  name?: string;
  address?: string;
  page?: string;
  section?: string;
  image?: string;
  /** Matched by the subject's name, its address, both, or only a short form of the name (check it). */
  by: "name" | "address" | "both" | "partial";
  /** The house number of the listing's address, to group a building's tenants. */
  number?: string;
  /** An organization's flow: someone else at one of its addresses. */
  also?: boolean;
  hit: string;
}

/** Which research flow a run took (its `flow` variable): what the readback leads with. */
export type Flow = "person" | "organization" | "building";

/** What was searched, so the reader knows what "not found" covers. */
export interface Searched {
  names: string[];
  short: string[];
  /** Each address searched, with the house numbers a range stands for. */
  addresses: { address: string; numbers: number[] }[];
  /** The sources searched, by title. */
  sources: string[];
  /** Directory editions searched, and their years. */
  directories: number;
  span?: [string, string];
  /** The above as sentences, for display. */
  lines: string[];
}

export interface Digest {
  flow?: Flow;
  searched: Searched;
  /** Directory listings by year (best first within a year). */
  timeline: TimelineRow[];
  /** Listings left out of the timeline (past `perYear` in a year), by year. */
  more: Record<string, number>;
  /** Directory editions searched that list neither the name nor the address. */
  notListed: Edition[];
  /** Results to read first: about the subject by name or address, the best few of each source. */
  first: ResearchHit[];
  /** Place sources (maps, parcels, aerials, the historic map): their best few each. */
  place: ResearchHit[];
  /** How many results there are in all, and how many the digest leaves in the Research tab. */
  total: number;
  rest: number;
}

const PLACE_ONLY = new Set(SOURCE_CATALOG.filter((s) => s.needs.length === 1 && s.needs[0] === "place").map((s) => s.id));
const STRONG = 0.85;

const str = (v: unknown) => (typeof v === "string" ? v : typeof v === "number" ? String(v) : "");

/** Build the digest from a run's research (dismissed results left out). */
export function buildDigest(
  hits: ResearchHit[],
  editions: Edition[] = [],
  opts: { perSource?: number; max?: number; perYear?: number; flow?: string; vars?: Record<string, string[]>; consulted?: string[] } = {},
): Digest {
  const live = hits.filter((h) => !h.dismissed);
  const flow = (["person", "organization", "building"] as const).find((f) => f === opts.flow?.toLowerCase());
  const perSource = opts.perSource ?? 3;
  const max = opts.max ?? 15;

  // Directories: corpus rows with a year, about the subject.
  const timeline: TimelineRow[] = [];
  const seen = new Set<string>();
  for (const h of live) {
    if (h.source !== "corpus") continue;
    const d = h.item.data ?? {};
    const year = str(d.year) || str(h.item.date).slice(0, 4);
    // About the subject: its name or its address in the listing (or, unscored, a good match to a search term).
    if (!year || (h.relevance !== undefined ? !h.relevanceBy : (h.score ?? 0) < STRONG)) continue;
    const listing = str(d.text) || str(h.item.text).split("\n")[0]!.replace(/\s*\[[^\]]*\]$/, "");
    const by = h.relevanceBy ?? "name";
    const number = parseAddress(str(d.address))?.number;
    const k = `${year}|${listing.toLowerCase()}`;
    if (seen.has(k)) continue;
    seen.add(k);
    timeline.push({
      year,
      edition: h.item.cite?.title ?? h.sourceTitle,
      listing: listing.replace(/\s+/g, " ").trim(),
      ...(str(d.name) ? { name: str(d.name) } : {}),
      ...(str(d.address) ? { address: str(d.address) } : {}),
      ...(str(d.page) ? { page: str(d.page) } : {}),
      ...(str(d.section) ? { section: str(d.section) } : {}),
      ...(h.item.image ? { image: h.item.image } : {}),
      by,
      ...(number ? { number } : {}),
      ...(flow === "organization" && by === "address" ? { also: true } : {}),
      hit: h.id,
    });
  }
  // A building: each year's tenants by house number. Otherwise the subject's own listings first.
  timeline.sort((a, b) => a.year.localeCompare(b.year) || (flow === "building" ? houseOrder(a) - houseOrder(b) || a.listing.localeCompare(b.listing) : order(a) - order(b)));
  const listedYears = new Set(timeline.map((t) => t.year));
  // An apartment block lists dozens at its address each year: the subject's own listings first, then a few.
  const perYear = opts.perYear ?? (flow === "building" ? 40 : 10);
  const more: Record<string, number> = {};
  const counted = new Map<string, number>();
  const kept = timeline.filter((t) => {
    const n = (counted.get(t.year) ?? 0) + 1;
    counted.set(t.year, n);
    if (n <= perYear) return true;
    more[t.year] = (more[t.year] ?? 0) + 1;
    return false;
  });
  const notListed = editions.filter((e) => e.year && !listedYears.has(e.year)).sort((a, b) => a.year.localeCompare(b.year));

  // Read first: about the subject, strongest first, a few per source.
  const strength = (h: ResearchHit) => (h.relevance ?? 0) * 2 + (h.score ?? 0) + Math.min(h.terms.length, 5) * 0.05 + (h.item.date ? 0.05 : 0);
  const pick = (list: ResearchHit[]) => {
    const per = new Map<string, number>();
    const out: ResearchHit[] = [];
    for (const h of list.sort((a, b) => strength(b) - strength(a) || a.first - b.first)) {
      const n = per.get(h.source) ?? 0;
      if (n >= perSource) continue;
      per.set(h.source, n + 1);
      out.push(h);
      if (out.length >= max) break;
    }
    return out;
  };
  // A result that only matches a short form of the name ("Sears") is a lead, not something to read first.
  const first = pick(
    live.filter(
      (h) => h.source !== "corpus" && !PLACE_ONLY.has(h.source) && (h.cited || (h.relevanceBy !== "partial" && ((h.relevance ?? 0) >= STRONG || (h.score ?? 0) >= STRONG))),
    ),
  );
  const place = pick(live.filter((h) => PLACE_ONLY.has(h.source)));
  const shown = new Set([...first, ...place].map((h) => h.id));
  for (const t of kept) shown.add(t.hit);
  const v = opts.vars ?? {};
  const years = editions.map((e) => e.year).filter(Boolean).sort();
  const base: Omit<Searched, "lines"> = {
    names: v.names ?? [],
    short: v.short_names ?? [],
    // The places as given (a range once, not each spelling of it), with the numbers each stands for.
    addresses: unique((v.places?.length ? v.places : (v.addresses ?? [])).map((x) => x.split(",")[0]!.trim()).filter(Boolean)).map((address) => ({
      address,
      numbers: houseNumbers(parseAddress(address)?.number ?? ""),
    })),
    sources: (opts.consulted ?? []).map((id) => (id === "corpus" ? "Your files" : (SOURCE_CATALOG.find((s) => s.id === id)?.title ?? id))),
    directories: editions.length,
    ...(years.length ? { span: [years[0]!, years.at(-1)!] as [string, string] } : {}),
  };
  const searched: Searched = { ...base, lines: searchedLines(base) };
  return { ...(flow ? { flow } : {}), searched, timeline: kept, more, notListed, first, place, total: live.length, rest: live.length - shown.size };
}

const order = (t: TimelineRow) => (t.by === "both" ? 0 : t.by === "name" ? 1 : t.by === "address" ? 2 : 3) + (t.section === "alphabetical" ? 0 : t.section === "street" ? 0.1 : 0.2);
const houseOrder = (t: TimelineRow) => (t.number ? (houseNumbers(t.number)[0] ?? 1e9) : 1e9) + (t.section === "street" ? 0 : 0.1);

/** "900–910 Broadway → 900, 902 … 910": what a range was searched as. */
export function rangeText(a: { address: string; numbers: number[] }): string {
  const n = a.numbers;
  if (n.length < 2) return a.address;
  const list = n.length <= 4 ? n.join(", ") : `${n[0]}, ${n[1]} … ${n.at(-1)}`;
  return `${a.address} → ${list}`;
}

/** The heading of the directories section, by flow. */
export function timelineTitle(flow?: Flow): string {
  return flow === "building" ? "Tenants by year" : flow === "person" ? "Where they lived and worked" : flow === "organization" ? "Listings and locations" : "In the directories";
}

/** The digest as Markdown (RESEARCH.md). */
export function digestMarkdown(d: Digest, subject: string): string {
  const out: string[] = [`# Research: ${subject}`, ""];
  out.push(
    `${d.total} result${d.total === 1 ? "" : "s"} in all. Below is what to read first; the rest (${d.rest}) are in the Research tab. Every one is a candidate: check it is about this subject before using it.`,
    "",
  );
  const cell = (s: string) => s.replace(/\|/g, "/");
  const where = (t: TimelineRow) => `${t.edition}${t.page ? `, p. ${t.page}` : ""}${t.section ? ` (${t.section})` : ""}`;
  const found = (t: TimelineRow) => (t.by === "partial" ? "check: partial name" : t.by === "both" ? "name + address" : t.by);
  if (d.timeline.length || d.notListed.length) {
    out.push(`## ${timelineTitle(d.flow)}`, "");
    if (d.flow === "building") {
      // One row a year, each listing under its house number.
      out.push("| Year | Who was listed | Where |", "|---|---|---|");
      for (const [year, rows] of byYear(d.timeline)) {
        const groups = new Map<string, string[]>();
        for (const t of rows) {
          const k = t.address || t.number || "?";
          groups.set(k, [...(groups.get(k) ?? []), (t.address && t.name ? t.name : t.listing).trim()]);
        }
        const who = [...groups].map(([a, names]) => `**${a}:** ${unique(names).join("; ")}`).join(" · ");
        out.push(`| ${year} | ${cell(who)}${d.more[year] ? ` · … and ${d.more[year]} more` : ""} | ${cell(unique(rows.map((t) => t.edition)).join(", "))} |`);
      }
      if (d.notListed.length) out.push("", `No one listed at these addresses: ${d.notListed.map((e) => `${e.year} (${e.title})`).join(", ")}. Vacant, gone, or not yet built.`);
    } else {
      out.push("| Year | Listing | Where | Found by |", "|---|---|---|---|");
      const own = d.timeline.filter((t) => !t.also);
      for (const t of own) out.push(`| ${t.year} | ${cell(t.listing)} | ${cell(where(t))} | ${found(t)} |`);
      for (const [y, n] of Object.entries(d.more)) out.push(`| ${y} | … and ${n} more (in the Research tab) | | |`);
      const also = d.timeline.filter((t) => t.also);
      if (also.length) {
        out.push("", "Also at its addresses:", "");
        for (const [year, rows] of byYear(also)) out.push(`- ${year}: ${rows.map((t) => t.listing).join("; ")}`);
      }
      if (d.notListed.length) out.push("", `Not listed (neither the name nor the address): ${d.notListed.map((e) => `${e.year} (${e.title})`).join(", ")}.`);
    }
    out.push("");
  }
  const list = (title: string, hits: ResearchHit[]) => {
    if (!hits.length) return;
    out.push(`## ${title}`, "");
    for (const h of hits) {
      const head = h.item.url ? `[${h.item.title}](${h.item.url})` : h.item.title;
      const meta = [h.item.date, h.sourceTitle, h.relevanceWhy ? `matches ${h.relevanceWhy}` : "", h.terms.length ? `found by ${h.terms.slice(0, 4).join(", ")}` : ""].filter(Boolean).join(" · ");
      out.push(`- **${head}** (${meta})`);
      if (h.item.text) out.push(`  > ${h.item.text.replace(/\s+/g, " ").slice(0, 400)}`);
    }
    out.push("");
  };
  list("Read first", d.first);
  list("At the place", d.place);
  out.push(...searchedMarkdown(d.searched));
  return `${out.join("\n").trim()}\n`;
}

const unique = (xs: string[]) => [...new Set(xs)];

function byYear(rows: TimelineRow[]): [string, TimelineRow[]][] {
  const m = new Map<string, TimelineRow[]>();
  for (const t of rows) m.set(t.year, [...(m.get(t.year) ?? []), t]);
  return [...m];
}

/** What was searched, as lines (the end of RESEARCH.md, the foot of the Research tab). */
export function searchedLines(s: Omit<Searched, "lines">): string[] {
  const out: string[] = [];
  const few = (xs: string[], n = 10) => (xs.length > n ? `${xs.slice(0, n).join(", ")} and ${xs.length - n} more` : xs.join(", "));
  if (s.names.length) out.push(`Names: ${few(s.names)}`);
  if (s.short.length) out.push(`Short forms (searched, but a match on one alone is only a lead): ${few(s.short)}`);
  if (s.addresses.length) out.push(`Addresses: ${s.addresses.map(rangeText).join("; ")}`);
  if (s.directories) out.push(`${s.directories} director${s.directories === 1 ? "y" : "ies"}${s.span ? (s.span[0] === s.span[1] ? `, ${s.span[0]}` : `, ${s.span[0]}–${s.span[1]}`) : ""}`);
  if (s.sources.length) out.push(`Sources: ${s.sources.join(", ")}`);
  return out;
}

function searchedMarkdown(s: Searched): string[] {
  const lines = s.lines;
  return lines.length ? ["## What was searched", "", ...lines.map((l) => `- ${l}`), ""] : [];
}
