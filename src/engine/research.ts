/**
 * The Research tab: every result lookups found for an article, kept out of the
 * article and out of the conversation until a person (or a stage's `save`)
 * uses it. One entry per result, however many stages, terms or subjects found
 * it. Stored as research.json in the article folder.
 */
import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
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
  first: number;
  last: number;
  dismissed?: boolean;
  /** The bundle source key it was cited as. */
  cited?: string;
  /** What a person added from it ("name Palace Theatre"). */
  used?: string[];
}

const hitKey = (source: string, item: FormattedItem, subject?: string) =>
  `${source}|${(subject ?? "").toLowerCase()}|${(item.url ?? item.title).toLowerCase()}|${item.url ? "" : (item.text ?? "").slice(0, 80).toLowerCase()}`;

export function readResearch(workspace: string): ResearchHit[] {
  const file = join(workspace, RESEARCH_FILE);
  if (!workspace || !existsSync(file)) return [];
  try {
    const v = JSON.parse(readFileSync(file, "utf8")) as unknown;
    return Array.isArray(v) ? (v as ResearchHit[]) : [];
  } catch {
    return [];
  }
}

function write(workspace: string, hits: ResearchHit[]) {
  const file = join(workspace, RESEARCH_FILE);
  writeFileSync(`${file}.tmp`, JSON.stringify(hits, null, 1));
  renameSync(`${file}.tmp`, file);
}

/** Add what a lookup found; a result already there gets the new stage and terms. Returns how many were new. */
export function addResearch(
  workspace: string,
  found: { stage: { id: string; title: string }; source: string; sourceTitle: string; subject?: string; items: { item: FormattedItem; terms: string[]; score?: number }[] },
): number {
  if (!workspace || !existsSync(workspace)) return 0;
  const hits = readResearch(workspace);
  const byKey = new Map(hits.map((h) => [hitKey(h.source, h.item, h.subject), h]));
  const now = Date.now();
  let added = 0;
  for (const { item, terms, score } of found.items) {
    const k = hitKey(found.source, item, found.subject);
    const have = byKey.get(k);
    if (have) {
      if (!have.stages.some((s) => s.id === found.stage.id)) have.stages.push(found.stage);
      for (const t of terms) if (!have.terms.includes(t)) have.terms.push(t);
      if (score !== undefined) have.score = Math.max(have.score ?? 0, score);
      have.last = now;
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
      first: now,
      last: now,
    };
    hits.push(hit);
    byKey.set(k, hit);
    added++;
  }
  // Keep it bounded: the oldest dismissed results go first.
  if (hits.length > 3000) hits.sort((a, b) => Number(!!b.dismissed) - Number(!!a.dismissed) || b.last - a.last).splice(3000);
  write(workspace, hits);
  return added;
}

export function updateResearch(workspace: string, id: string, fn: (h: ResearchHit) => void): ResearchHit {
  const hits = readResearch(workspace);
  const hit = hits.find((h) => h.id === id);
  if (!hit) throw new Error(`no research result ${id}`);
  fn(hit);
  write(workspace, hits);
  return hit;
}
