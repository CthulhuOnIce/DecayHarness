/**
 * A skeleton article written from a page's structured details, with no agent:
 * a lead (what and where it is), its lifespan, its condition timeline, the
 * names it went by, its facts and its links, each sentence cited with the
 * source its row gives. Plain, but correct and complete as far as the details
 * go; a person or an agent can build on it. Browser-safe.
 */
import { type BundlePage, addressesOf, conditionsOf, factsOf, linksOf, namesOf, pageName } from "./bundle";
import { tryDate } from "./fuzzydate";
import { expandTemplate } from "./hydrate";
import { DEFAULT_VOCABULARY, KIND_VERBS, type Vocabulary, lookup } from "./vocabulary";

export const DEFAULT_COMPOSE_TEMPLATE = "${lead} ${lifespan} ${names}\n\n## History\n\n${history}\n\n## Details\n\n${details} ${connections}";

/** The parts a template can place: `${lead}`, `${lifespan}`, `${names}`, `${history}`, `${details}`, `${connections}`, `${addresses}`. */
export const COMPOSE_PARTS = ["lead", "lifespan", "names", "addresses", "history", "details", "connections"] as const;

export interface ComposeOptions {
  vocabulary?: Vocabulary;
  /** "Gary, Indiana": where the subjects are (its first part is the town). */
  region?: string;
  /** Sources for the lifespan, which the page itself can't carry: keys by field. */
  provenance?: { from?: string; until?: string };
  /** Markdown with `${part}` placeholders (COMPOSE_PARTS) and any other variables. */
  template?: string;
  vars?: (name: string) => string | undefined;
}

const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];

/** "in 1925", "in the 1920s", "around 1925", "in May 1925", "on May 12, 1925". */
export function datePhrase(raw: unknown): string {
  const s = String(raw ?? "").trim();
  if (!s) return "";
  const d = tryDate(s);
  if (!d) return `in ${s}`;
  const [y, m, day] = d.date.split("-").map(Number) as [number, number, number];
  const about = d.approximate ? "around " : "";
  switch (d.precision) {
    case "day":
      return `${about || "on "}${MONTHS[m - 1]} ${day}, ${y}`;
    case "month":
      return `${about || "in "}${MONTHS[m - 1]} ${y}`;
    case "decade":
      return `${about ? "around" : "in"} the ${Math.floor(y / 10) * 10}s`;
    case "century": {
      const n = Math.floor(y / 100) + 1;
      return `${about ? "around" : "in"} the ${n}${n % 10 === 1 && n !== 11 ? "st" : n % 10 === 2 && n !== 12 ? "nd" : n % 10 === 3 && n !== 13 ? "rd" : "th"} century`;
    }
    default:
      return `${about || "in "}${y}`;
  }
}

const cite = (key: unknown) => (key ? `[cite:${String(key)}]` : "");
const an = (w: string) => (/^[aeiou]/i.test(w) && !/^(uni|eu|one)/i.test(w) ? "an" : "a");
const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);
const sentence = (s: string, key?: unknown) => (s ? `${cap(s.trim().replace(/[.\s]+$/, ""))}.${cite(key)}` : "");
const range = (from: unknown, until: unknown) => {
  const a = from ? String(from) : "";
  const b = until ? String(until) : "";
  return a && b ? (a === b ? a : `${a}–${b}`) : a ? `from ${a}` : b ? `until ${b}` : "";
};
const listOf = (xs: string[]) => (xs.length <= 1 ? xs.join("") : `${xs.slice(0, -1).join(", ")} and ${xs.at(-1)}`);

export interface Composed {
  body: string;
  summary: string;
  parts: Record<(typeof COMPOSE_PARTS)[number], string>;
}

