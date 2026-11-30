/**
 * Editing a page's details by hand: its identity (name, kind, summary,
 * lifespan, status) and its timelines (names, conditions, addresses, facts,
 * links, tags). The form is a plain, flat copy of the page; applying it puts
 * the sections back and keeps everything the form doesn't cover (the article
 * text, shapes, ids, banners, external ids…).
 *
 * Decaynet matches an existing page and *adds* to it, keeping its own name.
 * So for a page that already exists on the site (it has an id or slug), the
 * sections you edit go into its `replace` list, which makes the import set them
 * exactly; a rename can keep the old name as a historic one. Browser-safe.
 */
import { type Bundle, type BundlePage, addressesOf, articleOf, asBundle, conditionsOf, factsOf, linksOf, namesOf, pageName, tagsOf } from "./bundle";

export interface Dated {
  from: string;
  until: string;
  confidence: string;
  source: string;
}
export interface NameRow extends Dated {
  name: string;
  type: string;
}
export interface ConditionRow extends Dated {
  status: string;
  description: string;
}
export interface AddressRow extends Dated {
  raw: string;
}
export interface FactRow extends Dated {
  key: string;
  value: string;
}
export interface LinkRow extends Dated {
  predicate: string;
  target: string;
  direction: "out" | "in";
  target_kind: string;
}

export interface PageForm {
  name: string;
  kind: string;
  summary: string;
  from: string;
  until: string;
  confidence: string;
  event_type: string;
  district_type: string;
  status: string;
  names: NameRow[];
  conditions: ConditionRow[];
  addresses: AddressRow[];
  facts: FactRow[];
  links: LinkRow[];
  tags: string[];
}

export const EDIT_SECTIONS = ["identity", "names", "conditions", "addresses", "facts", "links", "tags"] as const;
export type EditSection = (typeof EDIT_SECTIONS)[number];

const s = (v: unknown) => (v === undefined || v === null ? "" : String(v));
const dated = (o: Record<string, unknown>): Dated => ({ from: s(o.from ?? o.in), until: s(o.until ?? (o.in !== undefined ? o.in : "")), confidence: s(o.confidence), source: s(o.source) });

export function pageForm(page: BundlePage): PageForm {
  return {
    name: pageName(page) === "(unnamed page)" ? "" : pageName(page),
    kind: s(page.kind),
    summary: s(page.summary),
    from: s(page.from),
    until: s(page.until),
    confidence: s(page.confidence),
    event_type: s(page.event_type),
    district_type: s(page.district_type),
    status: s(articleOf(page).status),
    names: namesOf(page).map((n) => ({ name: s(n.name), type: s(n.type), ...dated(n as Record<string, unknown>) })),
    conditions: conditionsOf(page).map((c) => ({ status: s(c.status), description: s(c.description), ...dated(c as Record<string, unknown>) })),
    addresses: addressesOf(page).map((a) => ({ raw: s(a.raw), ...dated(a as Record<string, unknown>) })),
    facts: factsOf(page).map((f) => ({ key: s(f.key), value: typeof f.value === "object" && f.value !== null ? JSON.stringify(f.value) : s(f.value), ...dated(f as Record<string, unknown>) })),
    links: linksOf(page).map((l) => ({ predicate: s(l.predicate), target: s(l.target), direction: l.direction === "in" ? "in" : "out", target_kind: s(l.target_kind), ...dated(l as Record<string, unknown>) })),
    tags: tagsOf(page),
  };
}

export function emptyRow<K extends "names" | "conditions" | "addresses" | "facts" | "links">(section: K): PageForm[K][number] {
  const d: Dated = { from: "", until: "", confidence: "", source: "" };
  const rows = {
    names: { name: "", type: "historic", ...d },
    conditions: { status: "", description: "", ...d },
    addresses: { raw: "", ...d },
    facts: { key: "", value: "", ...d },
    links: { predicate: "", target: "", direction: "out", target_kind: "", ...d },
  };
  return rows[section] as PageForm[K][number];
}

/** Which sections differ between two forms. */
export function changedSections(a: PageForm, b: PageForm): EditSection[] {
  const id = (f: PageForm) => JSON.stringify([f.name, f.kind, f.summary, f.from, f.until, f.confidence, f.event_type, f.district_type, f.status]);
  const out: EditSection[] = [];
  if (id(a) !== id(b)) out.push("identity");
  for (const k of ["names", "conditions", "addresses", "facts", "links", "tags"] as const) if (JSON.stringify(a[k]) !== JSON.stringify(b[k])) out.push(k);
  return out;
}

