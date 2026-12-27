/**
 * The Research tab: every result lookups found for an article, kept out of the
 * article and out of the conversation until a person (or a stage's `save`)
 * uses it. One entry per result, however many stages, terms or subjects found
 * it. Stored as research.json in the article folder.
 */
import { existsSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { guessShape, matchName } from "../core/names";
import type { FormattedItem } from "./sources";

export const RESEARCH_FILE = "research.json";

export interface ResearchHit {
  id: string;
  /** The stages that found it (first first). */
  stages: { id: string; title: string }[];
  source: string;
  sourceTitle: string;
  /** The subject it was looked up for, in a run of several. */
  subject?: string;
  /** The search terms (for_each values) that found it. */
  terms: string[];
  item: FormattedItem;
  /** How well it matches what was searched for (0–1), when known. */
  score?: number;
  /** How clearly it is about the subject: its names or addresses in the result (0–1), and which. */
  relevance?: number;
  relevanceWhy?: string;
  /** Whether it names the subject, is at its address, or both. */
  relevanceBy?: "name" | "address" | "both" | "partial";
  first: number;
  last: number;
  dismissed?: boolean;
  /** The bundle source key it was cited as. */
  cited?: string;
  /** What a person added from it ("name Palace Theatre"). */
  used?: string[];
  /** What a person marked it as for this subject (kept with the subject, across runs; not stored here). */
  mark?: "relevant" | "wrong" | "used";
  /** The runs that found it (a subject's research). */
  runs?: string[];
}

/** A result's identity for a subject, whichever run found it. */
export const subjectHitKey = (source: string, item: FormattedItem) =>
  `${source}|${(item.url ?? item.title).toLowerCase()}|${item.url ? "" : (item.text ?? "").slice(0, 80).toLowerCase()}`;

const hitKey = (source: string, item: FormattedItem, subject?: string) =>
  `${source}|${(subject ?? "").toLowerCase()}|${(item.url ?? item.title).toLowerCase()}|${item.url ? "" : (item.text ?? "").slice(0, 80).toLowerCase()}`;

/**
 * research.json as last read or written, per article folder: a big group run's file (every result
 * of every subject, kept whole) isn't parsed again for each lookup. Re-read when the file changed.
 */
const cache = new Map<string, { hits: ResearchHit[]; mtimeMs: number; size: number }>();

export function readResearch(workspace: string): ResearchHit[] {
  const file = join(workspace, RESEARCH_FILE);
  if (!workspace || !existsSync(file)) return [];
  try {
    const st = statSync(file);
    const have = cache.get(file);
    if (have && have.mtimeMs === st.mtimeMs && have.size === st.size) return have.hits;
    const v = JSON.parse(readFileSync(file, "utf8")) as unknown;
    const hits = Array.isArray(v) ? (v as ResearchHit[]) : [];
    cache.set(file, { hits, mtimeMs: st.mtimeMs, size: st.size });
    return hits;
  } catch {
    return [];
  }
}

function write(workspace: string, hits: ResearchHit[]) {
  const file = join(workspace, RESEARCH_FILE);
  writeFileSync(`${file}.tmp`, JSON.stringify(hits));
  renameSync(`${file}.tmp`, file);
  const st = statSync(file);
  cache.set(file, { hits, mtimeMs: st.mtimeMs, size: st.size });
}

/** Add what a lookup found; a result already there gets the new stage and terms. Returns how many were new. */
export function addResearch(
  workspace: string,
  found: {
    stage: { id: string; title: string };
    source: string;
    sourceTitle: string;
    subject?: string;
    items: { item: FormattedItem; terms: string[]; score?: number }[];
    /** What the subject is called and where it is, to score each result by. */
    about?: { names: string[]; addresses: string[]; partials?: string[]; city?: string };
  },
): number {
  return addResearchHits(workspace, found).added;
}

/** addResearch, with the results it added or updated. */
export function addResearchHits(
  workspace: string,
  found: Parameters<typeof addResearch>[1],
): { added: number; touched: ResearchHit[] } {
  if (!workspace || !existsSync(workspace)) return { added: 0, touched: [] };
  const hits = readResearch(workspace);
  const byKey = new Map(hits.map((h) => [hitKey(h.source, h.item, h.subject), h]));
  const now = Date.now();
  let added = 0;
  const touched: ResearchHit[] = [];
  for (const { item, terms, score } of found.items) {
    const k = hitKey(found.source, item, found.subject);
    const have = byKey.get(k);
    const rel = found.about ? relevance(item, found.about) : undefined;
    if (have) {
      if (rel && rel.score > (have.relevance ?? -1)) Object.assign(have, { relevance: rel.score, relevanceWhy: rel.why, ...(rel.by ? { relevanceBy: rel.by } : {}) });
      if (!have.stages.some((s) => s.id === found.stage.id)) have.stages.push(found.stage);
      for (const t of terms) if (!have.terms.includes(t)) have.terms.push(t);
      if (score !== undefined) have.score = Math.max(have.score ?? 0, score);
      have.last = now;
      touched.push(have);
      continue;
    }
    const hit: ResearchHit = {
      id: Bun.hash(k).toString(36),
      stages: [found.stage],
      source: found.source,
      sourceTitle: found.sourceTitle,
      ...(found.subject ? { subject: found.subject } : {}),
      terms: [...terms],
      item,
      ...(score !== undefined ? { score } : {}),
      ...(rel ? { relevance: rel.score, relevanceWhy: rel.why, ...(rel.by ? { relevanceBy: rel.by } : {}) } : {}),
      first: now,
      last: now,
    };
    hits.push(hit);
    byKey.set(k, hit);
    touched.push(hit);
    added++;
  }
  write(workspace, hits);
  return { added, touched };
}

export function updateResearch(workspace: string, id: string, fn: (h: ResearchHit) => void): ResearchHit {
  const hits = readResearch(workspace);
  const hit = hits.find((h) => h.id === id);
  if (!hit) throw new Error(`no research result ${id}`);
  fn(hit);
  write(workspace, hits);
  return hit;
}

/**
 * How clearly a result is about the subject: the best match of any of its
 * names (in the form records print them) or addresses in the result's title
 * and text. A name search finds every Palace Theater; this says which ones
 * name this one, at this address.
 */
export function relevance(
  item: FormattedItem,
  about: { names: string[]; addresses: string[]; partials?: string[]; city?: string },
): { score: number; why: string; by?: "name" | "address" | "both" | "partial" } {
  // Not the line a source adds about how it matched ("(Smiht, one letter off Smith…; score 0.75; from …)"): that isn't the record.
  const own = (item.text ?? "").replace(/\n\([^\n]*\bscore [\d.]+[^\n]*\)\s*$/, "");
  const text = [item.title, item.publisher, own, typeof item.data?.name === "string" ? item.data.name : "", typeof item.data?.address === "string" ? item.data.address : ""].filter(Boolean).join("\n");
  const best = (qs: string[], shape: "address" | "business" | "auto") => {
    let b = { score: 0, why: "", q: "" };
    for (const q of qs) {
      if (!q.trim()) continue;
      const m = matchName(q, text, shape === "auto" ? guessShape(q) : shape);
      if (m.score > b.score) b = { score: m.score, why: m.why, q };
    }
    return b;
  };
  const n = best(about.names, "auto");
  const a = best(about.addresses, "address");
  // A short form ("Sears" of Sears, Roebuck & Co.) finds the listing, but can't say it's this one.
  const p = about.partials?.length ? best(about.partials, "business") : { score: 0, why: "", q: "" };
  // Every town had a Palace Theater and a 791 Broadway: a result from elsewhere (one that never names the
  // town, when the town is known) counts for less. Your own files are of the town already (no city given).
  if (about.city && !new RegExp(`\\b${about.city.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\b`, "i").test(text)) {
    for (const m of [n, a, p]) if (m.score) (m.score *= 0.75), (m.why = `${m.why}, but not ${about.city}`);
  }
  const strong = (x: { score: number }) => x.score >= 0.85;
  if (!strong(n) && !strong(a) && p.score >= 0.8) return { score: Math.min(0.7, p.score), why: `only “${p.q}”, not the full name`, by: "partial" };
  const top = n.score >= a.score ? n : a;
  const by = strong(n) && strong(a) ? "both" : strong(n) ? "name" : strong(a) ? "address" : undefined;
  return { score: Math.round(top.score * 100) / 100, why: by === "both" ? `${n.why} at ${a.why}` : top.why, ...(by ? { by } : {}) };
}
