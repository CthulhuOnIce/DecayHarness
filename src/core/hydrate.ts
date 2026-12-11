/**
 * Filling in an article without an agent: page fields, timeline rows and
 * sources from a template, a lookup's results or a command's output, merged
 * into a bundle page without repeating what it already has. Used by `fill`
 * stages, by lookup and command stages that `save`, and by `compose`.
 * Browser-safe.
 */
import { FILTERS, applyFilters } from "./names";
import { type Bundle, type BundlePage, type BundleSource, addressesOf, articleOf, asBundle, conditionsOf, factsOf, linksOf, namesOf, pageName, sourceKey, tagsOf } from "./bundle";

/** Page fields a fill can set. `status` is the article's status. */
export const FILL_FIELDS = ["name", "kind", "summary", "from", "until", "confidence", "status", "event_type", "district_type"] as const;
export type FillField = (typeof FILL_FIELDS)[number];
/** Timelines a fill can add rows to. */
export const FILL_SECTIONS = ["names", "conditions", "addresses", "facts", "links"] as const;
export type FillSection = (typeof FILL_SECTIONS)[number];

type Scalar = string | number | boolean;
type RowSpec = string | Record<string, Scalar>;

/** What a pipeline writes: fields, rows and tags, any value a template. */
export interface FillSpec {
  set?: Partial<Record<FillField, Scalar>>;
  names?: RowSpec[];
  conditions?: RowSpec[];
  addresses?: RowSpec[];
  /** `{ architect: "${data.architect}" }`, or rows `[{ key, value, from, source }]`. */
  facts?: Record<string, Scalar> | Record<string, Scalar>[];
  links?: Record<string, Scalar>[];
  tags?: string[];
}

export type Row = Record<string, string | number>;

/** Concrete values to merge into a page. */
export interface Hydration {
  set: Partial<Record<FillField, string>>;
  names: Row[];
  conditions: Row[];
  addresses: Row[];
  facts: Row[];
  links: Row[];
  tags: string[];
  /** The source the values come from: added to the bundle once, and cited by rows that name none. */
  source?: BundleSource;
  /** Where in the source (`p. 214`): the rows' source_detail. */
  sourceDetail?: string;
}

export const emptyHydration = (): Hydration => ({ set: {}, names: [], conditions: [], addresses: [], facts: [], links: [], tags: [] });

/** Each section's main field: a row without it is dropped. */
const MAIN: Record<FillSection, string[]> = { names: ["name"], conditions: ["status"], addresses: ["raw"], facts: ["key", "value"], links: ["predicate", "target"] };
/** What a bare string in a section means. */
const BARE: Record<FillSection, string> = { names: "name", conditions: "status", addresses: "raw", facts: "key", links: "target" };

/** A variable's value: a string, or a list (from a variable, a lookup's results or a filter). */
export type VarValue = string | string[] | undefined;
export type VarLookup = (name: string) => VarValue;

const asList = (v: VarValue): string[] => (v === undefined || v === null ? [] : Array.isArray(v) ? v.map(String) : [String(v)]).filter((x) => x.trim() !== "");

/**
 * One alternative of a placeholder: a "literal", or a name with filters
 * (`subject.name:last_first:quote`). Trailing `:word`s count as filters only
 * when every one is a known filter, so a name with a colon in it still works.
 */
function resolveAlt(alt: string, vars: VarLookup): string[] {
  const lit = /^"(.*)"$/.exec(alt);
  if (lit) return [lit[1]!];
  // A name that has a value as it is (`data.naip:year`) is a name, not a filter.
  const whole = asList(vars(alt));
  if (whole.length || !alt.includes(":")) return whole;
  const parts = alt.split(":");
  let name = alt;
  let chain: string[] = [];
  for (let i = 1; i < parts.length; i++) {
    const rest = parts.slice(i).map((x) => x.trim());
    if (rest.every((f) => f in FILTERS)) {
      name = parts.slice(0, i).join(":").trim();
      chain = rest;
      break;
    }
  }
  const vals = asList(vars(name));
  return vals.length && chain.length ? applyFilters(vals, chain) : vals;
}

/** A placeholder's values: the first alternative (`${a|b|"text"}`) that has any. */
function resolvePlaceholder(inner: string, vars: VarLookup): string[] {
  for (const alt of inner.split("|").map((x) => x.trim())) {
    const v = resolveAlt(alt, vars);
    if (v.length) return v;
  }
  return [];
}

/**
 * `${name}` placeholders: dotted names (`data.architect`, `subject.name`,
 * `wikidata.date`), `${a|b|"text"}` for the first that has a value, and
 * filters (`${subject.name:last_first}`, see names.ts). A list's values are
 * joined with "; ". Unknown or empty names become nothing.
 */