/** A date row as a bundle writes it: empty fields left out. */
function when(r: Dated): Record<string, string> {
  const o: Record<string, string> = {};
  if (r.from.trim()) o.from = r.from.trim();
  if (r.until.trim()) o.until = r.until.trim();
  if (r.confidence.trim()) o.confidence = r.confidence.trim();
  if (r.source.trim()) o.source = r.source.trim();
  return o;
}
const num = (v: string) => (/^-?\d+(\.\d+)?$/.test(v.trim()) ? Number(v.trim()) : v.trim());

export interface ApplyOptions {
  /** When the name changes, keep the old one as a `historic` name (if it isn't one already). Default true. */
  keepOldName?: boolean;
  /**
   * For a page that exists on the site (id or slug): add the edited sections to
   * `replace` so the import sets them exactly. Default true.
   */
  replaceEdited?: boolean;
}

/** The bundle with page `index` set to the form. Returns the new bundle and what changed. */
export function applyPageEdit(input: unknown, index: number, form: PageForm, opts: ApplyOptions = {}): { bundle: Bundle; changed: EditSection[]; notes: string[] } {
  const b = structuredClone(asBundle(input));
  const page = b.pages[index];
  if (!page) throw new Error(`the bundle has no page ${index + 1}`);
  const before = pageForm(page);
  const changed = changedSections(before, form);
  const notes: string[] = [];
  if (!changed.length) return { bundle: b, changed, notes };
  const p = page as BundlePage & Record<string, unknown>;
  const setOrDrop = (k: string, v: string) => {
    if (v.trim()) p[k] = v.trim();
    else delete p[k];
  };

  if (changed.includes("identity")) {
    if (!form.name.trim()) throw new Error("a page needs a name");
    delete p.title;
    p.name = form.name.trim();
    for (const k of ["kind", "summary", "from", "until", "confidence", "event_type", "district_type"] as const) setOrDrop(k, form[k]);
    // Spellings Decaynet also reads for the lifespan would override the edit: drop them.
    for (const k of ["built", "demolished", "founded", "dissolved", "born", "died", "exists_from", "exists_to", "start", "end", "description", "lede"]) delete p[k];
    const art = typeof p.article === "string" ? { body: p.article } : p.article && typeof p.article === "object" ? { ...(p.article as object) } : { body: "" };
    if (form.status.trim()) (art as Record<string, unknown>).status = form.status.trim();
    else delete (art as Record<string, unknown>).status;
    if (p.article !== undefined || form.status.trim()) p.article = art;
    const renamed = before.name && before.name !== form.name.trim();
    if (renamed && opts.keepOldName !== false && !form.names.some((n) => n.name.trim().toLowerCase() === before.name.toLowerCase())) {
      form = { ...form, names: [...form.names, { name: before.name, type: "historic", from: "", until: "", confidence: "", source: "" }] };
      if (!changed.includes("names")) changed.push("names");
      notes.push(`"${before.name}" is kept as a historic name.`);
    }
  }
  const rows = <T extends Dated>(list: T[], keep: (r: T) => boolean, shape: (r: T) => Record<string, unknown>) => list.filter(keep).map((r) => ({ ...shape(r), ...when(r) }));
  if (changed.includes("names")) p.names = rows(form.names, (r) => !!r.name.trim(), (r) => ({ name: r.name.trim(), ...(r.type.trim() ? { type: r.type.trim() } : {}) }));
  if (changed.includes("conditions")) {
    delete p.statuses;
    delete p.status;
    p.conditions = rows(form.conditions, (r) => !!r.status.trim(), (r) => ({ status: r.status.trim(), ...(r.description.trim() ? { description: r.description.trim() } : {}) }));
  }
  if (changed.includes("addresses")) {
    delete p.address;
    p.addresses = rows(form.addresses, (r) => !!r.raw.trim(), (r) => ({ raw: r.raw.trim() }));
  }
  if (changed.includes("facts")) {
    delete p.attributes;
    p.facts = rows(form.facts, (r) => !!r.key.trim(), (r) => ({ key: r.key.trim(), value: num(r.value) }));
  }
  if (changed.includes("links")) {
    delete p.relations;
    delete p.relationships;
    p.links = rows(
      form.links,
      (r) => !!r.predicate.trim() && !!r.target.trim(),
      (r) => ({ predicate: r.predicate.trim(), target: r.target.trim(), ...(r.direction === "in" ? { direction: "in" } : {}), ...(r.target_kind.trim() ? { target_kind: r.target_kind.trim() } : {}) }),
    );
  }
  if (changed.includes("tags")) {
    delete p.categories;
    p.tags = [...new Set(form.tags.map((t) => t.trim()).filter(Boolean))];
  }
  for (const k of ["names", "conditions", "addresses", "facts", "links", "tags"]) if (Array.isArray(p[k]) && !(p[k] as unknown[]).length) delete p[k];

  if ((p.id || p.slug) && opts.replaceEdited !== false) {
    const replace = new Set(Array.isArray(p.replace) ? (p.replace as string[]) : []);
    const added = changed.filter((c) => !replace.has(c));
    for (const c of changed) replace.add(c);
    p.replace = [...replace];
    if (added.length) notes.push(`It's an existing site page, so the import replaces its ${added.join(", ")} with these (\`replace\`).`);
  }
  return { bundle: b, changed, notes };
}

