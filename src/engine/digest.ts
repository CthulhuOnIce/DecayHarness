/**
 * What to read first, out of everything the lookups found: the directories'
 * timeline (what each edition lists at the address and under the name, and
 * which editions don't), the strongest few results from each source, and
 * what the place-based sources have. Shown at the top of the Research tab
 * and written to RESEARCH.md in the article folder, so that a person (or a
 * writer) consults a page of evidence, not hundreds of hits.
 */
import { SOURCE_CATALOG } from "../core/lookups";
import { houseNumbers, markMatches, parseAddress } from "../core/names";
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
  /** A possible match: what it was close to. */
  why?: string;
  /** What was searched that found it: the names and addresses to highlight in the listing. */
  marks?: string[];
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
  /** Sources that couldn't be searched, and why. */
  problems?: string[];
  /** The above as sentences, for display. */
  lines: string[];
}

export interface Digest {
  /** The subject it is about, in a run of several. */
  subject?: string;
  flow?: Flow;
  searched: Searched;
  /** Directory listings by year (best first within a year). */
  timeline: TimelineRow[];
  /** Listings left out of the timeline (past `perYear` in a year), by year. */
  more: Record<string, number>;
  /** Directory editions searched that list neither the name nor the address. */
  notListed: Edition[];
  /** Directory listings close to a name or an address searched, but not clearly it (an OCR slip, a misspelling): to check. */
  maybe: TimelineRow[];
  /** Every aerial photo of the place, oldest first. */
  aerials: ResearchHit[];
  /** Results to read first: about the subject by name or address, the best few of each source. */
  first: ResearchHit[];
  /** Every crop of your own maps (Workbench books, GeoTIFFs) at the place, whichever lookup found it: all of them, first. */
  yours: ResearchHit[];
  /** Place sources (maps, parcels, the historic map): their best few each (historic maps of the town or smaller, most detailed first). */
  place: ResearchHit[];
  /** How many results there are in all, and how many the digest leaves in the Research tab. */
  total: number;
  rest: number;
}

const PLACE_ONLY = new Set(SOURCE_CATALOG.filter((s) => s.needs.length === 1 && s.needs[0] === "place").map((s) => s.id));
const AERIALS = new Set(["indiana_aerials", "naip"]);
const isAerial = (h: ResearchHit) => AERIALS.has(h.source);
/** Of the place: a place-only source's, or a crop of one of your maps (which the Sanborn lookup returns too). */
const atPlace = (h: ResearchHit) => PLACE_ONLY.has(h.source) || !!h.item.data?.yours;
const isYours = (h: ResearchHit) => !!h.item.data?.yours;
/** A historic map larger than the town (a county, a state, the world): kept in the Research tab, folded there, not picked. */
const isLargeMap = (h: ResearchHit) => typeof h.item.data?.scale === "string" && h.item.data.scale !== "town";
const areaOf = (h: ResearchHit) => (typeof h.item.data?.area_km2 === "number" ? h.item.data.area_km2 : Infinity);
const MAYBE = 0.6;
const STRONG = 0.85;

/**
 * A scanned listing's crop with every term that found it highlighted (the crop's URL names one;
 * a listing found by "John A. Smith" and "712 Broadway" gets both marked).
 */
