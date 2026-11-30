/**
 * Checks a bundle against what Decaynet's importer reads and the site's
 * vocabulary, plus research rules a pipeline can turn on (word count, source
 * mix, a preserved footprint...). Each problem is a finding with a severity;
 * the `check` stage fails when any finding reaches its `fail_on` severity.
 *
 * Browser-safe: the web UI runs the same checks on any bundle it shows.
 */
import {
  type Bundle,
  type BundlePage,
  type BundleSource,
  addressesOf,
  articleOf,
  asBundle,
  bannersOf,
  bundleStats,
  citesIn,
  conditionsOf,
  factsOf,
  hostOf,
  linksOf,
  namesOf,
  pageName,
  parseBundleText,
  shapesOf,
  sourceKey,
  sourceResolver,
  tagsOf,
  wordCount,
  type BundleStats,
} from "./bundle";
import { type FuzzyDate, parseFuzzyDate } from "./fuzzydate";
import { parseImageDoc } from "./imagedoc";
import type { Finding } from "./types";
import { PLACE_KINDS, type Vocabulary, lookup } from "./vocabulary";

export const SEVERITIES = ["blocker", "major", "minor", "nit"] as const;
export type Severity = (typeof SEVERITIES)[number];

export const PRESERVABLE = ["id", "slug", "name", "kind", "shapes", "links", "addresses"] as const;

/** What a check stage asks for. Every field is optional; these are the defaults. */
export interface CheckRules {
  /** Words of prose the subject's article needs (0: an article isn't required). */
  min_words: number;
  min_sources: number;
  /** Independent web domains among the sources' URLs. */
  min_domains: number;
  /** Source kinds a place page must cite, e.g. [map, directory, public_record]. */
  require_source_kinds: string[];
  /** Page kinds require_source_kinds applies to (default: places). */
  source_kinds_for: string[];
  require_summary: boolean;
  /** The subject's `from` (when it was built, founded, born...). */
  require_lifespan: boolean;
  require_names: boolean;
  /** A place page needs a condition timeline. */
  require_conditions: boolean;
  /** A banner the subject page must carry (null: none). */
  banner: string | null;
  /** Article statuses a machine-written article may have. */
  article_statuses: string[];
  /** Labels instead of ids are a minor finding (otherwise a nit). */
  ids_only: boolean;
  /** What must stay as the seed bundle had it. */
  preserve: (typeof PRESERVABLE)[number][];
  /** The images file: off (not checked), optional, required (at least one image). */
  images: "off" | "optional" | "required";
  placeholders: boolean;
  /** The bundle's `site` must be this. */
  site: string | null;
  /** Findings at or above this severity fail the check. */
  fail_on: Severity;
}

export const DEFAULT_RULES: CheckRules = {
  min_words: 250,
  min_sources: 2,
  min_domains: 2,
  require_source_kinds: [],
  source_kinds_for: PLACE_KINDS,
  require_summary: true,
  require_lifespan: true,
  require_names: false,
  require_conditions: true,
  banner: "researched-by-agent",
  article_statuses: ["draft", "needs_review"],
  ids_only: false,
  preserve: [],
  images: "optional",
  placeholders: true,
  site: null,
  fail_on: "major",
};

export type CheckFinding = Finding & { rule: string; path?: string };

export interface CheckReport {
  ok: boolean;
  findings: CheckFinding[];
  counts: Record<Severity, number>;
  stats: BundleStats & { images: number };
  rules: CheckRules;
  /** The bundle as read (null when it isn't JSON). */
  bundle: Bundle | null;
}

export interface CheckInput {
  /** bundle.json as text (or an already-parsed bundle). */
  bundle: string | unknown;
  /** images.md, when there is one. */
  images?: string | null;
  /** The bundle the run started from, for `preserve`. */
  seed?: unknown;
  vocabulary: Vocabulary;
  rules?: Partial<CheckRules>;
  /** For the "looks like a mapping date" check. */
  now?: Date;
  /**
   * The pages the article is about (names, slugs or ids). Research rules
   * (word count, summary, lifespan…) apply to each of them; other pages are
   * supporting pages. Default: the first page.
   */
  subjects?: string[];
  /** Link targets looked up on the Decaynet site (see siteLinkTargets). */
  siteLinks?: Record<string, SiteLink>;
}

/** What the site has for a link target. */
export interface SiteLink {
  found: boolean;
  slug?: string;
  kind?: string;
  candidates: { name: string; slug: string; kind: string }[];
}

/** The links (and [[slug]] article links) that point outside the bundle: what to look up on the site. */
export function siteLinkTargets(input: unknown): string[] {
  const b = asBundle(input);
  const inBundle = new Set<string>();
  for (const p of b.pages) {
    if (p.slug) inBundle.add(String(p.slug).toLowerCase());
    inBundle.add(normName(pageName(p)));
  }
  const out = new Set<string>();
  for (const p of b.pages) {
    for (const l of linksOf(p)) if (l.target && !inBundle.has(String(l.target).toLowerCase()) && !inBundle.has(normName(l.target))) out.add(l.target);
    for (const m of articleOf(p).body.matchAll(/\[\[([^\]|]+)(?:\|[^\]]*)?\]\]/g)) {
      const slug = m[1]!.trim();
      if (!inBundle.has(slug.toLowerCase())) out.add(`[[${slug}]]`);
    }
  }
  return [...out];
}