/** Sort a timeline's rows by their start (undated rows last, order otherwise kept). */
export function sortRows<T extends Dated>(rows: T[], key: (d: string) => string | null): T[] {
  return rows
    .map((r, i) => ({ r, i, k: r.from.trim() ? key(r.from) : null }))
    .sort((a, b) => (a.k === null ? (b.k === null ? a.i - b.i : 1) : b.k === null ? -1 : a.k < b.k ? -1 : a.k > b.k ? 1 : a.i - b.i))
    .map((x) => x.r);
}

/**
 * A form from the page's current one with some fields replaced: what an API
 * or MCP caller sends (`{ "summary": "…", "conditions": [{ "status": "vacant", "from": "1990s" }] }`).
 * A list given replaces that whole timeline.
 */
export function patchForm(base: PageForm, patch: Record<string, unknown>): PageForm {
  const out: PageForm = structuredClone(base);
  for (const k of ["name", "kind", "summary", "from", "until", "confidence", "event_type", "district_type", "status"] as const) {
    if (patch[k] !== undefined) out[k] = patch[k] === null ? "" : String(patch[k]);
  }
  const rowsOf = <K extends "names" | "conditions" | "addresses" | "facts" | "links">(k: K) => {
    const v = patch[k];
    if (v === undefined) return;
    if (!Array.isArray(v)) throw new Error(`${k} must be a list`);
    out[k] = v.map((x) => {
      const r = { ...emptyRow(k) } as unknown as Record<string, unknown>;
      const o = (typeof x === "string" ? (k === "names" ? { name: x } : k === "conditions" ? { status: x } : k === "addresses" ? { raw: x } : {}) : x) as Record<string, unknown>;
      for (const f of Object.keys(r)) if (o[f] !== undefined && o[f] !== null) r[f] = typeof o[f] === "object" ? JSON.stringify(o[f]) : String(o[f]);
      if (o.in !== undefined) r.from = r.until = String(o.in);
      return r;
    }) as unknown as PageForm[K];
  };
  rowsOf("names");
  rowsOf("conditions");
  rowsOf("addresses");
  rowsOf("facts");
  rowsOf("links");
  if (patch.tags !== undefined) {
    if (!Array.isArray(patch.tags)) throw new Error("tags must be a list");
    out.tags = patch.tags.map(String);
  }
  return out;
}

/** Which page: an index, or a name (or slug) among the bundle's pages. */
export function pageIndex(input: unknown, which: unknown): number {
  const b = asBundle(input);
  if (which === undefined || which === null || which === "") return 0;
  if (typeof which === "number" || /^\d+$/.test(String(which))) {
    const i = Number(which);
    if (!b.pages[i]) throw new Error(`the bundle has no page ${i} (it has ${b.pages.length}; the first is 0)`);
    return i;
  }
  const w = String(which).toLowerCase();
  const i = b.pages.findIndex((p) => pageName(p).toLowerCase() === w || String(p.slug ?? "").toLowerCase() === w);
  if (i < 0) throw new Error(`no page "${which}" in the bundle (${b.pages.map((p) => pageName(p)).join(", ")})`);
  return i;
}
