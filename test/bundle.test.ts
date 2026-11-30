import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { itemsFromBundle, subjectsFromText } from "../src/core/batchitems";
import { bundleDelta, citesIn, mergeBundles, parseBundleText, wordCount } from "../src/core/bundle";
import { checkBundle, siteLinkTargets } from "../src/core/checks";
import { endOf, parseFuzzyDate, showRange } from "../src/core/fuzzydate";
import { areaOf, bearing, centerOf, distanceTo } from "../src/core/geo";
import { parseImageDoc } from "../src/core/imagedoc";
import { DEFAULT_VOCABULARY, fromDecaynet, lookup } from "../src/core/vocabulary";

const fixture = (n: string) => readFileSync(join(import.meta.dir, "fixtures", `${n}.json`), "utf8");
const V = DEFAULT_VOCABULARY;

const good = () => ({
  decaynet_bundle: 1,
  sources: [
    { key: "polk", title: "Polk's Gary City Directory, 1925", kind: "directory", url: "https://archive.example.org/polk-1925" },
    { key: "times", title: "Palace opens", kind: "newspaper", url: "https://news.example.com/1925/palace" },
  ],
  pages: [
    {
      name: "Palace Theater",
      kind: "building",
      from: "1925",
      until: "1990",
      summary: "Movie palace on Broadway.",
      article: { body: `The **Palace Theater** opened in 1925.[cite:polk] ${"It was a grand theater on Broadway. ".repeat(12)}[cite:times]`, status: "draft" },
      conditions: [
        { status: "active", from: "1925", until: "1972", source: "polk" },
        { status: "abandoned", from: "1972", until: "1990" },
        { status: "demolished", from: "1990" },
      ],
      facts: [{ key: "floors", value: 3 }],
      links: [{ predicate: "located_on", target: "Broadway" }],
      shapes: [{ role: "footprint", geometry: { type: "Polygon", coordinates: [[[-87.34, 41.6], [-87.339, 41.6], [-87.339, 41.601], [-87.34, 41.6]]] } }],
      banners: ["researched-by-agent"],
    },
  ],
});
const run = (b: unknown, rules = {}, extra = {}) => checkBundle({ bundle: JSON.stringify(b), vocabulary: V, rules: { min_words: 50, images: "off", ...rules }, ...extra });
const issues = (r: ReturnType<typeof run>) => r.findings.map((f) => `${f.severity}:${f.rule}:${f.issue}`);

describe("dates", () => {
  test("reads the forms Decaynet reads", () => {
    expect(parseFuzzyDate("1920s")).toEqual({ date: "1920-01-01", precision: "decade", approximate: false });
    expect(parseFuzzyDate("c. 1926")).toMatchObject({ date: "1926-01-01", approximate: true });
    expect(parseFuzzyDate("May 12, 1926")).toMatchObject({ date: "1926-05-12", precision: "day" });
    expect(parseFuzzyDate("19th century")).toMatchObject({ date: "1800-01-01", precision: "century" });
    expect(parseFuzzyDate("2000s")?.precision).toBe("decade");
    expect(() => parseFuzzyDate("sometime")).toThrow("can't read the date");
    expect(endOf(parseFuzzyDate("1950s")!)).toBe("1959-12-31");
    expect(showRange("1925", "c. 1990")).toBe("1925 – c. 1990");
  });
});