export function composeArticle(page: BundlePage, opts: ComposeOptions = {}): Composed {
  const v = opts.vocabulary ?? DEFAULT_VOCABULARY;
  const name = pageName(page);
  const kindId = String(page.kind ?? "").trim();
  const kind = kindId ? lookup(v.kinds, kindId)?.entry : undefined;
  const [startVerb, endVerb] = kind?.start && kind?.end ? [kind.start, kind.end] : (KIND_VERBS[kindId] ?? ["Began", "Ended"]);
  const town = opts.region?.split(",")[0]?.trim();
  const conditions = conditionsOf(page).filter((c) => c.status);
  const condLabel = (s: unknown) => lookup(v.conditions, s)?.entry;
  const last = conditions.at(-1);
  const gone = !!page.until || (last ? condLabel(last.status)?.extant === false : false);
  const isWas = gone ? "was" : "is";
  const facts = factsOf(page).filter((f) => f.key && f.value !== undefined && f.value !== "");
  const fact = (key: string) => facts.find((f) => f.key === key);
  const addresses = addressesOf(page).filter((a) => a.raw);
  const address = addresses.at(-1);
  const links = linksOf(page).filter((l) => l.predicate && l.target);

  // Lead: what and where.
  let what: string;
  if (kindId === "person") {
    const occ = fact("occupation");
    what = occ ? `${an(String(occ.value))} ${occ.value}` : "a resident";
  } else if (kindId === "organization") {
    const ind = fact("industry");
    what = ind ? `${an(String(ind.value))} ${String(ind.value).toLowerCase()} business` : "an organization";
  } else if (kindId === "event") {
    const t = page.event_type ? lookup(v.event_types, page.event_type)?.entry.label : undefined;
    what = t ? `${an(t)} ${t.toLowerCase()}` : "an event";
  } else {
    const label = (kind?.label ?? kindId) || "place";
    what = `${an(label)} ${label.toLowerCase()}`;
  }
  const where = address && kindId !== "person" && kindId !== "event" ? ` at ${address.raw}` : "";
  const inTown = town && !String(address?.raw ?? "").toLowerCase().includes(town.toLowerCase()) ? ` in ${town}` : "";
  const lead = `**${name}** ${kindId === "person" || kindId === "event" ? "was" : isWas} ${what}${where}${inTown}.${cite(address?.source)}`;

  // Lifespan: built … and demolished …, with the rows that date it.
  const dated = (date: unknown) => [...conditions, ...namesOf(page), ...facts].find((r) => r.source && date && (String(r.from ?? r.in ?? "") === String(date)));
  const fromKey = opts.provenance?.from ?? dated(page.from)?.source;
  const untilKey = opts.provenance?.until ?? dated(page.until)?.source;
  let lifespan = "";
  if (page.from && page.until) lifespan = `It was ${startVerb.toLowerCase()} ${datePhrase(page.from)}${fromKey !== untilKey ? cite(fromKey) : ""} and ${endVerb.toLowerCase()} ${datePhrase(page.until)}.${cite(untilKey)}`;
  else if (page.from) lifespan = sentence(`it was ${startVerb.toLowerCase()} ${datePhrase(page.from)}`, fromKey);
  else if (page.until) lifespan = sentence(`it was ${endVerb.toLowerCase()} ${datePhrase(page.until)}`, untilKey);

  // Other names.
  const others = namesOf(page).filter((n) => n.name && n.name.toLowerCase() !== name.toLowerCase());
  const names = others.length
    ? `It has also been known as ${listOf(others.map((n) => `${n.name}${n.from || n.until ? ` (${range(n.from, n.until)})` : ""}`))}.${[...new Set(others.map((n) => n.source).filter(Boolean))].map(cite).join("")}`
    : "";

  // Addresses, when there were several.
  const addressesText =
    addresses.length > 1 ? `Its addresses have included ${listOf(addresses.map((a) => `${a.raw}${a.from || a.until ? ` (${range(a.from, a.until)})` : ""}`))}.${[...new Set(addresses.map((a) => a.source).filter(Boolean))].map(cite).join("")}` : "";

  // History: the condition timeline, a sentence a row.
  const history = conditions
    .map((c) => {
      const label = (condLabel(c.status)?.label ?? String(c.status)).toLowerCase().replace(/ \/ .*$/, "");
      const extant = condLabel(c.status)?.extant !== false;
      const desc = c.description ? `: ${String(c.description).replace(/\.$/, "")}` : "";
      const from = c.from ?? c.in;
      if (!extant) return sentence(`it was ${label} ${from ? datePhrase(from) : ""}${desc}`, c.source);
      if (from && c.until) return sentence(`from ${String(from)} to ${String(c.until)} it was ${label}${desc}`, c.source);
      if (from) return sentence(`${c.confidence === "approximate" ? "by" : "from"} ${String(from).replace(/^c\.\s*/, "")} it was ${label}${desc}`, c.source);
      return sentence(`it has been recorded as ${label}${desc}`, c.source);
    })
    .join(" ");

  // Details: facts, in the site's words.
  const skip = new Set(["wikidata", "website"]);
  const details = facts
    .filter((f) => !skip.has(String(f.key)))
    .map((f) => {
      const def = lookup(v.facts, f.key)?.entry;
      const label = (def?.label ?? String(f.key).replace(/_/g, " ")).replace(/\s*\(.*\)$/, "").toLowerCase();
      const value = `${f.value}${def?.unit ? ` ${def.unit}` : ""}`;
      const when = f.from || f.until || f.in ? ` (${range(f.from ?? f.in, f.until ?? f.in)})` : "";
      return sentence(`its ${label} ${gone ? "was" : "is"} recorded as ${value}${when}`, f.source);
    })
    .join(" ");

  // Connections: links as the site words them.
  const connections = links
    .map((l) => {
      const t = lookup(v.link_types, l.predicate)?.entry;
      const label = t?.label ?? String(l.predicate).replace(/_/g, " ");
      const when = l.from || l.until ? ` (${range(l.from, l.until)})` : "";
      return l.direction === "in" ? sentence(`${l.target} ${label} ${name}${when}`, l.source) : sentence(`it ${label} ${l.target}${when}`, l.source);
    })
    .join(" ");

  const parts = { lead, lifespan, names, addresses: addressesText, history, details, connections };
  const vars = (k: string) => ((COMPOSE_PARTS as readonly string[]).includes(k) ? parts[k as keyof typeof parts] : k === "name" ? name : k === "kind" ? kindId : opts.vars?.(k));
  const body = tidy(expandTemplate(opts.template?.trim() || DEFAULT_COMPOSE_TEMPLATE, vars));

  // Summary: one line.
  const label = kindId === "person" || kindId === "organization" || kindId === "event" ? cap(what.replace(/^an? /, "")) : cap((kind?.label ?? kindId) || "Place");
  const span = [page.from ? `${startVerb.toLowerCase()} ${datePhrase(page.from)}` : "", page.until ? `${endVerb.toLowerCase()} ${datePhrase(page.until)}` : ""].filter(Boolean).join(", ");
  const summary = `${label}${where}${inTown}${span ? `, ${span}` : ""}.`;
  return { body, summary, parts };
}

/** Collapse the gaps empty parts leave: blank lines, spaces, headings with nothing under them. */
function tidy(md: string): string {
  const lines = md
    .split("\n")
    .map((l) => l.replace(/[ \t]+/g, " ").trim())
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim()
    .split("\n\n");
  const out: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    const block = lines[i]!;
    // A heading followed by another heading, or by nothing, goes.
    if (/^#{1,6} /.test(block) && (i === lines.length - 1 || /^#{1,6} /.test(lines[i + 1]!))) continue;
    if (block) out.push(block);
  }
  return out.join("\n\n").trim();
}