export function expandTemplate(t: string, vars: VarLookup): string {
  return t.replace(/\$\{([^}]+)\}/g, (_m, inner: string) => resolvePlaceholder(inner, vars).join("; "));
}

/**
 * A template as a list: a template that is one placeholder gives its values
 * (`${search_terms}` → every term, `${subject.name:variants}` → every form);
 * anything else gives one string.
 */
export function expandValues(t: string, vars: VarLookup): string[] {
  const one = /^\s*\$\{([^}]+)\}\s*$/.exec(t);
  if (one) return resolvePlaceholder(one[1]!, vars);
  const s = expandTemplate(t, vars).replace(/\s+/g, " ").trim();
  return s ? [s] : [];
}

/** Variables from nested values: `{ data: { architect: ["A"] } }` → `data.architect` = "A". Lists join with "; "; `x.0` is the first. */
export function flatVars(obj: Record<string, unknown>, prefix = "", out: Record<string, string> = {}): Record<string, string> {
  for (const [k, v] of Object.entries(obj)) {
    const name = prefix ? `${prefix}.${k}` : k;
    if (v === undefined || v === null) continue;
    if (Array.isArray(v)) {
      const scalars = v.filter((x) => x !== null && typeof x !== "object").map(String);
      if (scalars.length) out[name] = scalars.join("; ");
      v.forEach((x, i) => (x !== null && typeof x === "object" ? flatVars(x as Record<string, unknown>, `${name}.${i}`, out) : (out[`${name}.${i}`] = String(x))));
    } else if (typeof v === "object") flatVars(v as Record<string, unknown>, name, out);
    else out[name] = String(v);
  }
  return out;
}

const clean = (s: string) => s.replace(/\s+/g, " ").trim();
const numeric = (v: string): string | number => (/^-?\d+(\.\d+)?$/.test(v) ? Number(v) : v);

/** A FillSpec with its templates filled in; rows whose main fields come out empty are left out. */
export function resolveFill(spec: FillSpec, vars: VarLookup, source?: BundleSource): Hydration {
  const x = (v: Scalar) => (typeof v === "string" ? clean(expandTemplate(v, vars)) : String(v));
  const h = emptyHydration();
  for (const [k, v] of Object.entries(spec.set ?? {})) {
    if (!(FILL_FIELDS as readonly string[]).includes(k) || v === undefined) continue;
    const val = x(v as Scalar);
    if (val) h.set[k as FillField] = val;
  }
  const rows = (section: FillSection, list: RowSpec[] | undefined) => {
    for (const r of list ?? []) {
      // A field that is one list-valued placeholder (`names: ["${shaard_names}"]`) makes a row per value.
      const fields = Object.entries(typeof r === "string" ? { [BARE[section]]: r } : r).map(([k, v]) => [k, typeof v === "string" ? expandValues(v, vars) : [String(v)]] as const);
      const n = Math.max(1, ...fields.map(([, vals]) => vals.length));
      for (let i = 0; i < Math.min(n, 50); i++) {
        const o: Row = {};
        for (const [k, vals] of fields) {
          const val = clean(vals.length > 1 ? (vals[i] ?? "") : (vals[0] ?? ""));
          if (val) o[k] = k === "value" ? numeric(val) : val;
        }
        if (MAIN[section].every((m) => o[m] !== undefined && o[m] !== "")) h[section].push(o);
      }
    }
  };
  rows("names", spec.names);
  rows("conditions", spec.conditions);
  rows("addresses", spec.addresses);
  rows("links", spec.links as RowSpec[] | undefined);
  const facts = spec.facts;
  if (Array.isArray(facts)) rows("facts", facts);
  else if (facts) rows("facts", Object.entries(facts).map(([key, value]) => ({ key, value })));
  h.tags = (spec.tags ?? []).flatMap((t) => expandValues(t, vars)).map(clean).filter(Boolean);
  if (source) h.source = source;
  return h;
}

/** Combine several hydrations (the later one's fields win where the earlier set none). */
export function mergeHydrations(...hs: Hydration[]): Hydration {
  const out = emptyHydration();
  for (const h of hs) {
    for (const [k, v] of Object.entries(h.set)) if (v && !out.set[k as FillField]) out.set[k as FillField] = v;
    for (const s of FILL_SECTIONS) out[s].push(...h[s]);
    out.tags.push(...h.tags);
    if (h.source && !out.source) {
      out.source = h.source;
      if (h.sourceDetail) out.sourceDetail = h.sourceDetail;
    }
  }
  return out;
}

const norm = (v: unknown) =>
  String(v ?? "")
    .toLowerCase()
    .replace(/&/g, " and ")
    .replace(/\btheatre\b/g, "theater")
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
const normAddress = (v: unknown) => norm(String(v ?? "").split(",")[0]).replace(/\b(street|st|avenue|ave|boulevard|blvd|road|rd|drive|dr)\b/g, "").replace(/\s+/g, " ").trim();

