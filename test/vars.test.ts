import { describe, expect, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { NoBackend } from "../src/backends/none";
import { type Bundle, addressesOf, factsOf, namesOf } from "../src/core/bundle";
import { applyHydration, expandTemplate, expandValues, handEditedFields, resolveFill } from "../src/core/hydrate";
import { addressVariants, applyFilters, businessVariants, directoryAddress, guessShape, houseNumbers, matchName, parsePerson, personVariants, shortForms } from "../src/core/names";
import { applyVars } from "../src/core/vars";
import { loadPipeline } from "../src/core/yamlio";
import { fakeWeb } from "./fake-web";
import { setup, until } from "./helpers";

const bundleOf = (dir: string) => JSON.parse(readFileSync(join(dir, "bundle.json"), "utf8")) as Bundle;

describe("names the way records print them", () => {
  test("people: every order and abbreviation", () => {
    expect(parsePerson("Smith, Wm. H.")).toEqual({ given: ["William", "H"], surname: "Smith" });
    expect(parsePerson("Mrs. Mary Smith Jr.")).toEqual({ given: ["Mary"], surname: "Smith", suffix: "Jr", honorific: "Mrs" });
    expect(parsePerson("Smith Jno A", "last_first")).toEqual({ given: ["John", "A"], surname: "Smith" });
    expect(personVariants("John A. Smith")).toEqual(["John A. Smith", "John Smith", "Smith John A", "Smith John", "Smith, John A.", "J. A. Smith", "J. Smith", "Smith Jno A"]);
  });

  test("businesses and addresses", () => {
    expect(businessVariants("The Palace Theater Co.")).toEqual(["The Palace Theater Co.", "Palace Theater", "Palace Theatre"]);
    expect(businessVariants("Ridgely's Drug Store Inc")).toContain("Ridgelys Drug Store");
    expect(addressVariants("404 W. 5th Avenue")).toContain("404 West Fifth Avenue");
    expect(directoryAddress("600 Broadway")).toEqual(["600 Bway"]);
    expect(directoryAddress("404 W. 5th Avenue")).toEqual(["404 W 5th av", "404 W Fifth av"]);
    expect(houseNumbers("404-18")).toEqual([404, 406, 408, 410, 412, 414, 416, 418]);
    expect(guessShape("791 Broadway")).toBe("address");
    expect(guessShape("Palace Theater")).toBe("business");
    expect(guessShape("John A. Smith")).toBe("person");
  });

  test("matching a line of a directory, in whatever form it's printed", () => {
    expect(matchName("John A. Smith", "Smith Jno A (Mary) clk h 512 Bway").score).toBe(1);
    expect(matchName("John A. Smith", "J. A. Smith of Gary").score).toBeGreaterThan(0.8);
    expect(matchName("John A. Smith", "Smith Wm H lab h 12 Main").score).toBeLessThan(0.5);
    expect(matchName("John A. Smith", "Jones John A").score).toBe(0);
    expect(matchName("600 Broadway", "Ridgely's Drug Store Inc, 600 Bway, Gary-2-6248").score).toBe(1);
    expect(matchName("410 W. 5th Avenue", "Gary Land Co 404-18 w 5th av").score).toBe(1);
    expect(matchName("420 W. 5th Avenue", "Gary Land Co 404-18 w 5th av").score).toBeLessThan(0.5);
    expect(matchName("Palace Theatre", "PALACE THEATER 791 Bway").score).toBe(1);
  });

  test("filters in templates, chained; a single placeholder gives a list", () => {
    const vars = (k: string) => ({ "subject.name": "John A. Smith", names: ["Palace Theater", "Palace Theatre"], addr: "600 Broadway", "data.naip:year": "2012" })[k];
    expect(expandTemplate("${subject.name:last_first}", vars)).toBe("Smith John A");
    expect(expandTemplate("${subject.name:directory:quote}", vars)).toBe('"Smith Jno A"');
    expect(expandTemplate("${addr:directory} in ${names:first}", vars)).toBe("600 Bway in Palace Theater");
    expect(expandValues("${names}", vars)).toEqual(["Palace Theater", "Palace Theatre"]);
    expect(expandValues("${subject.name:initials}", vars)).toEqual(["J. A. Smith"]);
    // A name with a colon that isn't a filter is still a name.
    expect(expandTemplate("${data.naip:year}", vars)).toBe("2012");
    expect(() => applyFilters(["x"], ["nope"])).toThrow("unknown filter");
  });

  test("a row per value of a list", () => {
    const h = resolveFill({ names: ["${names}"], addresses: [{ raw: "${addresses}", from: "1950" }], tags: ["${tags}"] }, (k) => ({ names: ["A", "B"], addresses: ["1 Main", "3 Main"], tags: ["x", "y"] })[k]);
    expect(h.names).toEqual([{ name: "A" }, { name: "B" }]);
    expect(h.addresses).toEqual([{ raw: "1 Main", from: "1950" }, { raw: "3 Main", from: "1950" }]);
    expect(h.tags).toEqual(["x", "y"]);
  });
});

describe("run variables", () => {
  test("set, add, remove, unique, sort, max; each operation sees the ones before it", () => {
    const vars = (k: string) => ({ "subject.name": "John A. Smith", "shaard.all.title": ["SMITH HOUSE", "Smith House", "Garage"] })[k];
    const r = applyVars(
      { terms: ["old"] },
      {
        names: "${shaard.all.title}",
        terms: { add: ["${subject.name:last_first}", "${names}"], remove: "Garage" },
        sorted: { set: "${terms}", sort: true, max: 2 },
        gone: { clear: true },
      },
      vars,
    );
    expect(r.scope.names).toEqual(["SMITH HOUSE", "Garage"]);
    expect(r.scope.terms).toEqual(["old", "Smith John A", "SMITH HOUSE"]);
    expect(r.scope.sorted).toEqual(["old", "SMITH HOUSE"]);
    expect(r.scope.gone).toEqual([]);
    expect(r.changes[0]).toContain("`names` (2)");
  });

  test("hand-set fields are never overwritten", () => {
    const before = { pages: [{ name: "Palace", summary: "", facts: [{ key: "floors", value: 3 }] }] };
    const after = { pages: [{ name: "Palace", summary: "Mine.", facts: [{ key: "floors", value: 4 }] }] };
    expect(handEditedFields(before, after)).toEqual({ palace: ["summary", "fact:floors"] });
    const r = applyHydration(after, 0, { set: { summary: "Theirs." }, names: [], conditions: [], addresses: [], facts: [{ key: "floors", value: 5 }], links: [], tags: [] }, { overwrite: true, protect: ["summary", "fact:floors"] });
    expect(r.changes).toEqual([]);
  });

  test("a pipeline builds search terms, runs a lookup once per term, keeps results out of the conversation, and a person uses one", async () => {
    const web = fakeWeb();
    const yaml = `name: Terms
stages:
  names:
    type: vars
    set:
      search_terms:
        add: ["\${subject.name:variants}", "\${subject.address:directory}"]
        max: 4
      nothing: []
    if_empty: search_terms
    on: { done: archive, empty: done }
  archive:
    type: lookup
    source: internet_archive
    args: { q: "\${term:quote}" }
    for_each: search_terms
    vars:
      found_titles: { add: "\${all.title}" }
    on: { found: script, empty: done, error: done }
  script:
    type: command
    run: |
      printf '{"years": ["1925", "1930"], "seen": "%s"}' "\${found_titles}"
    vars:
      years: "\${json.years}"
      seen: "\${json.seen}"
    on: { pass: done, fail: done }
  done: { type: end }
`;
    expect(loadPipeline(yaml).diagnostics).toEqual([]);
    const { engine, store } = await setup({ p: yaml }, new NoBackend(), { fetch: web.fetchFn });
    const run = await engine.createRun({ pipelineId: "p", title: "John A. Smith", issue: "", subjects: [{ name: "John A. Smith", kind: "person", address: "600 Broadway" }] });
    const done = await until(engine, run.id, "succeeded", "failed");
    const log = store.log(run.id);
    expect(done.status, log.map((e) => `${e.kind} ${e.stage}: ${e.body.slice(0, 300)}`).join("\n")).toBe("succeeded");
    const vars = engine.runVariables(run.id)[""]!;
    expect(vars.search_terms).toEqual(["John A. Smith", "John Smith", "Smith John A", "Smith John"]);
    expect(vars.found_titles).toEqual(["Polk's Gary City Directory"]);
    expect(vars.years).toEqual(["1925", "1930"]);
    expect(vars.seen).toEqual(["Polk's Gary City Directory"]);
    // Four lookups, each term quoted.
    const asked = web.calls.filter((c) => c.url.includes("archive.org")).map((c) => new URL(c.url).searchParams.get("q"));
    expect(asked).toHaveLength(4);
    expect(asked[2]).toContain('"Smith John A"');
    // No agents: the conversation gets a line, the results go to the Research tab, once, with every term that found them.
    const entry = log.find((e) => e.kind === "lookup")!;
    expect(entry.body).toStartWith("1 result for 4 values of `search_terms`");
    expect(entry.body.length).toBeLessThan(400);
    const hits = engine.research(run.id);
    expect(hits).toHaveLength(1);
    expect(hits[0]!.terms).toEqual(["John A. Smith", "John Smith", "Smith John A", "Smith John"]);
    expect(log.filter((e) => e.kind === "vars").length).toBe(3);

    // A person cites it, adds it as a name, dismisses it.
    const c = engine.researchAction(run.id, hits[0]!.id, "cite");
    expect(c.cite).toBe("[cite:polk-s-gary-city-directory]");
    expect(bundleOf(done.workspace).sources!.map((s) => s.title)).toContain("Polk's Gary City Directory");
    engine.researchAction(run.id, hits[0]!.id, "address", { value: "600 Bway", from: "1925" });
    expect(addressesOf(bundleOf(done.workspace).pages[0]!)).toContainEqual({ raw: "600 Bway", from: "1925", source: "polk-s-gary-city-directory" });
    engine.researchAction(run.id, hits[0]!.id, "dismiss");
    expect(engine.research(run.id)[0]!.dismissed).toBe(true);
    expect(engine.research(run.id)[0]!.cited).toBe("polk-s-gary-city-directory");

    // Set by hand: later stages would see it.
    engine.setRunVariables(run.id, "", { search_terms: ["Smith J A"], nothing: null });
    expect(engine.runVariables(run.id)[""]!.search_terms).toEqual(["Smith J A"]);
    expect("nothing" in engine.runVariables(run.id)[""]!).toBe(false);
  });

  test("with agents in the pipeline, lookups still report in full; a fill never replaces what a person set", async () => {
    const yaml = `name: Fill
stages:
  first:
    type: fill
    set: { summary: "From the fill." }
    facts: { floors: "2" }
    on: { done: done, unchanged: done }
  done: { type: end }
`;
    const { engine } = await setup({ p: yaml }, new NoBackend());
    const run = await engine.createRun({ pipelineId: "p", title: "Palace", issue: "", subjects: [{ name: "Palace", kind: "building" }] });
    const done = await until(engine, run.id, "succeeded", "failed");
    const b = bundleOf(done.workspace);
    b.pages[0]!.summary = "Mine.";
    engine.saveArticle(run.id, { bundle: JSON.stringify(b) });
    expect(engine.store.getRun(run.id)!.meta?.handEdited).toEqual({ palace: ["summary"] });
    const again = applyHydration(bundleOf(done.workspace), 0, { set: { summary: "Theirs" }, names: [], conditions: [], addresses: [], facts: [], links: [], tags: [] }, { overwrite: true, protect: engine.store.getRun(run.id)!.meta?.handEdited?.palace });
    expect(again.changes).toEqual([]);
    expect(factsOf(bundleOf(done.workspace).pages[0]!)).toEqual([{ key: "floors", value: 2 }]);
    expect(namesOf(bundleOf(done.workspace).pages[0]!)).toEqual([]);
    writeFileSync(join(done.workspace, "x"), "");
  });
});

test("the editor's text form for vars round-trips", async () => {
  const { textToVars, varsToText } = await import("../web/src/lib/vars-text");
  const t = "names = ${subject.name:person_variants}\nnames += ${parcels.all.owner}\nnames -= Unknown\nterms = a\nterms = b\nterms: sort, max 25\nx = []\nx += y";
  const { block, errors } = textToVars(t);
  expect(errors).toEqual([]);
  expect(block).toEqual({
    names: { set: "${subject.name:person_variants}", add: "${parcels.all.owner}", remove: "Unknown" },
    terms: { set: ["a", "b"], sort: true, max: 25 },
    x: { clear: true, add: "y" },
  });
  expect(textToVars(varsToText(block)).block).toEqual(block);
  expect(textToVars("not a line").errors).toHaveLength(1);
});

test("the shorter names a business went by, and only for a business", () => {
  expect(shortForms("Sears, Roebuck & Co.")).toEqual(["Sears Roebuck", "Sears"]);
  expect(shortForms("Palace Theater")).toEqual(["Palace"]);
  expect(shortForms("First Methodist Episcopal Church of Gary")).toEqual(["First Methodist Episcopal Church", "First Methodist Episcopal"]);
  expect(shortForms("Indiana Harbor Belt Railroad")).toEqual(["Indiana Harbor Belt", "Indiana Harbor"]); // never "Indiana" alone
  expect(shortForms("John A. Smith")).toEqual([]);
  expect(shortForms("900-910 Broadway")).toEqual([]);
  expect(applyFilters(["Sears, Roebuck & Co.", "John A. Smith"], ["short"])).toEqual(["Sears Roebuck", "Sears"]);
});

test("address ranges: each number on its side of the street, one address without the town, and only the ranges", () => {
  expect(applyFilters(["900-910 Broadway, Gary, IN"], ["expand"])).toEqual(["900 Broadway", "902 Broadway", "904 Broadway", "906 Broadway", "908 Broadway", "910 Broadway"]);
  expect(applyFilters(["908-12 Bway"], ["expand"])).toEqual(["908 Broadway", "910 Broadway", "912 Broadway"]);
  expect(applyFilters(["791 Broadway, Gary, IN"], ["expand"])).toEqual(["791 Broadway"]);
  expect(applyFilters(["906 Bway", "908-12 Bway", "Gary Drug Co"], ["ranges"])).toEqual(["908-12 Bway"]);
});