export function markedImage(url: string, terms: string[]): string {
  if (!/^\/api\/corpus\/[^/]+\/listing\//.test(url) || !terms.length) return url;
  const [base] = url.split("?");
  return `${base}?mark=${encodeURIComponent([...new Set(terms)].join("|"))}`;
}

/** A listing with what matched in bold, for RESEARCH.md. */
export function boldMarks(text: string, marks: string[] = []): string {
  if (!marks.length) return text;
  let out = "";
  let at = 0;
  for (const [a, b] of markMatches(text, marks)) {
    out += `${text.slice(at, a)}**${text.slice(a, b)}**`;
    at = b;
  }
  return out + text.slice(at);
}

const str = (v: unknown) => (typeof v === "string" ? v : typeof v === "number" ? String(v) : "");

/** Build the digest from a run's research (dismissed results left out). */
export function buildDigest(
  hits: ResearchHit[],
  editions: Edition[] = [],
  opts: { perSource?: number; max?: number; perYear?: number; flow?: string; vars?: Record<string, string[]>; consulted?: string[]; problems?: string[]; subject?: string } = {},
): Digest {
  const live = hits.filter((h) => !h.dismissed);
  const flow = (["person", "organization", "building"] as const).find((f) => f === opts.flow?.toLowerCase());
  const perSource = opts.perSource ?? 3;
  const max = opts.max ?? 15;

  // Directories: corpus rows with a year, about the subject.
  const timeline: TimelineRow[] = [];
  const maybe: (TimelineRow & { strength: number })[] = [];
  const seen = new Set<string>();
  // Your newspaper clippings are newspapers, not directory listings.
  const clipping = (h: ResearchHit) => h.source === "corpus" && h.item.kind === "newspaper";
  for (const h of live) {
    if (h.source !== "corpus" || clipping(h)) continue;
    const d = h.item.data ?? {};
    const year = str(d.year) || str(h.item.date).slice(0, 4);
    const listing = str(d.text) || str(h.item.text).split("\n")[0]!.replace(/\s*\[[^\]]*\]$/, "");
    // About the subject: its name or its address in the listing (or, unscored, a good match to a search term).
    if (!year || (h.relevance !== undefined ? !h.relevanceBy : (h.score ?? 0) < STRONG)) {
      // Close, but not clearly it: a possible match, to check by eye.
      const strength = Math.max(h.relevance ?? 0, h.score ?? 0);
      if (strength >= MAYBE)
        maybe.push({
          year: year || "?",
          edition: h.item.cite?.title ?? h.sourceTitle,
          listing: listing.replace(/\s+/g, " ").trim(),
          ...(str(d.name) ? { name: str(d.name) } : {}),
          ...(str(d.address) ? { address: str(d.address) } : {}),
          ...(str(d.page) ? { page: str(d.page) } : {}),
          ...(h.item.image ? { image: markedImage(h.item.image, h.terms) } : {}),
          by: "name",
          ...(h.terms.length ? { marks: h.terms } : {}),
          hit: h.id,
          strength,
          ...(h.relevanceWhy ? { why: h.relevanceWhy } : h.terms.length ? { why: `close to “${h.terms[0]}”` } : {}),
        });
      continue;
    }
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
      ...(h.item.image ? { image: markedImage(h.item.image, h.terms) } : {}),
      ...(h.terms.length ? { marks: h.terms } : {}),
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
  const pick = (list: ResearchHit[], rank: (h: ResearchHit) => number = strength) => {
    const per = new Map<string, number>();
    const out: ResearchHit[] = [];
    for (const h of list.sort((a, b) => rank(b) - rank(a) || a.first - b.first)) {
      const n = per.get(h.source) ?? 0;
      if (n >= perSource) continue;
      per.set(h.source, n + 1);
      out.push(h);
      if (out.length >= max) break;
    }
    return out;
  };
  // Marked relevant: read first, all of them, ahead of the rest.
  const pinned = live.filter((h) => h.mark === "relevant" && (h.source !== "corpus" || clipping(h)) && !atPlace(h));
  // A result that only matches a short form of the name ("Sears") is a lead, not something to read first.
  const first = [
    ...pinned,
    ...pick(
      live.filter(
        (h) => h.mark !== "relevant" && (h.source !== "corpus" || clipping(h)) && !atPlace(h) && (h.cited || (h.relevanceBy !== "partial" && ((h.relevance ?? 0) >= STRONG || (h.score ?? 0) >= STRONG))),
      ),
    ),
  ];
  // Your maps: every one, oldest first, not thinned out by the pick; then the best of the other sources.
  const yours = live.filter((h) => isYours(h) && !isAerial(h)).sort((a, b) => str(a.item.date).localeCompare(str(b.item.date)) || a.item.title.localeCompare(b.item.title));
  // Historic maps most detailed first (a neighbourhood plan before a map of the county), and not the larger ones.
  const place = pick(
    live.filter((h) => atPlace(h) && !isAerial(h) && !isYours(h) && !isLargeMap(h)),
    (h) => (Number.isFinite(areaOf(h)) ? 10 - Math.log10(areaOf(h) + 1) : strength(h)),
  );
  const aerials = live.filter(isAerial).sort((a, b) => str(a.item.date).localeCompare(str(b.item.date)) || a.source.localeCompare(b.source));
  // The same listing found by several searches is one possible match, under its strongest reading.
  const maybeSeen = new Set<string>();
  const maybeKept = maybe
    .sort((a, b) => b.strength - a.strength)
    .filter((m) => {
      const k = `${m.year}|${m.listing.toLowerCase()}`;
      if (maybeSeen.has(k) || seen.has(k)) return false;
      maybeSeen.add(k);
      return true;
    })
    .map(({ strength: _s, ...row }) => row);
  const shown = new Set([...first, ...yours, ...place, ...aerials].map((h) => h.id));
  for (const m of maybeKept) shown.add(m.hit);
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
    ...(opts.problems?.length ? { problems: opts.problems } : {}),
  };
  const searched: Searched = { ...base, lines: searchedLines(base) };
  return {
    ...(opts.subject ? { subject: opts.subject } : {}),
    ...(flow ? { flow } : {}),
    searched,
    timeline: kept,
    more,
    notListed,
    maybe: maybeKept,
    aerials,
    first,
    yours,
    place,
    total: live.length,
    rest: live.length - shown.size,
  };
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

/** RESEARCH.md for a run of several subjects: an index (a line each), then each subject's section. */
export function runDigestMarkdown(title: string, digests: Digest[]): string {
  if (digests.length === 1) return digestMarkdown(digests[0]!, digests[0]!.subject ?? title);
  const out = [`# Research: ${title}`, "", `${digests.length} subjects, each researched in turn. A line each, then a section each.`, ""];
  for (const d of digests) out.push(`- **[${d.subject}](#${anchor(d.subject ?? "")})**${d.flow ? ` (${d.flow})` : ""}: ${summaryLine(d)}`);
  out.push("");
  for (const d of digests) out.push(digestMarkdown(d, d.subject ?? title, 2).trim(), "");
  return `${out.join("\n").trim()}\n`;
}

/** One subject in a line: its listings, what to read first, the place. */
export function summaryLine(d: Digest): string {
  const years = unique(d.timeline.map((t) => t.year));
  const parts = [
    d.timeline.length ? `${d.timeline.length} directory listing${d.timeline.length === 1 ? "" : "s"} (${years.length > 1 ? `${years[0]}–${years.at(-1)}` : years[0]})` : "not in the directories",
    d.maybe.length ? `${d.maybe.length} possible` : "",
    `${d.first.length} to read first`,
    d.yours?.length ? `${d.yours.length} of your maps` : "",
    d.place.length || d.aerials.length ? `${d.place.length} map${d.place.length === 1 ? "" : "s"}, ${d.aerials.length} aerial${d.aerials.length === 1 ? "" : "s"}` : "",
    d.searched.problems?.length ? `${d.searched.problems.length} source${d.searched.problems.length === 1 ? "" : "s"} couldn't be searched` : "",
  ];
  return parts.filter(Boolean).join(" · ");
}

const anchor = (s: string) => `research-${s.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "")}`;

/** The digest as Markdown (RESEARCH.md, or one subject's section of it). */
export function digestMarkdown(d: Digest, subject: string, depth = 1): string {
  const h = (n: number) => "#".repeat(n + depth - 1);
  const out: string[] = [depth > 1 ? `<a id="${anchor(subject)}"></a>\n\n${h(1)} ${subject}` : `# Research: ${subject}`, ""];
  out.push(
    `${d.total} result${d.total === 1 ? "" : "s"} in all. Below is what to read first; the rest (${d.rest}) are in the Research tab. Every one is a candidate: check it is about this subject before using it.`,
    "",
  );
  const cell = (s: string) => s.replace(/\|/g, "/");
  const where = (t: TimelineRow) => `${t.edition}${t.page ? `, p. ${t.page}` : ""}${t.section ? ` (${t.section})` : ""}`;
  const found = (t: TimelineRow) => (t.by === "partial" ? "check: partial name" : t.by === "both" ? "name + address" : t.by);
  if (d.timeline.length || d.notListed.length) {
    out.push(`${h(2)} ${timelineTitle(d.flow)}`, "");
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
      for (const t of own) out.push(`| ${t.year} | ${cell(boldMarks(t.listing, t.marks))} | ${cell(where(t))} | ${found(t)} |`);
      for (const [y, n] of Object.entries(d.more)) out.push(`| ${y} | … and ${n} more (in the Research tab) | | |`);
      const also = d.timeline.filter((t) => t.also);
      if (also.length) {
        out.push("", "Also at its addresses:", "");
        for (const [year, rows] of byYear(also)) out.push(`- ${year}: ${rows.map((t) => boldMarks(t.listing, t.marks)).join("; ")}`);
      }
      if (d.notListed.length) out.push("", `Not listed (neither the name nor the address): ${d.notListed.map((e) => `${e.year} (${e.title})`).join(", ")}.`);
    }
    out.push("");
  }
  if (d.maybe.length) {
    out.push(`${h(2)} Possible matches`, "", "Close to a name or an address searched, but not clearly this subject (a misspelling, an OCR slip, a namesake). Check each against the scan.", "");
    for (const t of d.maybe) out.push(`- ${t.year}: ${boldMarks(t.listing, t.marks)} (${where(t)})${t.why ? ` · ${t.why}` : ""}`);
    out.push("");
  }
  const list = (title: string, hits: ResearchHit[]) => {
    if (!hits.length) return;
    out.push(`${h(2)} ${title}`, "");
    for (const h of hits) {
      const head = h.item.url ? `[${h.item.title}](${h.item.url})` : h.item.title;
      const meta = [h.item.date, h.sourceTitle, h.relevanceWhy ? `matches ${h.relevanceWhy}` : "", h.terms.length ? `found by ${h.terms.slice(0, 4).join(", ")}` : ""].filter(Boolean).join(" · ");
      out.push(`- **${head}** (${meta})`);
      if (h.item.text) out.push(`  > ${h.item.text.replace(/\s+/g, " ").slice(0, 400)}`);
    }
    out.push("");
  };
  if (d.yours?.length) {
    out.push(`${h(2)} Your maps`, "");
    for (const y of d.yours) {
      out.push(`- **${y.item.title}**${y.item.date ? ` (${y.item.date})` : ""} · found by ${y.sourceTitle}`);
      if (y.item.image) out.push(`  ![${y.item.title}](${y.item.image})`);
    }
    out.push("");
  }
  list("Read first", d.first);
  list("At the place", d.place);
  if (d.aerials.length) {
    out.push(`${h(2)} Aerial photos, year by year`, "");
    for (const a of d.aerials) out.push(`- ${a.item.url ? `[${a.item.date ?? a.item.title}](${a.item.url})` : (a.item.date ?? a.item.title)} · ${a.sourceTitle}${a.item.image ? ` · ![](${a.item.image})` : ""}`);
    out.push("");
  }
  out.push(...searchedMarkdown(d.searched, h(2)));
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
  for (const p of s.problems ?? []) out.push(`Couldn't search ${p}`);
  return out;
}

function searchedMarkdown(s: Searched, h = "##"): string[] {
  const lines = s.lines;
  return lines.length ? [`${h} What was searched`, "", ...lines.map((l) => `- ${l}`), ""] : [];
}