/**
 * Add a source to the bundle (once: the same url, or the same title, is the
 * same source). Returns its key.
 */
export function addSource(b: Bundle, src: BundleSource): string {
  b.sources ??= [];
  const same = b.sources.find((s) => (src.url && s.url && String(s.url) === String(src.url)) || (!src.url && norm(s.title) && norm(s.title) === norm(src.title)));
  if (same) return sourceKey(same);
  const base =
    String(src.key ?? src.title ?? "source")
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-|-$/g, "")
      .slice(0, 32)
      .replace(/-$/, "") || "source";
  const keys = new Set(b.sources.map(sourceKey));
  let key = base;
  for (let i = 2; keys.has(key); i++) key = `${base}-${i}`;
  const entry: BundleSource = { key };
  for (const [k, v] of Object.entries(src)) if (k !== "key" && v !== undefined && v !== null && v !== "") entry[k] = v;
  b.sources.push(entry);
  return key;
}

export interface ApplyHydrationOptions {
  /** Replace fields and facts that already have a value (default: only fill what's empty). */
  overwrite?: boolean;
  /**
   * Fields a person set by hand ("summary", "from", "status", "fact:architect"):
   * never replaced, even with `overwrite`.
   */
  protect?: string[];
  /** Add the hydration's source even when no row cites it (a person chose to cite it). */
  addSource?: boolean;
}

/**
 * Merge a hydration into page `index`. Fields are only set where empty (unless
 * `overwrite`); a row the page already has (the same name, status, address,
 * fact key or link) is not added twice. Returns the new bundle, what changed,
 * and the source key the values were cited with.
 */
export function applyHydration(input: unknown, index: number, h: Hydration, opts: ApplyHydrationOptions = {}): { bundle: Bundle; changes: string[]; sourceKey?: string } {
  const b = structuredClone(asBundle(input));
  const page = b.pages[index] as (BundlePage & Record<string, unknown>) | undefined;
  if (!page) throw new Error(`the bundle has no page ${index + 1}`);
  const changes: string[] = [];
  const hasRows = FILL_SECTIONS.some((s) => h[s].length) || Object.keys(h.set).length;
  const had = b.sources?.length ?? 0;
  const key = h.source && (hasRows || opts.addSource) ? addSource(b, h.source) : undefined;
  if (key && (b.sources?.length ?? 0) > had) changes.push(`source ${h.source!.title}`);
  const cite = (r: Row): Row => (key && r.source === undefined ? { ...r, source: key, ...(h.sourceDetail && r.source_detail === undefined ? { source_detail: h.sourceDetail } : {}) } : r);
  const handSet = new Set(opts.protect ?? []);

  for (const [k, v] of Object.entries(h.set) as [FillField, string][]) {
    if (!v) continue;
    if (k === "status") {
      const art = articleOf(page);
      if (art.status && (!opts.overwrite || handSet.has("status"))) continue;
      if (art.status === v) continue;
      page.article = { ...(typeof page.article === "object" && page.article ? page.article : { body: art.body }), status: v };
      changes.push(`status: ${v}`);
      continue;
    }
    const cur = k === "name" ? (pageName(page) === "(unnamed page)" ? "" : pageName(page)) : String(page[k] ?? "");
    if (cur === v || (cur && (!opts.overwrite || handSet.has(k)))) continue;
    if (k === "name") delete page.title;
    page[k] = v;
    changes.push(`${k}: ${v}`);
  }

  const add = (section: FillSection, list: Row[], existing: Record<string, unknown>[], same: (a: Record<string, unknown>, r: Row) => boolean, label: (r: Row) => string) => {
    let rows = existing.map((r) => ({ ...r }));
    for (const r of list) {
      const at = rows.findIndex((e) => same(e, r));
      if (at >= 0) {
        // Facts: the same key with another value is replaced only when overwriting.
        if (section === "facts" && opts.overwrite && !handSet.has(`fact:${norm(r.key).replace(/ /g, "_")}`) && String(rows[at]!.value) !== String(r.value)) {
          rows[at] = cite(r);
          changes.push(`fact ${label(r)}`);
        }
        continue;
      }
      rows.push(cite(r));
      changes.push(`${section === "facts" ? "fact" : section === "addresses" ? "address" : section.replace(/s$/, "")} ${label(r)}`);
    }
    if (rows.length !== existing.length || rows.some((r, i) => JSON.stringify(r) !== JSON.stringify(existing[i]))) {
      if (section === "conditions") (delete page.statuses, delete page.status);
      if (section === "facts") delete page.attributes;
      if (section === "addresses") delete page.address;
      if (section === "links") (delete page.relations, delete page.relationships);
      if (section === "conditions") rows = sortTimeline(rows);
      page[section] = rows;
    }
  };
  // Names: a spelling of its own counts (Theatre, Theater), only the same words don't.
  const spelled = (v: unknown) => String(v ?? "").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
  const name = spelled(pageName(page));
  add("names", h.names.filter((r) => spelled(r.name) !== name || r.type === "official"), namesOf(page) as Record<string, unknown>[], (a, r) => spelled(a.name) === spelled(r.name), (r) => String(r.name));
  add("conditions", h.conditions, conditionsOf(page) as Record<string, unknown>[], (a, r) => norm(a.status) === norm(r.status), (r) => `${r.status}${r.from ? ` (${r.from})` : ""}`);
  add("addresses", h.addresses, addressesOf(page) as Record<string, unknown>[], (a, r) => normAddress(a.raw) === normAddress(r.raw), (r) => String(r.raw));
  add("facts", h.facts, factsOf(page) as Record<string, unknown>[], (a, r) => norm(a.key) === norm(r.key), (r) => `${r.key} = ${r.value}`);
  add("links", h.links, linksOf(page) as Record<string, unknown>[], (a, r) => norm(a.predicate) === norm(r.predicate) && norm(a.target) === norm(r.target), (r) => `${r.predicate} ${r.target}`);

  const tags = tagsOf(page);
  const newTags = [...new Set(h.tags.map((t) => t.trim()).filter((t) => t && !tags.includes(t)))];
  if (newTags.length) {
    delete page.categories;
    page.tags = [...(Array.isArray(page.tags) ? page.tags : []), ...newTags];
    changes.push(`tag${newTags.length === 1 ? "" : "s"} ${newTags.join(", ")}`);
  }
  return { bundle: b, changes, sourceKey: key };
}

