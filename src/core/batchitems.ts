/**
 * What a batch is made of: one article per subject line, or one rewrite per
 * page of an existing bundle (a Decaynet export or a work queue). Browser-safe,
 * so the UI previews exactly what the server will create.
 */
import { type Bundle, type BundlePage, type BundleSource, BUNDLE_VERSION, articleOf, asBundle, citesIn, pageName, sourceResolver, wordCount } from "./bundle";
import type { Subject } from "./types";
import { DEFAULT_VOCABULARY } from "./vocabulary";

export interface BatchItemDraft {
  title: string;
  issue: string;
  subject?: Subject;
  seed?: Bundle;
}

const KIND_IDS = new Set(DEFAULT_VOCABULARY.kinds.map((k) => k.id));

/**
 * One subject a line: `Name`, or `Name | kind | address | notes` (pipes or tabs).
 * The second field is the kind when it is one; otherwise it's the address.
 * Blank lines and lines starting with # are skipped.
 */
export function subjectsFromText(text: string, kinds: Iterable<string> = KIND_IDS): BatchItemDraft[] {
  const known = new Set([...kinds].map((k) => k.toLowerCase()));
  const out: BatchItemDraft[] = [];
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const parts = line.split(/\s*[|\t]\s*/).map((x) => x.trim());
    const name = parts.shift()!;
    if (!name) continue;
    let kind: string | undefined;
    if (parts[0] && known.has(parts[0].toLowerCase())) kind = parts.shift()!.toLowerCase();
    const address = parts.shift() || undefined;
    const notes = parts.join(" | ") || undefined;
    const subject: Subject = { name, ...(kind ? { kind } : {}), ...(address ? { address } : {}), ...(notes ? { notes } : {}) };
    out.push({ title: name, issue: subjectIssue(subject), subject });
  }
  return out;
}

const VERIFY: Record<string, string> = {
  person: "Make sure which person this is (dates, addresses, relatives) before writing: the name is a lead, not a fact.",
  organization: "Make sure which organization this is (its founding, its addresses) before writing: names get reused.",
  event: "Pin down when and where it happened from the earliest reliable reports before writing.",
  media: "Find the item itself (its collection and catalog record) before writing.",
  default: "Verify the subject before writing: the name is a lead, not a fact (for a place, check the name against the address).",
};

export function subjectIssue(s: Subject): string {
  const what = [`Write a Decaynet article about **${s.name}**`, s.kind ? ` (a ${s.kind})` : "", s.address ? ` at ${s.address}` : "", "."].join("");
  return [what, s.notes ? `\n\nWhat's known so far: ${s.notes}` : "", `\n\n${VERIFY[s.kind ?? ""] ?? VERIFY.default}`].join("");
}

/** Every source a page uses: in its article's citations and in any `source` on its facts. */
export function sourcesUsedBy(page: BundlePage, sources: BundleSource[]): BundleSource[] {
  const resolve = sourceResolver(sources);
  const used = new Set<BundleSource>();
  for (const c of citesIn(articleOf(page).body)) {
    const s = resolve(c.key);
    if (s) used.add(s);
  }
  const walk = (v: unknown) => {
    if (Array.isArray(v)) v.forEach(walk);
    else if (v && typeof v === "object")
      for (const [k, x] of Object.entries(v as Record<string, unknown>)) {
        if (k === "source" && typeof x === "string") {
          const s = resolve(x);
          if (s) used.add(s);
        } else walk(x);
      }
  };
  walk(page);
  return sources.filter((s) => used.has(s));
}

/** One rewrite per page: each seeded with its page and the sources it uses. */
export function itemsFromBundle(input: unknown, opts: { instructions?: string } = {}): BatchItemDraft[] {
  const b = asBundle(input);
  const sources = (b.sources ?? []) as BundleSource[];
  return b.pages
    .filter((p) => p && typeof p === "object")
    .map((page) => {
      const name = pageName(page);
      const seed: Bundle = {
        decaynet_bundle: BUNDLE_VERSION,
        ...(b.site ? { site: b.site } : {}),
        ...(b.exported ? { exported: b.exported } : {}),
        sources: sourcesUsedBy(page, sources),
        pages: [page],
      };
      const words = wordCount(articleOf(page).body);
      const keep = [page.id ? "`id`" : "", page.slug ? "`slug`" : "", Array.isArray(page.shapes) && page.shapes.length ? "footprint geometry" : ""].filter(Boolean);
      const issue = [
        `Rewrite the Decaynet page **${name}**${page.kind ? ` (${page.kind}${page.slug ? `, \`${page.slug}\`` : ""})` : ""}.`,
        `Its current content is the starting \`bundle.json\` (${words} words, ${seed.sources!.length} source${seed.sources!.length === 1 ? "" : "s"}).` +
          (keep.length ? ` Keep its ${keep.join(", ")} exactly; correct everything else around them.` : ""),
        "Treat what's there as leads, not facts: verify each claim against sources, fix what's wrong, and fill what's missing.",
        opts.instructions?.trim() ? `\n${opts.instructions.trim()}` : "",
      ]
        .filter(Boolean)
        .join(" ");
      return { title: name, issue, seed, subject: { name, ...(page.kind ? { kind: String(page.kind) } : {}) } };
    });
}
