/**
 * Decaynet page bundles (docs/bundles.md in Decaynet): reading them, their
 * citations, combining several into one import file, and what changed between
 * two revisions. Browser-safe.
 *
 * A bundle is `{ decaynet_bundle: 1, sources: [...], pages: [...] }`. Decaynet
 * also reads a bare list of pages or a single page; so does this.
 */

export const BUNDLE_VERSION = 1;

export interface BundleSource {
  key?: string;
  id?: string;
  title?: string;
  kind?: string;
  author?: string;
  publisher?: string;
  published?: string | number;
  url?: string;
  archive_url?: string;
  repository?: string;
  call_number?: string;
  notes?: string;
  [k: string]: unknown;
}

export interface When {
  from?: string | number | null;
  until?: string | number | null;
  in?: string | number | null;
  confidence?: string;
  source?: string;
  source_detail?: string;
  note?: string;
}

/** A page as written (Decaynet accepts more spellings; these are the canonical ones). */
export interface BundlePage extends When {
  id?: string;
  slug?: string;
  name?: string;
  kind?: string;
  summary?: string;
  aka?: string[];
  event_type?: string;
  district_type?: string;
  article?: string | { body?: string; status?: string; mode?: string; edit_summary?: string };
  names?: ({ name?: string; type?: string; language?: string } & When)[];
  conditions?: ({ status?: string; description?: string } & When)[] | string;
  facts?: ({ key?: string; value?: unknown } & When)[] | Record<string, unknown>;
  addresses?: (string | ({ raw?: string; house_number?: string; street?: string; unit?: string; postal_code?: string } & When))[];
  links?: ({ predicate?: string; target?: string; direction?: string; target_kind?: string; qualifiers?: Record<string, unknown> } & When)[];
  shapes?: ({ role?: string; geometry?: unknown } & When)[];
  tags?: (string | ({ tag?: string } & When))[];
  external_ids?: { source: string; id: string; url?: string }[] | Record<string, string>;
  banners?: (string | { template?: string; note?: string; title?: string; body?: string; tone?: string })[];
  replace?: string[];
  [k: string]: unknown;
}

export interface Bundle {
  decaynet_bundle?: number;
  exported?: string;
  site?: string;
  sources?: BundleSource[];
  pages: BundlePage[];
  [k: string]: unknown;
}

type Json = Record<string, any>;
const arr = <T>(v: T | T[] | null | undefined): T[] => (v == null ? [] : Array.isArray(v) ? v : [v]);
const str = (v: unknown): string | undefined => (v == null || v === "" ? undefined : String(v).trim() || undefined);

/** Parse bundle text. JSON lines (one page a line) are read too. */
export function parseBundleText(text: string): { bundle: Bundle | null; error: string | null } {
  const t = text.replace(/^﻿/, "").trim();
  if (!t) return { bundle: null, error: "the bundle is empty" };
  try {
    return { bundle: asBundle(JSON.parse(t)), error: null };
  } catch (err) {
    // JSON lines: every non-empty line an object
    const lines = t.split(/\r?\n/).filter((x) => x.trim());
    if (lines.length > 1) {
      try {
        return { bundle: asBundle(lines.map((x) => JSON.parse(x))), error: null };
      } catch {}
    }
    return { bundle: null, error: `not valid JSON: ${(err as Error).message}` };
  }
}

/** Anything Decaynet reads as a bundle, in bundle form (pages under `pages`). */
export function asBundle(input: unknown): Bundle {
  if (Array.isArray(input)) return { pages: input as BundlePage[] };
  if (!input || typeof input !== "object") return { pages: [] };
  const o = input as Json;
  if (Array.isArray(o.bundles)) return mergeBundles(o.bundles).bundle;
  if (Array.isArray(o.pages)) return o as Bundle;
  const pages = o.articles ?? o.entities;
  if (Array.isArray(pages)) return { ...o, pages } as Bundle;
  if (o.name || o.slug || o.id) return { pages: [o as BundlePage] };
  return { ...o, pages: [] } as Bundle;
}

