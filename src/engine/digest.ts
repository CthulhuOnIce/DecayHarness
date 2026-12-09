/**
 * What to read first, out of everything the lookups found: the directories'
 * timeline (what each edition lists at the address and under the name, and
 * which editions don't), the strongest few results from each source, and
 * what the place-based sources have. Shown at the top of the Research tab
 * and written to RESEARCH.md in the article folder, so that a person (or a
 * writer) consults a page of evidence, not hundreds of hits.
 */
import { SOURCE_CATALOG } from "../core/lookups";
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
  /** Matched by the subject's name, its address, or both. */
  by: "name" | "address" | "both";
  hit: string;
}

export interface Digest {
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
export function buildDigest(hits: ResearchHit[], editions: Edition[] = [], opts: { perSource?: number; max?: number; perYear?: number } = {}): Digest {
  const live = hits.filter((h) => !h.dismissed);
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
      by: h.relevanceBy ?? "name",
      hit: h.id,
    });
  }
  timeline.sort((a, b) => a.year.localeCompare(b.year) || order(a) - order(b));
  const listedYears = new Set(timeline.map((t) => t.year));
  // An apartment block lists dozens at its address each year: the subject's own listings first, then a few.
  const perYear = opts.perYear ?? 10;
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
  const first = pick(live.filter((h) => h.source !== "corpus" && !PLACE_ONLY.has(h.source) && ((h.relevance ?? 0) >= STRONG || (h.score ?? 0) >= STRONG || h.cited)));
  const place = pick(live.filter((h) => PLACE_ONLY.has(h.source)));
  const shown = new Set([...first, ...place].map((h) => h.id));
  for (const t of kept) shown.add(t.hit);
  return { timeline: kept, more, notListed, first, place, total: live.length, rest: live.length - shown.size };
}

const order = (t: TimelineRow) => (t.by === "both" ? 0 : t.by === "name" ? 1 : 2) + (t.section === "alphabetical" ? 0 : t.section === "street" ? 0.1 : 0.2);

/** The digest as Markdown (RESEARCH.md). */
export function digestMarkdown(d: Digest, subject: string): string {
  const out: string[] = [`# Research: ${subject}`, ""];
  out.push(
    `${d.total} result${d.total === 1 ? "" : "s"} in all. Below is what to read first; the rest (${d.rest}) are in the Research tab. Every one is a candidate: check it is about this subject before using it.`,
    "",
  );
  if (d.timeline.length || d.notListed.length) {
    out.push("## In the directories", "", "| Year | Listing | Where | Found by |", "|---|---|---|---|");
    for (const t of d.timeline) out.push(`| ${t.year} | ${t.listing.replace(/\|/g, "/")} | ${t.edition}${t.page ? `, p. ${t.page}` : ""}${t.section ? ` (${t.section})` : ""} | ${t.by} |`);
    for (const [y, n] of Object.entries(d.more)) out.push(`| ${y} | … and ${n} more at the address (in the Research tab) | | |`);
    if (d.notListed.length) out.push("", `Not listed (neither the name nor the address): ${d.notListed.map((e) => `${e.year} (${e.title})`).join(", ")}.`);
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
  return `${out.join("\n").trim()}\n`;
}
