/**
 * Grouping a long list of articles so one writer takes each group: articles
 * that belong together (one links to another, they share link targets, the
 * same street, they stand next to each other, they share a distinctive name)
 * end up in the same group, so a single agent researches them once, keeps
 * them consistent and links them to each other. Browser-safe, so the batch
 * form previews exactly the groups the server will create.
 */
import { addressesOf, asBundle, linksOf, pageName, shapesOf } from "./bundle";
import { type Pos, centerOf, metersBetween } from "./geo";
import type { Subject } from "./types";

export interface GroupInput {
  title: string;
  subject?: Subject;
  seed?: unknown;
}

export interface Group {
  name: string;
  /** Indices into the input list. */
  items: number[];
  /** Why these are together. */
  reasons: string[];
}

export interface GroupOptions {
  /** Most articles one writer takes (default 6). */
  maxSize?: number;
  /** Put articles with no strong tie together anyway, by street and place, up to maxSize (default true). */
  packLoose?: boolean;
}

interface Features {
  name: string;
  norm: string;
  slug: string | null;
  kind: string | null;
  street: string | null;
  center: Pos | null;
  targets: Set<string>;
  words: Set<string>;
}

const norm = (s: unknown) =>
  String(s ?? "")
    .toLowerCase()
    .replace(/&/g, " and ")
    .replace(/[^a-z0-9]+/g, " ")
    .replace(/^the /, "")
    .trim();

/** Words too common in page names to tie two pages together. */
const GENERIC = new Set(
  "the and of building buildings company co inc corporation corp house hall church school theater theatre hotel store shop street st avenue ave road rd boulevard blvd drive lane place park station bank office offices block row apartments apartment center centre club society association court motel restaurant bar tavern inn mill works plant factory home homes market north south east west new old first second third fourth fifth sixth seventh eighth ninth tenth gary city county indiana fire strike shooting murder death opening closing demolition".split(" "),
);

/** "791 Broadway, Gary" → "broadway"; "4 W. 6th Ave" → "6th avenue". */
export function streetOf(address: unknown): string | null {
  const a = String(address ?? "").split(",")[0]!.trim();
  const m = /^\d+[a-z]?(?:\s*-\s*\d+[a-z]?)?\s+(.+)$/i.exec(a);
  const s = norm(m ? m[1] : "")
    .replace(/^(n|s|e|w|north|south|east|west)\s+/, "")
    .replace(/\b(st|street)$/, "street")
    .replace(/\b(ave|av|avenue)$/, "avenue")
    .replace(/\b(blvd|boulevard)$/, "boulevard")
    .replace(/\b(rd|road)$/, "road")
    .trim();
  return s || null;
}

function features(it: GroupInput): Features {
  const b = it.seed ? asBundle(it.seed) : null;
  const page = b?.pages[0];
  const name = it.subject?.name ?? (page ? pageName(page) : it.title);
  const address = it.subject?.address ?? (page ? addressesOf(page)[0]?.raw : undefined);
  const shapes = page ? shapesOf(page).map((s) => s.geometry).filter(Boolean) : [];
  const targets = new Set<string>();
  let street = streetOf(address);
  if (page)
    for (const l of linksOf(page)) {
      if (!l.target) continue;
      targets.add(norm(l.target));
      // Its street, when the address doesn't say.
      if (!street && l.predicate === "located_on") street = norm(l.target).replace(/\b(st)$/, "street").replace(/\b(ave)$/, "avenue");
    }
  return {
    name,
    norm: norm(name),
    slug: page?.slug ? String(page.slug).toLowerCase() : null,
    kind: it.subject?.kind ?? (page?.kind ? String(page.kind) : null),
    street,
    center: shapes.length ? centerOf(shapes) : null,
    targets,
    words: new Set(norm(name).split(" ").filter((w) => w.length > 3 && !GENERIC.has(w) && !/^\d+$/.test(w))),
  };
}