describe("checks", () => {
  test("a good bundle passes", () => {
    const r = run(good());
    expect(issues(r)).toEqual([]);
    expect(r.ok).toBe(true);
    expect(r.stats).toMatchObject({ pages: 1, sources: 2, domains: 2, cites: 2, unresolved: 0 });
  });

  test("invalid JSON is a blocker", () => {
    const r = checkBundle({ bundle: "{ nope", vocabulary: V });
    expect(r.ok).toBe(false);
    expect(r.findings[0]).toMatchObject({ severity: "blocker", rule: "json" });
  });

  test("vocabulary: ids pass, labels are nits, unknowns are major", () => {
    const b = good();
    (b.pages[0] as any).kind = "Building";
    (b.pages[0]!.links[0] as any).predicate = "is on";
    (b.pages[0]!.facts[0] as any).key = "phone_number";
    (b.pages[0]!.conditions[1] as any).status = "spooky";
    const r = run(b);
    expect(issues(r)).toContain('nit:vocabulary:"Palace Theater" kind "Building" is a label; the id is `building`.');
    expect(issues(r)).toContain('nit:vocabulary:"Palace Theater": link type "is on" is a label; the id is `located_on`.');
    expect(issues(r).some((x) => x.startsWith('major:vocabulary:"Palace Theater": "phone_number" isn\'t a fact key.'))).toBe(true);
    expect(issues(r).some((x) => x.startsWith('major:vocabulary:"Palace Theater": condition "spooky"'))).toBe(true);
    expect(run(b, { ids_only: true }).findings.filter((f) => f.severity === "minor" && f.rule === "vocabulary")).toHaveLength(2);
  });

  test("citations: unknown keys fail, library UUIDs are minor, unused sources are noted", () => {
    const b = good();
    b.pages[0]!.article.body += " More.[cite:nope] Also[cite:6d1b1c1e-0000-4000-8000-000000000001] and[cite:nope]";
    b.sources.push({ key: "unused", title: "Never cited", kind: "website", url: "https://x.example.net/" });
    const r = run(b);
    expect(issues(r)).toContain('major:citations:"Palace Theater": [cite:nope] doesn\'t match any source\'s key, id or title. (×2)');
    expect(r.findings.find((f) => f.issue.includes("6d1b1c1e"))!.severity).toBe("minor");
    expect(issues(r)).toContain('minor:citations:Source "Never cited" is listed but nothing cites it.');
  });

  test("timelines: back from the dead, unended lifespans, mapping dates", () => {
    const b = good();
    b.pages[0]!.conditions.push({ status: "active", from: "2001" } as any);
    const r = run(b);
    expect(issues(r)).toContain('major:conditions:"Palace Theater" is "demolished" and then "active" again.');
    const c = good();
    delete (c.pages[0] as any).until;
    c.pages[0]!.from = "2025";
    const r2 = run(c, {}, { now: new Date("2026-06-01") });
    expect(issues(r2).some((x) => x.includes("Is that a mapping date?"))).toBe(true);
    expect(issues(r2)).toContain('minor:lifespan:"Palace Theater" is "demolished" but its lifespan has no `until`.');
  });

  test("research rules: words, domains, source kinds", () => {
    const b = good();
    b.sources[1]!.url = "https://archive.example.org/other";
    const r = run(b, { min_words: 500, require_source_kinds: ["map", "directory"] });
    expect(issues(r)).toContain('major:sources:The sources come from 1 web domain; it needs 2 independent ones.');
    expect(issues(r).some((x) => x.startsWith("major:article:") && x.includes("it needs 500"))).toBe(true);
    expect(issues(r)).toContain("major:sources:No `map` source: the map research pass isn't recorded.");
    expect(issues(r).some((x) => x.includes("No `directory` source"))).toBe(false);
  });

  test("preserve: a rewrite keeps its id, slug and footprint", () => {
    const seed = good();
    Object.assign(seed.pages[0]!, { id: "abc", slug: "palace-theater" });
    const b = structuredClone(seed);
    (b.pages[0] as { slug?: string }).slug = "palace";
    (b.pages[0]!.shapes[0]!.geometry.coordinates[0]![0] as number[])[0] = -87.5;
    const r = checkBundle({ bundle: b, seed, vocabulary: V, rules: { min_words: 50, images: "off", preserve: ["id", "slug", "shapes"] } });
    expect(issues(r)).toContain('major:preserve:"Palace Theater": `slug` changed from "palace-theater" to "palace"; keep it.');
    expect(issues(r).some((x) => x.includes("of its shapes changed"))).toBe(true);
  });

  test("several subjects: rules apply to each", () => {
    const b = good();
    b.pages.push({ name: "Palace Company", kind: "organization", article: { body: "", status: "draft" } } as any);
    expect(run(b).ok).toBe(true); // a supporting page
    const r = run(b, {}, { subjects: ["Palace Theater", "Palace Company"] });
    expect(issues(r)).toContain('major:article:"Palace Company" has no article.');
  });

  test("site links: missing targets suggest the site's pages", () => {
    const b = good();
    b.pages[0]!.article.body += " On [[broadwy]].";
    expect(siteLinkTargets(b)).toEqual(["Broadway", "[[broadwy]]"]);
    const r = run(b, {}, {
      siteLinks: {
        Broadway: { found: false, candidates: [{ name: "Broadway Street", slug: "broadway", kind: "street" }] },
        "[[broadwy]]": { found: false, candidates: [{ name: "Broadway Street", slug: "broadway", kind: "street" }] },
      },
    });
    const f = r.findings.find((x) => x.issue.includes('no page "Broadway"'))!;
    expect(f.suggestion).toContain("Broadway Street (`broadway`, street)");
    expect(issues(r).some((x) => x.includes("[[broadwy]]"))).toBe(true);
  });

  test("real exports from Decaynet NWI", () => {
    for (const f of ["christys-motel-court", "palace-theater", "shooting-of-kevin-hood"]) {
      const r = checkBundle({ bundle: fixture(f), vocabulary: V, rules: { images: "off" } });
      expect(r.findings.filter((x) => x.severity === "blocker")).toEqual([]);
      expect(r.stats.pages).toBe(1);
    }
    // The convention-center export's article cites nothing: a real problem.
    expect(checkBundle({ bundle: fixture("genesis-convention-center"), vocabulary: V, rules: { images: "off" } }).ok).toBe(false);
  });
});