const normName = (s: string) => s.toLowerCase().replace(/&/g, " and ").replace(/[.,'’"()]/g, "").replace(/^the /, "").replace(/\s+/g, " ").trim();

const rank = (s: Severity) => SEVERITIES.indexOf(s);
const arr = <T>(v: T | T[] | null | undefined): T[] => (v == null ? [] : Array.isArray(v) ? v : [v]);
const isNum = (v: unknown) => (typeof v === "number" && Number.isFinite(v)) || (typeof v === "string" && /^-?\d+(\.\d+)?$/.test(v.trim()));
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const PLACEHOLDER = /\b(TODO|TBD|FIXME|lorem ipsum|placeholder|XXX)\b|\[citation needed\]|\[cite:\s*\]/i;

export function checkBundle(input: CheckInput): CheckReport {
  const rules: CheckRules = { ...DEFAULT_RULES, ...stripUndefined(input.rules ?? {}) };
  const v = input.vocabulary;
  const findings: CheckFinding[] = [];
  const add = (severity: Severity, rule: string, issue: string, extra: { path?: string; suggestion?: string } = {}) =>
    findings.push({ severity, rule, issue, file: rule === "images" ? "images.md" : "bundle.json", ...extra });
  const labelSeverity: Severity = rules.ids_only ? "minor" : "nit";

  let bundle: Bundle | null;
  if (typeof input.bundle === "string") {
    const r = parseBundleText(input.bundle);
    bundle = r.bundle;
    if (!bundle) add("blocker", "json", `bundle.json ${r.error}`, { suggestion: "Write valid JSON: { \"sources\": [...], \"pages\": [...] }." });
  } else bundle = asBundle(input.bundle);

  const empty = { pages: 0, sources: 0, domains: 0, words: 0, cites: 0, unresolved: 0, images: 0 };
  if (!bundle) return finish(findings, rules, empty, null);
  const pages = arr(bundle.pages);
  const sources = arr(bundle.sources) as BundleSource[];
  if (!pages.length) add("blocker", "json", "The bundle has no pages.", { suggestion: 'Put the article under "pages": [ { "name": ..., "kind": ..., ... } ].' });
  if (rules.site && bundle.site !== rules.site) add("minor", "site", `\`site\` is ${JSON.stringify(bundle.site ?? null)}, expected "${rules.site}".`, { path: "site" });

  // ---- sources
  const resolve = sourceResolver(sources);
  const keyCount = new Map<string, number>();
  sources.forEach((s0, i) => {
    const path = `sources[${i}]`;
    if (typeof s0 !== "object" || !s0) return add("major", "sources", "A source is not an object.", { path });
    const s = s0 as BundleSource;
    if (!String(s.title ?? "").trim() && !s.id) add("major", "sources", "A source has no title.", { path, suggestion: "Every source needs a title (what a reader would cite)." });
    const k = sourceKey(s);
    if (k) keyCount.set(k, (keyCount.get(k) ?? 0) + 1);
    if (!s.kind) add("minor", "sources", `Source "${s.title ?? k}" has no kind.`, { path, suggestion: `One of ${v.source_kinds.join(", ")}.` });
    else if (!v.source_kinds.includes(String(s.kind).toLowerCase())) add("major", "vocabulary", `Source "${s.title ?? k}" has kind "${s.kind}", which isn't a source kind.`, { path, suggestion: `Use one of ${v.source_kinds.join(", ")}.` });
    if (s.url && !/^https?:\/\//i.test(String(s.url))) add("minor", "sources", `Source "${s.title ?? k}" has a url that isn't http(s): ${s.url}`, { path });
    if (s.published !== undefined && s.published !== null && s.published !== "") checkDate(s.published, `${path}.published`, add);
  });
  for (const [k, n] of keyCount) if (n > 1) add("major", "sources", `${n} sources share the key "${k}"; citations to it are ambiguous.`, { suggestion: "Give each source its own key." });

  // ---- pages
  const used = new Set<BundleSource>();
  const useRef = (ref: unknown, path: string) => {
    if (ref == null || ref === "") return;
    const s = resolve(String(ref));
    if (s) used.add(s);
    else add("major", "citations", `\`source\` "${ref}" isn't one of the bundle's sources.`, { path, suggestion: "Cite a source by its key (or title) and list it under `sources`." });
  };
  const year = (input.now ?? new Date()).getFullYear();

  pages.forEach((p0, i) => {
    const at = `pages[${i}]`;
    if (!p0 || typeof p0 !== "object") return add("major", "page", "A page is not an object.", { path: at });
    const p = p0 as BundlePage;
    const name = pageName(p);
    const where = `"${name}"`;
    const subject = isSubject(p, i);
    if (!p.name && !p.id && !p.slug) add("major", "page", `Page ${i + 1} has no name.`, { path: at });

    // kind
    const kindRaw = p.kind ?? (p as Record<string, unknown>).type;
    const kind = kindRaw ? lookup(v.kinds, kindRaw) : null;
    if (!kindRaw) add(p.id || p.slug ? "minor" : "major", "vocabulary", `${where} has no kind (a new page needs one).`, { path: `${at}.kind`, suggestion: `One of ${v.kinds.map((x) => x.id).join(", ")}.` });
    else if (!kind) add("major", "vocabulary", `${where} has kind "${kindRaw}", which isn't a page kind.`, { path: `${at}.kind`, suggestion: `One of ${v.kinds.map((x) => x.id).join(", ")}.` });
    else if (!kind.exact) add(labelSeverity, "vocabulary", `${where} kind "${kindRaw}" is a label; the id is \`${kind.entry.id}\`.`, { path: `${at}.kind` });
    const kid = kind?.entry.id;
    const isPlace = !!kid && PLACE_KINDS.includes(kid);

    // event / district types
    if (kid === "event") {
      if (!p.event_type) add("major", "vocabulary", `${where} is an event without an \`event_type\`.`, { path: `${at}.event_type`, suggestion: `One of ${v.event_types.map((x) => x.id).join(", ")}.` });
      else vocab(v.event_types, p.event_type, "event type", `${at}.event_type`);
    } else if (p.event_type) add("minor", "vocabulary", `${where} has an \`event_type\` but isn't an event.`, { path: `${at}.event_type` });
    // What each kind needs to be findable on the map and in the timeline.
    if (subject && kid) {
      const preds = new Set(linksOf(p).map((l) => (l.predicate ? lookup(v.link_types, l.predicate)?.entry.id : undefined)));
      if (kid === "event" && !preds.has("occurred_at") && !addressesOf(p).length)
        add("minor", "links", `${where} doesn't say where it happened.`, { path: `${at}.links`, suggestion: 'Add { "predicate": "occurred_at", "target": "<the place>" } (and "affected" for what it changed).' });
      if (kid === "media" && !preds.has("depicts") && !preds.has("mentions"))
        add("minor", "links", `${where} doesn't say what it shows.`, { path: `${at}.links`, suggestion: 'Add { "predicate": "depicts", "target": "<the subject>", "from": "<the period shown>" }.' });
    }
    if (p.district_type) vocab(v.district_types, p.district_type, "district type", `${at}.district_type`);

    // identity
    if (subject && rules.require_summary && !String(p.summary ?? "").trim()) add("minor", "page", `${where} has no summary.`, { path: `${at}.summary`, suggestion: "One line: what it is, where, and the one thing that makes it notable." });
    const from = checkDate(p.from ?? (p as Record<string, unknown>).built ?? (p as Record<string, unknown>).founded ?? (p as Record<string, unknown>).born, `${at}.from`, add);
    const until = checkDate(p.until ?? (p as Record<string, unknown>).demolished ?? (p as Record<string, unknown>).dissolved ?? (p as Record<string, unknown>).died, `${at}.until`, add);
    if (subject && rules.require_lifespan && !from && kid !== "media")
      add("minor", "lifespan", `${where} has no \`from\` (${kindVerb(v, kid, 0).toLowerCase()} when?).`, { path: `${at}.from`, suggestion: "Give the documented date, or a bound like 1920s with confidence approximate." });
    if (from && until && until.date < from.date) add("major", "lifespan", `${where} ends (${p.until}) before it starts (${p.from}).`, { path: `${at}.until` });
    if (from && isPlace && kid !== "district" && Number(from.date.slice(0, 4)) >= year - 1)
      add("minor", "lifespan", `${where}: \`from\` is ${p.from}. Is that a mapping date? For a ${kid} it reads "${kindVerb(v, kid, 0)} ${p.from}".`, {
        path: `${at}.from`,
        suggestion: "Use the historical date it came into being, not when the shape was traced.",
      });
    if (p.confidence) conf(p.confidence, `${at}.confidence`);

    // article
    const art = articleOf(p);
    const body = art.body;
    const words = wordCount(body);
    if (subject && rules.min_words > 0) {
      if (!body.trim()) add("major", "article", `${where} has no article.`, { path: `${at}.article`, suggestion: `Write at least ${rules.min_words} words of cited prose in article.body (markdown).` });
      else if (words < rules.min_words) add("major", "article", `${where}'s article has ${words} words; it needs ${rules.min_words}.`, { path: `${at}.article.body`, suggestion: "Add sourced prose, not filler." });
    }
    if (art.status) {
      const st = vocab(v.article_statuses, art.status, "article status", `${at}.article.status`);
      if (st && rules.article_statuses.length && !rules.article_statuses.includes(st)) add("minor", "article", `${where}'s article status is "${st}"; machine-written articles are ${rules.article_statuses.join(" or ")}.`, { path: `${at}.article.status` });
    }
    const cites = citesIn(body);
    for (const c of cites) {
      const s = resolve(c.key);
      if (s) used.add(s);
      else if (UUID.test(c.key))
        add("minor", "citations", `${where}: [cite:${c.key}] is a site library source that isn't in this bundle; it only resolves on the site it came from.`, {
          path: `${at}.article.body`,
          suggestion: "Include the source in `sources` (with that id) so the bundle stands on its own.",
        });
      else add("major", "citations", `${where}: [cite:${c.key}] doesn't match any source's key, id or title.`, { path: `${at}.article.body`, suggestion: "Add the source to `sources` with that key, or fix the key." });
    }
    if (body.trim() && words >= 60 && !cites.length) add("major", "citations", `${where}'s article cites nothing.`, { path: `${at}.article.body`, suggestion: "Put [cite:key] after every factual sentence." });
    if (rules.placeholders) {
      for (const [text, path] of [
        [body, `${at}.article.body`],
        [String(p.summary ?? ""), `${at}.summary`],
      ] as const) {
        const m = PLACEHOLDER.exec(text);
        if (m) add("major", "placeholders", `${where} has placeholder text ("${m[0]}").`, { path });
      }
    }

    // names
    const names = namesOf(p);
    names.forEach((n, j) => {
      const path = `${at}.names[${j}]`;
      if (!String(n.name ?? "").trim()) add("major", "names", `${where} has a name entry without a name.`, { path });
      if (n.type && !v.name_types.includes(String(n.type).toLowerCase())) add("major", "vocabulary", `${where}: name type "${n.type}" isn't one of ${v.name_types.join(", ")}.`, { path: `${path}.type` });
      when(n, path);
    });
    if (subject && rules.require_names && !names.length && !arr(p.aka).length) add("minor", "names", `${where} has no name timeline.`, { path: `${at}.names`, suggestion: "Record the official name and any former, common or variant names, with dates." });

    // conditions
    const conds = conditionsOf(p);
    const timeline: { status: string; extant: boolean; from: FuzzyDate | null; until: FuzzyDate | null; j: number }[] = [];
    conds.forEach((c, j) => {
      const path = `${at}.conditions[${j}]`;
      const hit = c.status ? lookup(v.conditions, c.status) : null;
      if (!c.status) add("major", "conditions", `${where} has a condition without a status.`, { path });
      else if (!hit) add("major", "vocabulary", `${where}: condition "${c.status}" isn't a condition.`, { path: `${path}.status`, suggestion: `One of ${v.conditions.map((x) => x.id).join(", ")}.` });
      else if (!hit.exact) add(labelSeverity, "vocabulary", `${where}: condition "${c.status}" is a label; the id is \`${hit.entry.id}\`.`, { path: `${path}.status` });
      const w = when(c, path);
      if (!c.from && !c.in) add("minor", "conditions", `${where}: condition "${c.status}" has no \`from\`.`, { path, suggestion: "Every period needs a start; use a documented bound if the exact year is unknown." });
      if (hit) timeline.push({ status: hit.entry.id, extant: hit.entry.extant, from: w.from, until: w.until, j });
    });
    if (subject && isPlace && rules.require_conditions && !conds.length) add("minor", "conditions", `${where} has no condition timeline.`, { path: `${at}.conditions`, suggestion: "Record what it was doing over time: active, vacant, abandoned, demolished..." });
    const dated = timeline.filter((t) => t.from);
    for (let j = 1; j < dated.length; j++) {
      const a = dated[j - 1]!;
      const b = dated[j]!;
      if (b.from!.date < a.from!.date) add("minor", "conditions", `${where}: conditions are out of order ("${b.status}" from ${conds[b.j]!.from} comes after "${a.status}" from ${conds[a.j]!.from}).`, { path: `${at}.conditions` });
      else if (a.until && b.from!.date < a.until.date) add("minor", "conditions", `${where}: "${a.status}" (until ${conds[a.j]!.until}) overlaps "${b.status}" (from ${conds[b.j]!.from}).`, { path: `${at}.conditions[${b.j}]` });
    }
    const gone = timeline.findIndex((t) => !t.extant && t.status !== "proposed");
    if (gone >= 0) {
      const later = timeline.slice(gone + 1).find((t) => t.extant && t.from && timeline[gone]!.from && t.from.date > timeline[gone]!.from!.date);
      if (later) add("major", "conditions", `${where} is "${timeline[gone]!.status}" and then "${later.status}" again.`, { path: `${at}.conditions[${later.j}]`, suggestion: "Something demolished can't be active later; check the dates or the subject." });
      if (!until && kid && ["building", "infrastructure", "site", "street", "space"].includes(kid))
        add("minor", "lifespan", `${where} is "${timeline[gone]!.status}" but its lifespan has no \`until\`.`, { path: `${at}.until`, suggestion: `Set until to the ${timeline[gone]!.status} date (it reads "${kindVerb(v, kid, 1)} ...").` });
    }
    if (until && timeline.length) {
      const last = timeline[timeline.length - 1]!;
      if (last.extant && !last.until && kid !== "organization" && kid !== "person" && kid !== "event")
        add("minor", "conditions", `${where}'s lifespan ends (${p.until}) but its last condition, "${last.status}", never does.`, { path: `${at}.conditions[${last.j}]`, suggestion: "End it, and close the timeline with demolished / empty_lot where documented." });
    }

    // facts
    factsOf(p).forEach((ft, j) => {
      const path = `${at}.facts[${j}]`;
      const hit = ft.key ? lookup(v.facts, ft.key) : null;
      if (!ft.key) return add("major", "facts", `${where} has a fact without a key.`, { path });
      if (!hit)
        return add("major", "vocabulary", `${where}: "${ft.key}" isn't a fact key.`, {
          path: `${path}.key`,
          suggestion: `Only ${v.facts.map((x) => x.id).join(", ")}. Anything else belongs in the prose, names, conditions or links.`,
        });
      if (!hit.exact) add(labelSeverity, "vocabulary", `${where}: fact "${ft.key}" is a label; the id is \`${hit.entry.id}\`.`, { path: `${path}.key` });
      const f = hit.entry;
      if (kid && f.applies_to?.length && !f.applies_to.includes(kid)) add("minor", "facts", `${where}: \`${f.id}\` is for ${f.applies_to.join(", ")}, not ${kid}.`, { path: `${path}.key` });
      if (ft.value === undefined || ft.value === null || ft.value === "") add("major", "facts", `${where}: \`${f.id}\` has no value.`, { path });
      else if (f.value_type === "number" && !isNum(ft.value))
        add("minor", "facts", `${where}: \`${f.id}\` should be a number, not ${JSON.stringify(ft.value)}.`, { path: `${path}.value`, suggestion: f.unit ? `Just the number; the unit (${f.unit}) is implied.` : "Just the number." });
      else if (f.value_type === "url" && !/^https?:\/\//i.test(String(ft.value))) add("minor", "facts", `${where}: \`${f.id}\` should be an http(s) URL.`, { path: `${path}.value` });
      when(ft, path);
    });

    // addresses
    addressesOf(p).forEach((a, j) => {
      const path = `${at}.addresses[${j}]`;
      if (!String(a.raw ?? (a as Record<string, unknown>).street ?? "").trim()) add("minor", "addresses", `${where} has an empty address.`, { path });
      when(a, path);
    });

    // links
    linksOf(p).forEach((ln, j) => {
      const path = `${at}.links[${j}]`;
      const hit = ln.predicate ? lookup(v.link_types, ln.predicate) : null;
      if (!ln.predicate) add("major", "links", `${where} has a link without a predicate.`, { path });
      else if (!hit) add("major", "vocabulary", `${where}: link type "${ln.predicate}" isn't one of the site's.`, { path: `${path}.predicate`, suggestion: `One of ${v.link_types.map((x) => x.id).join(", ")}.` });
      else if (!hit.exact) add(labelSeverity, "vocabulary", `${where}: link type "${ln.predicate}" is a label; the id is \`${hit.entry.id}\`.`, { path: `${path}.predicate` });
      if (!ln.target) add("major", "links", `${where} has a link without a target (the page at the other end).`, { path });
      if (ln.direction && !["in", "out"].includes(ln.direction)) add("minor", "links", `${where}: link direction "${ln.direction}" is neither in nor out.`, { path: `${path}.direction` });
      if (hit && kid) {
        const t = hit.entry;
        const incoming = ln.direction === "in";
        const mine = incoming ? t.object_kinds : t.subject_kinds;
        const theirs = incoming ? t.subject_kinds : t.object_kinds;
        if (mine?.length && !mine.includes(kid))
          add("minor", "links", `${where}: a ${kid} can't be the ${incoming ? "object" : "subject"} of "${t.label}" (${t.subject_kinds?.join("/") ?? "any"} → ${t.object_kinds?.join("/") ?? "any"}).`, {
            path,
            suggestion: incoming ? 'Drop "direction": "in", or use another link type.' : 'Use "direction": "in" if the other page is the subject.',
          });
        const tk = ln.target_kind ? lookup(v.kinds, ln.target_kind)?.entry.id : undefined;
        if (ln.target_kind && !tk) add("major", "vocabulary", `${where}: target_kind "${ln.target_kind}" isn't a page kind.`, { path: `${path}.target_kind` });
        if (tk && theirs?.length && !theirs.includes(tk)) add("minor", "links", `${where}: "${t.label}" doesn't join to a ${tk} (${theirs.join("/")}).`, { path });
      }
      if (ln.target && input.siteLinks?.[ln.target]?.found === false) {
        const sl = input.siteLinks[ln.target]!;
        add("minor", "links", `${where}: there's no page "${ln.target}" on the site; the import will make a new ${ln.target_kind ?? "page"} for it.`, {
          path: `${path}.target`,
          suggestion: sl.candidates.length
            ? `If it's one of these, use its slug: ${sl.candidates.slice(0, 4).map((c) => `${c.name} (\`${c.slug}\`, ${c.kind})`).join("; ")}.`
            : "Check the name a reader would use; give target_kind if it really is new.",
        });
      }
      when(ln, path);
    });
    for (const m of body.matchAll(/\[\[([^\]|]+)(?:\|[^\]]*)?\]\]/g)) {
      const sl = input.siteLinks?.[`[[${m[1]!.trim()}]]`];
      if (sl && !sl.found)
        add("minor", "links", `${where}: the article links [[${m[1]!.trim()}]], but the site has no page with that slug.`, {
          path: `${at}.article.body`,
          suggestion: sl.candidates.length ? `Did you mean ${sl.candidates.slice(0, 3).map((c) => `[[${c.slug}]] (${c.name})`).join(", ")}?` : "Link by an existing page's slug.",
        });
    }

    // shapes
    shapesOf(p).forEach((sh, j) => {
      const path = `${at}.shapes[${j}]`;
      if (sh.role && !v.shape_roles.includes(String(sh.role).toLowerCase())) add("minor", "shapes", `${where}: shape role "${sh.role}" isn't one of ${v.shape_roles.join(", ")}.`, { path: `${path}.role` });
      const g = sh.geometry;
      if (typeof g === "string") {
        if (!/<(kml|placemark|point|polygon|linestring)\b/i.test(g)) add("major", "shapes", `${where}: shape ${j + 1} is text but not KML.`, { path });
      } else {
        const err = geometryProblem(g);
        if (err) add("major", "shapes", `${where}: shape ${j + 1} ${err}.`, { path: `${path}.geometry`, suggestion: "GeoJSON in longitude, latitude (WGS 84)." });
      }
      if (rules.placeholders && PLACEHOLDER.test(String(sh.note ?? ""))) add("minor", "placeholders", `${where}: shape ${j + 1} has a placeholder note.`, { path: `${path}.note` });
      when(sh, path);
    });

    // tags and banners
    const tags = tagsOf(p);
    if (v.tags.length)
      for (const t of tags) {
        const n = t.toLowerCase();
        if (!v.tags.some((x) => x.slug === n || x.label.toLowerCase() === n)) add("minor", "vocabulary", `${where}: no tag "${t}" on the site.`, { path: `${at}.tags` });
      }
    const banners = bannersOf(p);
    for (const b of banners) if (b.template && !lookup(v.banners, b.template)) add("minor", "vocabulary", `${where}: no banner template "${b.template}".`, { path: `${at}.banners` });
    if (subject && rules.banner && !banners.some((b) => b.template === rules.banner))
      add("minor", "page", `${where} doesn't carry the \`${rules.banner}\` banner.`, { path: `${at}.banners`, suggestion: `Add "banners": ["${rules.banner}"] so readers know to check it.` });
  });

  // ---- sources overall
  sources.forEach((s, i) => {
    if (typeof s === "object" && s && !used.has(s)) add("minor", "citations", `Source "${s.title ?? sourceKey(s)}" is listed but nothing cites it.`, { path: `sources[${i}]`, suggestion: "Cite it where it supports a sentence, or drop it." });
  });
  const stats = { ...bundleStats(bundle), images: 0 };
  const subjectPage = pages.find((p, i) => isSubject(p, i)) ?? pages[0];
  const subjectKind = subjectPage ? lookup(v.kinds, subjectPage.kind)?.entry.id : undefined;
  if (pages.length && rules.min_sources > 0 && sources.length < rules.min_sources)
    add("major", "sources", `The bundle has ${sources.length} source${sources.length === 1 ? "" : "s"}; it needs ${rules.min_sources}.`, { path: "sources" });
  if (pages.length && rules.min_domains > 0 && stats.domains < rules.min_domains)
    add("major", "sources", `The sources come from ${stats.domains} web domain${stats.domains === 1 ? "" : "s"}; it needs ${rules.min_domains} independent ones.`, {
      path: "sources",
      suggestion: "A second independent publisher (a newspaper, an archive, a nomination) for the key claims.",
    });
  if (subjectKind && rules.require_source_kinds.length && rules.source_kinds_for.includes(subjectKind)) {
    const have = new Set(sources.map((s) => String(s.kind ?? "").toLowerCase()));
    for (const need of rules.require_source_kinds)
      if (!have.has(need))
        add("major", "sources", `No \`${need}\` source: the ${need} research pass isn't recorded.`, {
          path: "sources",
          suggestion: `Record the ${need} you read (or the index or search that proves there's none) as a source with kind "${need}", and cite it.`,
        });
  }

  // ---- preserved from the seed
  if (rules.preserve.length && input.seed) {
    const seed = asBundle(input.seed);
    seed.pages.forEach((sp, i) => {
      const cur = pages.find((p) => (sp.id && p.id === sp.id) || (sp.slug && p.slug === sp.slug)) ?? pages[i];
      const where = `"${pageName(sp)}"`;
      if (!cur) return add("major", "preserve", `${where} from the starting bundle is gone.`, { path: `pages[${i}]` });
      for (const field of rules.preserve) {
        if (field === "shapes") {
          const geo = (p: BundlePage) => shapesOf(p).map((s) => JSON.stringify(s.geometry));
          const missing = geo(sp).filter((g) => !geo(cur).includes(g));
          if (missing.length) add("major", "preserve", `${where}: ${missing.length} of its shapes changed or were removed; keep the geometry as it was.`, { path: `pages[${i}].shapes`, suggestion: "You may correct a shape's from/until and drop placeholder notes, never its coordinates." });
        } else if (field === "links") {
          const key = (l: { predicate?: string; target?: string }) => `${l.predicate}→${String(l.target ?? "").toLowerCase()}`;
          const missing = linksOf(sp).filter((l) => !linksOf(cur).some((x) => key(x) === key(l)));
          if (missing.length) add("major", "preserve", `${where}: ${missing.length} of its links were removed (${missing.slice(0, 3).map((l) => `${l.predicate} ${l.target}`).join("; ")}).`, { path: `pages[${i}].links` });
        } else if (field === "addresses") {
          const raw = (p: BundlePage) => addressesOf(p).map((a) => String(a.raw ?? "").toLowerCase());
          const missing = raw(sp).filter((a) => a && !raw(cur).includes(a));
          if (missing.length) add("minor", "preserve", `${where}: ${missing.length} of its addresses were removed.`, { path: `pages[${i}].addresses` });
        } else if (JSON.stringify(sp[field] ?? null) !== JSON.stringify(cur[field] ?? null)) {
          add("major", "preserve", `${where}: \`${field}\` changed from ${JSON.stringify(sp[field] ?? null)} to ${JSON.stringify(cur[field] ?? null)}; keep it.`, { path: `pages[${i}].${field}` });
        }
      }
    });
  }

  // ---- images
  if (rules.images !== "off") {
    const doc = parseImageDoc(input.images ?? "");
    stats.images = doc.images.length;
    for (const pr of doc.problems) add("minor", "images", pr);
    for (const im of doc.images) for (const pr of im.problems) add(/not a remote/.test(pr) ? "major" : "minor", "images", `Image ${im.n}: ${pr}.`);
    if (rules.images === "required" && !doc.images.length) add("major", "images", "There are no images.", { suggestion: "Add at least one photograph of the subject to images.md (remote URL, source, date, description)." });
  }

  return finish(findings, rules, stats, bundle);

  // ---- helpers (closures over add / v)
  function isSubject(p: BundlePage, i: number): boolean {
    const subs = input.subjects?.filter(Boolean) ?? [];
    if (!subs.length) return i === 0;
    const n = normName(pageName(p));
    return subs.some((s) => s === p.id || s.toLowerCase() === String(p.slug ?? "").toLowerCase() || normName(s) === n);
  }
  function vocab(entries: { id: string; label: string }[], value: unknown, what: string, path: string): string | null {
    const hit = lookup(entries, value);
    if (!hit) {
      add("major", "vocabulary", `"${value}" isn't a ${what}.`, { path, suggestion: `One of ${entries.map((x) => x.id).join(", ")}.` });
      return null;
    }
    if (!hit.exact) add(labelSeverity, "vocabulary", `${what} "${value}" is a label; the id is \`${hit.entry.id}\`.`, { path });
    return hit.entry.id;
  }
  function conf(value: unknown, path: string) {
    if (!v.confidences.includes(String(value).toLowerCase())) add("minor", "dates", `confidence "${value}" isn't one of ${v.confidences.join(", ")}.`, { path });
  }
  function when(o: { from?: unknown; until?: unknown; in?: unknown; confidence?: string; source?: string }, path: string) {
    const one = checkDate(o.in, `${path}.in`, add);
    const from = one ?? checkDate(o.from, `${path}.from`, add);
    const until = one ?? checkDate(o.until, `${path}.until`, add);
    if (!one && from && until && until.date < from.date) add("major", "dates", `ends (${o.until}) before it starts (${o.from}).`, { path });
    if (o.confidence) conf(o.confidence, `${path}.confidence`);
    useRef(o.source, `${path}.source`);
    return { from, until };
  }
}

function checkDate(raw: unknown, path: string, add: (s: Severity, rule: string, issue: string, extra?: { path?: string; suggestion?: string }) => void): FuzzyDate | null {
  if (raw == null || raw === "") return null;
  try {
    return parseFuzzyDate(raw as string);
  } catch (err) {
    add("major", "dates", (err as Error).message.replace(/^can't/, "Can't"), { path });
    return null;
  }
}

function kindVerb(v: Vocabulary, kind: string | undefined, end: 0 | 1): string {
  const k = v.kinds.find((x) => x.id === kind);
  return (end ? k?.end : k?.start) ?? (end ? "Until" : "From");
}

/** What's wrong with a GeoJSON geometry, or null. */
export function geometryProblem(g: unknown): string | null {
  if (!g || typeof g !== "object") return "has no geometry";
  const o = g as { type?: string; coordinates?: unknown; geometries?: unknown; geometry?: unknown };
  if (o.type === "Feature") return geometryProblem(o.geometry);
  const pos = (p: unknown) => Array.isArray(p) && p.length >= 2 && p.every((x) => typeof x === "number" && Number.isFinite(x)) && Math.abs(p[0] as number) <= 180 && Math.abs(p[1] as number) <= 90;
  const ring = (r: unknown, min: number) => Array.isArray(r) && r.length >= min && r.every(pos);
  const closed = (r: unknown[]) => JSON.stringify(r[0]) === JSON.stringify(r[r.length - 1]);
  const c = o.coordinates as unknown[];
  switch (o.type) {
    case "Point":
      return pos(c) ? null : "has an invalid Point (needs [longitude, latitude])";
    case "MultiPoint":
      return Array.isArray(c) && c.every(pos) ? null : "has an invalid MultiPoint";
    case "LineString":
      return ring(c, 2) ? null : "has an invalid LineString (2+ [lon, lat] positions)";
    case "MultiLineString":
      return Array.isArray(c) && c.every((l) => ring(l, 2)) ? null : "has an invalid MultiLineString";
    case "Polygon":
      if (!Array.isArray(c) || !c.length || !c.every((r) => ring(r, 4))) return "has an invalid Polygon (rings of 4+ [lon, lat] positions)";
      return c.every((r) => closed(r as unknown[])) ? null : "has a Polygon ring that isn't closed (first and last positions must match)";
    case "MultiPolygon":
      return Array.isArray(c) && c.every((poly) => Array.isArray(poly) && poly.every((r) => ring(r, 4) && closed(r as unknown[]))) ? null : "has an invalid MultiPolygon";
    case "GeometryCollection":
      return Array.isArray(o.geometries) && (o.geometries as unknown[]).every((x) => !geometryProblem(x)) ? null : "has an invalid GeometryCollection";
    default:
      return `has geometry type "${o.type}", which isn't GeoJSON`;
  }
}

function finish(all: CheckFinding[], rules: CheckRules, stats: CheckReport["stats"], bundle: Bundle | null): CheckReport {
  // The same problem several times (one bad citation used five times) is one finding.
  const seen = new Map<string, { f: CheckFinding; n: number }>();
  for (const f of all) {
    const k = `${f.severity}|${f.issue}|${f.path ?? ""}`;
    const hit = seen.get(k);
    if (hit) hit.n++;
    else seen.set(k, { f, n: 1 });
  }
  const findings = [...seen.values()].map(({ f, n }) => (n > 1 ? { ...f, issue: `${f.issue} (×${n})` } : f));
  findings.sort((a, b) => rank(a.severity) - rank(b.severity));
  const counts = { blocker: 0, major: 0, minor: 0, nit: 0 } as Record<Severity, number>;
  for (const f of findings) counts[f.severity]++;
  const ok = !findings.some((f) => rank(f.severity) <= rank(rules.fail_on));
  return { ok, findings, counts, stats, rules, bundle };
}

function stripUndefined<T extends object>(o: T): Partial<T> {
  return Object.fromEntries(Object.entries(o).filter(([, x]) => x !== undefined)) as Partial<T>;
}

/** A report as markdown: for the conversation and for agents. */
export function formatReport(r: CheckReport, opts: { max?: number } = {}): string {
  const max = opts.max ?? 60;
  const s = r.stats;
  const head =
    `${r.ok ? "**Passes**" : "**Fails**"} (fails on ${r.rules.fail_on} and worse) · ` +
    `${s.pages} page${s.pages === 1 ? "" : "s"}, ${s.words} words, ${s.sources} sources from ${s.domains} domains, ${s.cites} citations${s.unresolved ? ` (${s.unresolved} unresolved)` : ""}` +
    `${r.rules.images !== "off" ? `, ${s.images} image${s.images === 1 ? "" : "s"}` : ""}`;
  const counts = SEVERITIES.filter((k) => r.counts[k]).map((k) => `${r.counts[k]} ${k}`).join(", ");
  if (!r.findings.length) return `${head}\n\nNo findings.`;
  if (max <= 0) return `${head}\n\n${counts}.`;
  const lines = r.findings.slice(0, max).map((f, i) => `${i + 1}. [${f.severity}] ${f.issue}${f.path ? ` _(${f.path})_` : ""}${f.suggestion ? `\n   ${f.suggestion}` : ""}`);
  return `${head}\n\n${counts}:\n\n${lines.join("\n")}${r.findings.length > max ? `\n\n… and ${r.findings.length - max} more.` : ""}`;
}