/** How strongly two articles belong together, and why. */
function affinity(a: Features, b: Features): { score: number; why: string[] } {
  let score = 0;
  const why: string[] = [];
  const names = (f: Features) => [f.norm, ...(f.slug ? [f.slug.replace(/-/g, " ")] : [])];
  if (names(b).some((n) => a.targets.has(n)) || names(a).some((n) => b.targets.has(n))) {
    score += 4;
    why.push(`${a.name} and ${b.name} link to each other`);
  }
  const shared = [...a.targets].filter((t) => b.targets.has(t));
  if (shared.length) {
    score += Math.min(4, 2 * shared.length);
    why.push(`both link to ${shared.slice(0, 2).join(", ")}`);
  }
  if (a.street && a.street === b.street) {
    score += 2;
    why.push(`both on ${a.street}`);
  }
  if (a.center && b.center) {
    const d = metersBetween(a.center, b.center);
    if (d <= 120) (score += 3), why.push(`${Math.round(d)} m apart`);
    else if (d <= 300) (score += 2), why.push(`${Math.round(d)} m apart`);
    else if (d <= 800) score += 1;
  }
  const words = [...a.words].filter((w) => b.words.has(w));
  if (words.length) {
    score += 2;
    why.push(`both named "${words[0]}"`);
  }
  if (a.kind && a.kind === b.kind) score += 0.5;
  return { score, why };
}

export function groupItems(items: GroupInput[], opts: GroupOptions = {}): Group[] {
  const max = Math.max(1, Math.min(50, opts.maxSize ?? 6));
  const f = items.map(features);
  const n = items.length;
  const pairs: { i: number; j: number; score: number; why: string[] }[] = [];
  for (let i = 0; i < n; i++)
    for (let j = i + 1; j < n; j++) {
      const a = affinity(f[i]!, f[j]!);
      if (a.score >= 2) pairs.push({ i, j, ...a });
    }
  pairs.sort((x, y) => y.score - x.score || x.i - y.i || x.j - y.j);

  // Union strongest ties first, never past the size limit.
  const parent = items.map((_, i) => i);
  const members = items.map((_, i) => [i]);
  const reasons = items.map(() => [] as string[]);
  const find = (x: number): number => (parent[x] === x ? x : (parent[x] = find(parent[x]!)));
  for (const p of pairs) {
    const a = find(p.i);
    const b = find(p.j);
    if (a === b) {
      if (reasons[a]!.length < 6) reasons[a]!.push(...p.why.filter((w) => !reasons[a]!.includes(w)).slice(0, 1));
      continue;
    }
    if (members[a]!.length + members[b]!.length > max) continue;
    parent[b] = a;
    members[a] = [...members[a]!, ...members[b]!];
    reasons[a] = [...new Set([...reasons[a]!, ...reasons[b]!, ...p.why])].slice(0, 6);
  }
  const roots = [...new Set(items.map((_, i) => find(i)))];
  const tied: Group[] = [];
  const loose: number[] = [];
  for (const r of roots) {
    const m = members[r]!.sort((x, y) => x - y);
    if (m.length > 1) tied.push({ name: "", items: m, reasons: reasons[r]! });
    else loose.push(m[0]!);
  }

  // The rest, packed by street and place so a writer's group is at least nearby.
  const packed: Group[] = [];
  if (opts.packLoose !== false && loose.length > 1) {
    const order = [...loose].sort((x, y) => {
      const a = f[x]!;
      const b = f[y]!;
      return (a.street ?? "~").localeCompare(b.street ?? "~") || (a.center?.[1] ?? 99) - (b.center?.[1] ?? 99) || (a.center?.[0] ?? 999) - (b.center?.[0] ?? 999) || a.norm.localeCompare(b.norm);
    });
    for (let k = 0; k < order.length; k += max) {
      const chunk = order.slice(k, k + max);
      const streets = [...new Set(chunk.map((x) => f[x]!.street).filter(Boolean))];
      packed.push({ name: "", items: chunk.sort((x, y) => x - y), reasons: [streets.length === 1 ? `no strong ties; all on ${streets[0]}` : "no strong ties; packed by street and place"] });
    }
  } else for (const x of loose) packed.push({ name: "", items: [x], reasons: ["no strong ties to the others"] });

  const groups = [...tied.sort((a, b) => b.items.length - a.items.length || a.items[0]! - b.items[0]!), ...packed];
  for (const g of groups) g.name = groupName(g.items.map((x) => f[x]!));
  return groups;
}

function groupName(fs: Features[]): string {
  const streets = fs.map((x) => x.street).filter(Boolean) as string[];
  const top = streets.sort((a, b) => streets.filter((s) => s === b).length - streets.filter((s) => s === a).length)[0];
  const title = (s: string) => s.replace(/\b\w/g, (c) => c.toUpperCase());
  if (fs.length === 1) return fs[0]!.name;
  if (top && streets.filter((s) => s === top).length >= Math.ceil(fs.length / 2)) return `${title(top)}: ${fs[0]!.name} and ${fs.length - 1} more`;
  return `${fs[0]!.name} and ${fs.length - 1} more`;
}