export const pageName = (p: BundlePage) => str(p.name) ?? str((p as Json).title) ?? str(p.slug) ?? "(unnamed page)";
export function articleOf(p: BundlePage): { body: string; status?: string } {
  const a = p.article ?? (p as Json).body ?? (p as Json).text;
  if (typeof a === "string") return { body: a };
  if (a && typeof a === "object") return { body: typeof a.body === "string" ? a.body : "", status: str(a.status) };
  return { body: "" };
}
export const sourceKey = (s: BundleSource) => str(s.key) ?? str(s.id) ?? str(s.title) ?? "";

/** facts as written: a list, or { key: value | { value, ...when } }. */
export function factsOf(p: BundlePage): ({ key?: string; value?: unknown } & When)[] {
  const f = p.facts ?? (p as Json).attributes;
  if (Array.isArray(f)) return f as ({ key?: string; value?: unknown } & When)[];
  if (f && typeof f === "object")
    return Object.entries(f as Json).map(([key, value]) => (value && typeof value === "object" && !Array.isArray(value) ? { key, ...(value as object) } : { key, value }));
  return [];
}
export function conditionsOf(p: BundlePage): ({ status?: string; description?: string } & When)[] {
  const c = p.conditions ?? (p as Json).statuses ?? (p as Json).status;
  return arr(c as unknown[]).map((x) => (typeof x === "string" ? { status: x } : (x as { status?: string } & When)));
}
export function namesOf(p: BundlePage): ({ name?: string; type?: string } & When)[] {
  return arr(p.names as unknown[]).map((x) => (typeof x === "string" ? { name: x } : (x as { name?: string } & When)));
}
export function addressesOf(p: BundlePage): ({ raw?: string } & When)[] {
  return arr((p.addresses ?? (p as Json).address) as unknown[]).map((a) => (typeof a === "string" ? { raw: a } : (a as { raw?: string } & When)));
}
export function linksOf(p: BundlePage) {
  return arr((p.links ?? (p as Json).relations ?? (p as Json).relationships) as Json[]).map((x) => ({
    ...x,
    predicate: str(x.predicate ?? x.type ?? x.relation ?? x.link),
    target: str(x.target ?? x.object ?? x.to ?? x.subject),
  })) as ({ predicate?: string; target?: string; direction?: string; target_kind?: string; qualifiers?: Json } & When)[];
}
export function shapesOf(p: BundlePage): ({ role?: string; geometry?: any } & When)[] {
  return arr((p.shapes ?? (p as Json).geometry ?? (p as Json).geometries) as Json[]).map((g) => (g && g.type && g.coordinates ? { geometry: g } : g));
}
export function tagsOf(p: BundlePage): string[] {
  return arr((p.tags ?? (p as Json).categories) as unknown[])
    .map((t) => (typeof t === "string" ? t : str((t as Json)?.tag ?? (t as Json)?.slug ?? (t as Json)?.label)))
    .filter((x): x is string => !!x);
}
export function bannersOf(p: BundlePage): { template?: string; note?: string; title?: string; body?: string; tone?: string }[] {
  return arr(p.banners as unknown[]).map((b) => (typeof b === "string" ? { template: b } : (b as Json)));
}

// ------------------------------------------------------------------ citations
/** [cite:key] and [cite:key|p. 42] in an article. */
export const CITE_RE = /\[cite:([^\]|\n]+?)(?:\|([^\]\n]*))?\]/g;

export function citesIn(body: string): { key: string; detail: string; index: number }[] {
  return [...body.matchAll(CITE_RE)].map((m) => ({ key: m[1]!.trim(), detail: (m[2] ?? "").trim(), index: m.index ?? 0 }));
}

/** Resolve a citation (or a fact's `source`) against the bundle's sources: by key, id or title. */
export function sourceResolver(sources: BundleSource[]): (ref: string) => BundleSource | undefined {
  const by = new Map<string, BundleSource>();
  const norm = (s: string) => s.toLowerCase().replace(/\s+/g, " ").trim();
  for (const s of sources) {
    for (const k of [s.key, s.id, s.title]) if (k) by.set(norm(String(k)), s);
  }
  return (ref: string) => by.get(norm(ref));
}