describe("images file", () => {
  test("entries and their problems", () => {
    const doc = parseImageDoc(`## Image 1

![Front, 1930](https://example.org/a.jpg)

**Source URL**: https://example.org/record/a
**Taken Date**: c. 1930
**Description**: The front. Public domain.

## Image 3

![Sanborn sheet](images/sanborn.png)

**Source URL**: images/sanborn.png
`);
    expect(doc.images).toHaveLength(2);
    expect(doc.images[0]!.problems).toEqual([]);
    const p = doc.images[1]!.problems.join(" | ");
    expect(p).toContain("numbered 3, expected 2");
    expect(p).toContain("not a remote http(s) URL");
    expect(p).toContain("looks like a map");
    expect(p).toContain("no **Taken Date**");
  });
});

describe("bundles", () => {
  test("parse, cites and words", () => {
    expect(parseBundleText('{"name":"X"}').bundle!.pages).toHaveLength(1);
    expect(parseBundleText('{"name":"A"}\n{"name":"B"}').bundle!.pages).toHaveLength(2);
    expect(citesIn("a[cite:k|p. 2] b[cite:j]")).toMatchObject([{ key: "k", detail: "p. 2" }, { key: "j" }]);
    expect(wordCount("The **Palace** on [[broadway|Broadway]].[cite:k]\n\n## Decline")).toBe(5);
  });

  test("merging keeps one copy of a source and renames clashing keys", () => {
    const a = { sources: [{ key: "s1", title: "Polk 1925" }], pages: [{ name: "A", article: "x[cite:s1]" }] };
    const b = { sources: [{ key: "s1", title: "Times 1990" }, { key: "p", title: "Polk 1925" }], pages: [{ name: "B", article: "y[cite:s1] z[cite:p]", facts: [{ key: "floors", value: 2, source: "s1" }] }] };
    const { bundle, notes } = mergeBundles([a, b], { site: "Decaynet NWI" });
    expect(bundle.site).toBe("Decaynet NWI");
    expect(bundle.sources!.map((s) => s.key)).toEqual(["s1", "s1-2"]);
    expect((bundle.pages[1]!.article as string)).toBe("y[cite:s1-2] z[cite:s1]");
    expect((bundle.pages[1]!.facts as any)[0].source).toBe("s1-2");
    expect(notes).toHaveLength(1);
  });

  test("delta between revisions", () => {
    const a = good();
    const b = structuredClone(a);
    b.sources.push({ key: "n", title: "Demolition report", kind: "newspaper", url: "https://n.example.com/" });
    b.pages[0]!.conditions.pop();
    const d = bundleDelta(a, b);
    expect(d).toContain('Sources added (1): "Demolition report"');
    expect(d).toContain("conditions +0 −1");
  });

  test("batch items from subject lines and from an export", () => {
    const items = subjectsFromText("# leads\nPalace Theater | building | 791 Broadway | opened 1925\nHotel Gary\n\nKresge | 737 Broadway");
    expect(items.map((i) => i.subject)).toEqual([
      { name: "Palace Theater", kind: "building", address: "791 Broadway", notes: "opened 1925" },
      { name: "Hotel Gary" },
      { name: "Kresge", address: "737 Broadway" },
    ]);
    const exp = JSON.parse(fixture("christys-motel-court"));
    const two = { ...exp, pages: [...exp.pages, { name: "Other", kind: "building", article: "x[cite:825493c9-a494-4aee-bb8a-d787b8cf7159]" }] };
    const drafts = itemsFromBundle(two);
    expect(drafts).toHaveLength(2);
    expect(drafts[0]!.seed!.sources!.length).toBe(3);
    expect(drafts[1]!.seed!.sources!.map((s) => s.key)).toEqual(["825493c9-a494-4aee-bb8a-d787b8cf7159"]);
    expect(drafts[0]!.issue).toContain("Keep its `id`, `slug`, footprint geometry exactly");
  });
});

describe("vocabulary and geometry", () => {
  test("a site's /api/vocabulary replaces the built-in tables it has", () => {
    const v = fromDecaynet({ kinds: [{ id: "building", label: "Structure" }], conditions: [{ id: "gone", label: "Gone", is_extant: false }] }, "https://site.example");
    expect(v.kinds).toEqual([{ id: "building", label: "Structure", geometry: undefined, start: "Built", end: "Demolished" }]);
    expect(v.conditions[0]).toMatchObject({ id: "gone", extant: false });
    expect(v.facts.length).toBe(DEFAULT_VOCABULARY.facts.length);
    expect(lookup(v.kinds, "structure")?.entry.id).toBe("building");
  });

  test("centre, area, distance, bearing", () => {
    const sq = { type: "Polygon", coordinates: [[[0, 0], [0.001, 0], [0.001, 0.001], [0, 0.001], [0, 0]]] };
    const c = centerOf([sq])!;
    expect(c[0]).toBeCloseTo(0.0005, 6);
    expect(areaOf(sq)).toBeGreaterThan(12_000);
    expect(areaOf(sq)).toBeLessThan(12_500);
    expect(distanceTo(c, sq)).toBe(0);
    expect(distanceTo([0.0005, 0.002], { type: "LineString", coordinates: [[0, 0.001], [0.001, 0.001]] })).toBeCloseTo(111, 0);
    expect(bearing([0, 0], [0, 1])).toBe("N");
    expect(bearing([0, 0], [1, -1])).toBe("SE");
  });
});