/** Rows ordered by their start, undated last (the order otherwise kept). */
function sortTimeline(rows: Record<string, unknown>[]): Record<string, unknown>[] {
  const year = (r: Record<string, unknown>) => {
    const m = /(\d{3,4})/.exec(String(r.from ?? r.in ?? ""));
    return m ? Number(m[1]!.length === 3 ? `${m[1]}0` : m[1]) : null;
  };
  return rows
    .map((r, i) => ({ r, i, y: year(r) }))
    .sort((a, b) => (a.y === null ? (b.y === null ? a.i - b.i : 1) : b.y === null ? -1 : a.y - b.y || a.i - b.i))
    .map((x) => x.r);
}

/** Which page of a bundle is a subject's: the one with its name, else the subject's position. */
export function pageForSubject(input: unknown, name: string | undefined, index: number): number {
  const b = asBundle(input);
  if (name) {
    // Its own place first: two subjects with the same name are two pages, in the subjects' order.
    if (b.pages[index] && norm(pageName(b.pages[index]!)) === norm(name)) return index;
    const i = b.pages.findIndex((p) => norm(pageName(p)) === norm(name));
    if (i >= 0) return i;
  }
  return b.pages[index] ? index : 0;
}

/** Whether a result's title names the subject: every word of the name (theatre/theater, &/and alike) is in it. */
export function namesSubject(title: string, name: string): boolean {
  const stop = new Set(["the", "of", "a", "an", "and", "in", "at", "on"]);
  const words = norm(name)
    .split(" ")
    .filter((w) => w && !stop.has(w));
  if (!words.length) return false;
  const t = new Set(norm(title).split(" "));
  return words.every((w) => t.has(w));
}

/**
 * What a person changed by hand between two versions of a bundle: page fields
 * ("summary", "from", "status") and fact values ("fact:architect"), by page
 * name lower-cased. Stages that fill pages in leave these alone afterwards.
 */
export function handEditedFields(before: unknown, after: unknown): Record<string, string[]> {
  const a = asBundle(before);
  const b = asBundle(after);
  const out: Record<string, string[]> = {};
  for (const page of b.pages) {
    const name = pageName(page).toLowerCase();
    const old = a.pages.find((p) => pageName(p).toLowerCase() === name) ?? a.pages[b.pages.indexOf(page)];
    const fields: string[] = [];
    for (const k of FILL_FIELDS) {
      const now = k === "status" ? articleOf(page).status : k === "name" ? pageName(page) : (page as Record<string, unknown>)[k];
      const was = !old ? undefined : k === "status" ? articleOf(old).status : k === "name" ? pageName(old) : (old as Record<string, unknown>)[k];
      if (String(now ?? "") !== String(was ?? "") && String(now ?? "") !== "") fields.push(k);
    }
    const oldFacts = new Map((old ? factsOf(old) : []).map((f) => [norm(f.key), String(f.value)]));
    for (const f of factsOf(page)) if (oldFacts.get(norm(f.key)) !== String(f.value)) fields.push(`fact:${norm(f.key).replace(/ /g, "_")}`);
    if (fields.length) out[name] = fields;
  }
  return out;
}