/** Words of prose, without citations, markup and links. */
export function wordCount(body: string): number {
  const text = body
    .replace(CITE_RE, " ")
    .replace(/\{\{[^}]*\}\}/g, " ")
    .replace(/\[\[([^\]|]+)\|([^\]]+)\]\]/g, "$2")
    .replace(/\[\[([^\]]+)\]\]/g, "$1")
    .replace(/!\[[^\]]*\]\([^)]*\)/g, " ")
    .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/<[^>]+>/g, " ")
    .replace(/[#>*_`|~-]+/g, " ");
  return text.split(/\s+/).filter((w) => /[\p{L}\p{N}]/u.test(w)).length;
}

export function hostOf(url: unknown): string | null {
  const m = /^https?:\/\/([^/?#]+)/i.exec(String(url ?? ""));
  return m ? m[1]!.toLowerCase().replace(/^www\./, "").replace(/:\d+$/, "") : null;
}

// ------------------------------------------------------------------ stats
export interface BundleStats {
  pages: number;
  sources: number;
  /** Independent web domains among the sources' URLs. */
  domains: number;
  words: number;
  cites: number;
  unresolved: number;
}

export function bundleStats(b: Bundle): BundleStats {
  const sources = arr(b.sources);
  const resolve = sourceResolver(sources);
  let words = 0;
  let cites = 0;
  let unresolved = 0;
  for (const p of arr(b.pages)) {
    const body = articleOf(p).body;
    words += wordCount(body);
    for (const c of citesIn(body)) {
      cites++;
      if (!resolve(c.key)) unresolved++;
    }
  }
  const domains = new Set(sources.map((s) => hostOf(s.url)).filter(Boolean));
  return { pages: arr(b.pages).length, sources: sources.length, domains: domains.size, words, cites, unresolved };
}

// ------------------------------------------------------------------ combining bundles
/**
 * Several bundles as one import file, the way Decaynet combines several files
 * on its import page (src/lib/bundle.ts mergeBundles): pages listed together;
 * the same source in two files (by title) becomes one; two different sources
 * that share a key are told apart, and the citations and facts that use them
 * are rewritten to match.
 */
export function mergeBundles(inputs: unknown[], meta: { site?: string; exported?: string } = {}): { bundle: Bundle; notes: string[] } {
  const pages: BundlePage[] = [];
  const sources: BundleSource[] = [];
  const notes: string[] = [];
  const keys = new Set<string>();
  const byTitle = new Map<string, string>();
  const normTitle = (t: string) => t.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
  const rewrite = (v: unknown, rename: Map<string, string>): unknown => {
    if (typeof v === "string") return v.replace(CITE_RE, (m, k: string, d?: string) => (rename.has(k.trim()) ? `[cite:${rename.get(k.trim())}${d !== undefined ? `|${d}` : ""}]` : m));
    if (Array.isArray(v)) return v.map((x) => rewrite(x, rename));
    if (!v || typeof v !== "object") return v;
    const o: Json = {};
    for (const [k, x] of Object.entries(v as Json)) o[k] = k === "source" && typeof x === "string" && rename.has(x) ? rename.get(x) : rewrite(x, rename);
    return o;
  };
  inputs.forEach((input, i) => {
    const b = asBundle(input);
    const rename = new Map<string, string>();
    for (const s0 of arr(b.sources)) {
      const s: BundleSource = typeof s0 === "string" ? { title: s0 } : { ...s0 };
      const title = str(s.title);
      const key = str(s.key) ?? str(s.id) ?? title;
      if (!key) {
        sources.push(s);
        continue;
      }
      const same = title ? byTitle.get(normTitle(title)) : undefined;
      if (same) {
        if (same !== key) rename.set(key, same);
        continue;
      }
      let k = key;
      if (keys.has(k)) {
        let n = 2;
        while (keys.has(`${key}-${n}`)) n++;
        k = `${key}-${n}`;
        rename.set(key, k);
        notes.push(`Bundle ${i + 1}: its source "${key}" (${title ?? "untitled"}) is a different one from an earlier bundle's "${key}", so it is "${k}" here.`);
      }
      keys.add(k);
      if (title) byTitle.set(normTitle(title), k);
      sources.push({ ...s, key: k });
    }
    pages.push(...(rename.size ? (b.pages.map((p) => rewrite(p, rename)) as BundlePage[]) : b.pages));
  });
  return {
    bundle: { decaynet_bundle: BUNDLE_VERSION, exported: meta.exported ?? new Date().toISOString(), ...(meta.site ? { site: meta.site } : {}), sources, pages },
    notes,
  };
}

/** A starter bundle for a new article (one page per subject), from what's known about each. */
export function starterBundle(subjects: { name: string; kind?: string; summary?: string; address?: string }[]): Bundle {
  return {
    decaynet_bundle: BUNDLE_VERSION,
    sources: [],
    pages: subjects.map((s) => ({
      name: s.name,
      ...(s.kind ? { kind: s.kind } : {}),
      ...(s.summary ? { summary: s.summary } : {}),
      ...(s.address ? { addresses: [s.address] } : {}),
      article: { body: "", status: "draft" },
      banners: ["researched-by-agent"],
    })),
  };
}

// ------------------------------------------------------------------ what changed
const SECTIONS = ["names", "conditions", "facts", "addresses", "links", "shapes", "tags", "banners"] as const;

function sectionItems(p: BundlePage, s: (typeof SECTIONS)[number]): string[] {
  const one = (x: unknown) => JSON.stringify(x);
  switch (s) {
    case "names":
      return namesOf(p).map(one);
    case "conditions":
      return conditionsOf(p).map(one);
    case "facts":
      return factsOf(p).map(one);
    case "addresses":
      return addressesOf(p).map(one);
    case "links":
      return linksOf(p).map(one);
    case "shapes":
      return shapesOf(p).map(one);
    case "tags":
      return tagsOf(p);
    case "banners":
      return bannersOf(p).map(one);
  }
}

/** A short markdown list of what changed from one revision of a bundle to the next. */
export function bundleDelta(prev: Bundle | null, cur: Bundle | null): string {
  if (!cur) return "The bundle can't be read.";
  if (!prev) return "First revision.";
  const lines: string[] = [];
  const ps = arr(prev.sources);
  const cs = arr(cur.sources);
  const titles = (xs: BundleSource[]) => new Set(xs.map((s) => str(s.title) ?? sourceKey(s)));
  const pt = titles(ps);
  const ct = titles(cs);
  const added = [...ct].filter((t) => !pt.has(t));
  const removed = [...pt].filter((t) => !ct.has(t));
  if (added.length) lines.push(`Sources added (${added.length}): ${added.slice(0, 8).map((t) => `"${t}"`).join(", ")}${added.length > 8 ? ", …" : ""}`);
  if (removed.length) lines.push(`Sources removed (${removed.length}): ${removed.slice(0, 8).map((t) => `"${t}"`).join(", ")}${removed.length > 8 ? ", …" : ""}`);
  const key = (p: BundlePage) => str(p.id) ?? str(p.slug) ?? pageName(p).toLowerCase();
  const before = new Map(arr(prev.pages).map((p) => [key(p), p]));
  for (const p of arr(cur.pages)) {
    const old = before.get(key(p));
    before.delete(key(p));
    if (!old) {
      lines.push(`New page **${pageName(p)}** (${p.kind ?? "no kind"}).`);
      continue;
    }
    const bits: string[] = [];
    for (const f of ["name", "kind", "summary", "from", "until", "event_type"] as const) {
      if (JSON.stringify(old[f] ?? null) !== JSON.stringify(p[f] ?? null)) bits.push(`${f}: ${JSON.stringify(old[f] ?? null)} → ${JSON.stringify(p[f] ?? null)}`);
    }
    const wa = wordCount(articleOf(old).body);
    const wb = wordCount(articleOf(p).body);
    if (articleOf(old).body !== articleOf(p).body) bits.push(`article ${wa} → ${wb} words`);
    if (articleOf(old).status !== articleOf(p).status) bits.push(`article status ${articleOf(old).status ?? "none"} → ${articleOf(p).status ?? "none"}`);
    for (const s of SECTIONS) {
      const a = sectionItems(old, s);
      const b = sectionItems(p, s);
      const plus = b.filter((x) => !a.includes(x)).length;
      const minus = a.filter((x) => !b.includes(x)).length;
      if (plus || minus) bits.push(`${s} +${plus} −${minus}`);
    }
    if (bits.length) lines.push(`**${pageName(p)}**: ${bits.join("; ")}`);
  }
  for (const p of before.values()) lines.push(`Page **${pageName(p)}** removed.`);
  return lines.length ? lines.map((x) => `- ${x}`).join("\n") : "No changes.";
}
