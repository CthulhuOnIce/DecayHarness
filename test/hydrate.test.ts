import { describe, expect, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { NoBackend } from "../src/backends/none";
import { MockBackend } from "../src/backends/mock";
import { type Bundle, conditionsOf, factsOf, namesOf, addressesOf, articleOf } from "../src/core/bundle";
import { composeArticle, datePhrase } from "../src/core/compose";
import { applyHydration, expandTemplate, flatVars, namesSubject, resolveFill } from "../src/core/hydrate";
import { loadPipeline } from "../src/core/yamlio";
import { addImages, atAddress, atPoint, autoHydration, pickItems, sameAddress, withVocabulary } from "../src/engine/hydrate";
import { DEFAULT_VOCABULARY } from "../src/core/vocabulary";
import { PALACE, fakeWeb } from "./fake-web";
import { setup, until } from "./helpers";

const bundleOf = (dir: string) => JSON.parse(readFileSync(join(dir, "bundle.json"), "utf8")) as Bundle;

describe("filling in a page", () => {
  test("templates: dotted names, alternatives, lists", () => {
    const vars = flatVars({ subject: { name: "Palace" }, data: { architect: ["John Eberson", "Someone"] } });
    const get = (k: string) => vars[k];
    expect(expandTemplate("${subject.name} by ${data.architect.0}", get)).toBe("Palace by John Eberson");
    expect(expandTemplate("${data.architect}", get)).toBe("John Eberson; Someone");
    expect(expandTemplate('${missing|subject.name}', get)).toBe("Palace");
    expect(expandTemplate('${missing|"unknown"}', get)).toBe("unknown");
    expect(expandTemplate("${missing}", get)).toBe("");
  });

  test("rows missing their main field are dropped; values only fill what's empty unless overwriting; sources cited once", () => {
    const h = resolveFill(
      { set: { from: "${built}", until: "${gone}" }, facts: { floors: "${floors}", architect: "${nobody}" }, conditions: [{ status: "demolished", from: "${gone}" }, "closed"], names: ["${old}"] },
      (k) => ({ built: "1925", floors: "3", old: "Palace Theatre" })[k],
      { key: "Survey", title: "Survey", kind: "website", url: "https://x.example/1" },
    );
    expect(h.set).toEqual({ from: "1925" });
    expect(h.facts).toEqual([{ key: "floors", value: 3 }]);
    expect(h.conditions).toEqual([{ status: "demolished" }, { status: "closed" }]);
    const seed = { pages: [{ name: "Palace Theater", from: "1924", conditions: [{ status: "closed", from: "1972" }] }] };
    const r = applyHydration(seed, 0, h);
    const p = r.bundle.pages[0]!;
    expect(p.from).toBe("1924");
    expect(factsOf(p)).toEqual([{ key: "floors", value: 3, source: "survey" }]);
    expect(conditionsOf(p).map((c) => c.status)).toEqual(["closed", "demolished"]);
    expect(namesOf(p)).toEqual([{ name: "Palace Theatre", source: "survey" }]);
    expect(r.bundle.sources).toEqual([{ key: "survey", title: "Survey", kind: "website", url: "https://x.example/1" }]);
    // Again: nothing new, the source not added twice.
    const again = applyHydration(r.bundle, 0, h);
    expect(again.changes).toEqual([]);
    expect(again.bundle.sources).toHaveLength(1);
    // Overwriting replaces fields and facts.
    const over = applyHydration(r.bundle, 0, { ...h, set: { from: "1925" }, facts: [{ key: "floors", value: 4 }] }, { overwrite: true });
    expect(over.bundle.pages[0]!.from).toBe("1925");
    expect(factsOf(over.bundle.pages[0]!)).toEqual([{ key: "floors", value: 4, source: "survey" }]);
  });

  test("which results are about the subject", () => {
    const items = [
      { title: "Gary Trust and Savings Bank", distance: 5 },
      { title: "Palace Theatre", distance: 80 },
      { title: "784 BROADWAY", data: { address: "784 BROADWAY" }, distance: 40 },
      { title: "765-95 BROADWAY", data: { address: "765-95 BROADWAY" }, distance: 50 },
    ];
    const subject = { name: "Palace Theater", address: "791 Broadway" };
    expect(namesSubject("Palace Theatre (SHAARD 1)", "The Palace Theater")).toBe(true);
    expect(namesSubject("Palace Hotel", "Palace Theater")).toBe(false);
    expect(pickItems(items, { pick: "best", within: 30 }, subject)[0]!.title).toBe("Palace Theatre");
    expect(pickItems(items.slice(2), { pick: "best", within: 30 }, subject)[0]!.title).toBe("765-95 BROADWAY");
    // The nearest only if it isn't named as something else.
    expect(pickItems(items.slice(0, 1), { pick: "best", within: 30 }, { name: "Nowhere" })).toEqual([]);
    expect(pickItems([{ title: "800 Broadway", distance: 5 }], { pick: "best", within: 30 }, { name: "Nowhere" })[0]!.title).toBe("800 Broadway");
    expect(pickItems([{ title: "800 Broadway", distance: 5 }], { pick: "best", within: 3 }, { name: "Nowhere" })).toEqual([]);
    expect(sameAddress("765-95 BROADWAY", "791 Broadway")).toBe(true);
    expect(sameAddress("784 BROADWAY", "791 Broadway")).toBe(false);
  });

  test("a parcel covering part of an address range is the subject's; the one next door isn't, however near", () => {
    expect(sameAddress("900-14 BROADWAY", "900-910 Broadway, Gary, IN")).toBe(true);
    expect(sameAddress("906-10 Bway", "900-910 Broadway")).toBe(true);
    expect(sameAddress("916 BROADWAY", "900-910 Broadway")).toBe(false);
    expect(sameAddress("903 BROADWAY", "900-910 Broadway")).toBe(false); // across the street
    expect(sameAddress("902 W 5TH AVE", "900-910 Broadway")).toBe(false);
    expect(sameAddress("791 Bway", "765-95 Broadway")).toBe(true);
    const parcels = [
      { title: "Lake County parcel 2, 916 BROADWAY", data: { address: "916 BROADWAY" }, distance: 0 },
      { title: "Lake County parcel 1, 900-04 BROADWAY", data: { address: "900-04 BROADWAY" }, distance: 20 },
      { title: "Lake County parcel 3, 906-10 BROADWAY", data: { address: "906-10 BROADWAY" }, distance: 25 },
    ];
    const subject = { name: "900-910 Broadway", address: "900-910 Broadway, Gary, IN" };
    expect(pickItems(parcels, { pick: "best", within: 30 }, subject)[0]!.data!.address).toBe("900-04 BROADWAY");
    expect(atAddress(parcels, [subject.address])["at.data.address"]).toEqual(["900-04 BROADWAY", "906-10 BROADWAY"]);
    expect(atAddress(parcels, ["1200 Broadway"])["at.data.address"]).toBeUndefined();
    // The parcel the point falls on is kept as well: it's where the address was placed.
    expect(atPoint(parcels)["here.data.address"]).toEqual(["916 BROADWAY"]);
  });

  test("a source's own reading, limited to the site's vocabulary; photographs once each", () => {
    const h = autoHydration("wikidata", { title: "Palace Theater", data: { id: "Q1", "official opening": "1925", "official closure": "1972", architect: ["John Eberson"], "street address": "791 Broadway" } }, "building");
    expect(h.set).toEqual({ from: "1925" });
    expect(h.conditions).toEqual([{ status: "closed", from: "1972" }]);
    expect(h.facts).toEqual([{ key: "architect", value: "John Eberson" }, { key: "wikidata", value: "Q1" }]);
    const v = { ...DEFAULT_VOCABULARY, conditions: DEFAULT_VOCABULARY.conditions.filter((c) => c.id !== "closed") };
    expect(withVocabulary(h, v).conditions).toEqual([]);
    const photo = { title: "File:Palace.jpg", image: "https://img/p.jpg", url: "https://c/p", date: "2008", license: "CC BY-SA 3.0", author: "A" };
    const once = addImages("", [photo, { title: "Nope", image: "https://img/n.jpg", license: "link and cite only" }], 3);
    expect(once.added).toBe(1);
    expect(once.images).toContain("## Image 1\n\n![File:Palace.jpg, 2008](https://img/p.jpg)");
    expect(addImages(once.images, [photo], 3).added).toBe(0);
  });

  test("a skeleton article from the details, each sentence cited", () => {
    const page = {
      name: "Palace Theater",
      kind: "building",
      from: "1925",
      until: "",
      names: [{ name: "Palace Theatre", type: "historic", source: "shaard" }],
      addresses: [{ raw: "791 Broadway", source: "parcel" }],
      conditions: [
        { status: "operating", from: "1925", source: "wd" },
        { status: "closed", from: "1972", source: "wd" },
      ],
      facts: [{ key: "architect", value: "John Eberson", source: "wd" }],
      links: [{ predicate: "located_on", target: "Broadway" }],
    };
    const c = composeArticle(page, { region: "Gary, Indiana", provenance: { from: "wd" } });
    expect(c.body).toStartWith("**Palace Theater** is a building at 791 Broadway in Gary.[cite:parcel] It was built in 1925.[cite:wd] It has also been known as Palace Theatre.[cite:shaard]");
    expect(c.body).toContain("## History");
    expect(c.body).toContain("From 1925 it was operating.[cite:wd] From 1972 it was closed.[cite:wd]");
    expect(c.body).toContain("Its architect is recorded as John Eberson.[cite:wd]");
    expect(c.body).toContain("It is on Broadway.");
    expect(c.summary).toBe("Building at 791 Broadway in Gary, built in 1925.");
    // A heading with nothing under it goes.
    expect(composeArticle({ name: "X", kind: "building" }).body).toBe("**X** is a building.");
    expect(composeArticle(page, { template: "${lead}\n\n## Notes\n\n${notes}", vars: (k) => (k === "notes" ? "Hand-written." : undefined) }).body).toContain("## Notes\n\nHand-written.");
    expect(datePhrase("1920s")).toBe("in the 1920s");
    expect(datePhrase("1925-05-12")).toBe("on May 12, 1925");
  });
});

describe("pipelines without agents", () => {
  test("skeleton: lookups fill the page in and compose writes the article, with no backend at all", async () => {
    const web = fakeWeb();
    const yaml = readFileSync(join(import.meta.dir, "..", "pipelines", "skeleton.yaml"), "utf8");
    expect(loadPipeline(yaml).diagnostics).toEqual([]);
    const { engine, store } = await setup({ p: yaml }, new NoBackend(), { fetch: web.fetchFn });
    engine.settings.update({ region: "Gary, Indiana" });
    const run = await engine.createRun({
      pipelineId: "p",
      title: "Palace Theater",
      issue: "",
      subjects: [{ name: "Palace Theater", kind: "building", address: "791 Broadway" }],
      seed: { pages: [{ name: "Palace Theater", shapes: [{ role: "footprint", geometry: { type: "Point", coordinates: [PALACE.lon, PALACE.lat] } }] }] },
    });
    const done = await until(engine, run.id, "succeeded", "failed", "waiting");
    const log = store.log(run.id);
    expect(done.status, log.map((e) => `${e.kind} ${e.stage}: ${e.body.slice(0, 300)}`).join("\n")).toBe("succeeded");
    const b = bundleOf(done.workspace);
    const p = b.pages[0]!;
    expect(p.kind).toBe("building");
    expect(p.from).toBe("1925");
    const src = (title: RegExp) => b.sources!.find((s) => title.test(String(s.title)))!.key;
    expect(namesOf(p)).toContainEqual({ name: "Palace Theatre", type: "historic", source: src(/Palace Theatre/) });
    expect(conditionsOf(p)).toContainEqual({ status: "closed", from: "1972", source: src(/^Palace Theater \(/) });
    expect(factsOf(p)).toContainEqual({ key: "architect", value: "John Eberson", source: src(/^Palace Theater \(/) });
    expect(factsOf(p).find((f) => f.key === "parcel_number")?.value).toBe("45-08-03-351-007.000-004");
    expect(addressesOf(p).map((a) => a.raw)).toContain("791 Broadway");
    const art = articleOf(p);
    expect(art.status).toBe("stub");
    expect(art.body).toStartWith("**Palace Theater** is a building at 791 Broadway in Gary.");
    expect(art.body).toContain(`It was built in 1925.[cite:${src(/^Palace Theater \(/)}]`);
    expect(p.summary).toBe("Building at 791 Broadway in Gary, built in 1925.");
    expect(readFileSync(join(done.workspace, "images.md"), "utf8")).toContain("https://upload.wikimedia.org/thumb/palace.jpg");
    expect(log.filter((e) => e.kind === "fill").length).toBeGreaterThanOrEqual(4);
    expect(log.find((e) => e.kind === "compose")!.outcome).toBe("written");
    expect(store.revisions(run.id).length).toBeGreaterThanOrEqual(3);
    // Later stages see what earlier ones found.
    expect(done.meta?.values?.["palace theater"]?.wikidata?.["data.architect"]).toBe("John Eberson");
  });

  test("save output as fact; templates from earlier stages; compose leaves a changed article alone", async () => {
    const yaml = `name: Facts
stages:
  measure:
    type: command
    run: "echo '{\\"floors\\": 3, \\"owner\\": {\\"name\\": \\"Gary Land Co\\"}}'"
    save:
      parse: json
      facts: { floors: "\${json.floors}" }
      links: [{ predicate: owned_by, target: "\${json.owner.name}" }]
      source: { title: Assessor's card, kind: record }
    on: { pass: grep, fail: done }
  grep:
    type: command
    run: "echo 'Opened May 12, 1925 to crowds'"
    save:
      match: "Opened (.+?) to"
      set: { from: "\${match.1}" }
    on: { pass: tag, fail: done }
  tag:
    type: fill
    tags: ["\${measure.json.floors}-storey"]
    facts: [{ key: use, value: "theater", from: "\${grep.match.1}" }]
    on: { done: write, unchanged: write }
  write:
    type: compose
    on: { written: again, unchanged: again }
  again:
    type: compose
    on: { written: done, unchanged: done }
  done: { type: end }
`;
    expect(loadPipeline(yaml).diagnostics).toEqual([]);
    const { engine, store } = await setup({ p: yaml }, new NoBackend());
    const run = await engine.createRun({ pipelineId: "p", title: "Palace Theater", issue: "", subjects: [{ name: "Palace Theater", kind: "building" }] });
    const done = await until(engine, run.id, "succeeded", "failed");
    expect(done.status).toBe("succeeded");
    expect(store.visits(run.id).map((v) => `${v.stage}:${v.outcome}`)).toEqual(["measure:pass", "grep:pass", "tag:done", "write:written", "again:unchanged"]);
    const b = bundleOf(done.workspace);
    const p = b.pages[0]!;
    expect(factsOf(p)).toEqual([
      { key: "floors", value: 3, source: "assessor-s-card" },
      { key: "use", value: "theater", from: "May 12, 1925" },
    ]);
    expect(p.links).toEqual([{ predicate: "owned_by", target: "Gary Land Co", source: "assessor-s-card" }]);
    expect(p.from).toBe("May 12, 1925");
    expect(p.tags).toEqual(["3-storey"]);
    expect(articleOf(p).body).toContain("on May 12, 1925");

    // Someone edits the article: a compose stage set to "composed" leaves it alone.
    p.article = { body: "Hand-written.", status: "stub" };
    writeFileSync(join(done.workspace, "bundle.json"), JSON.stringify(b));
    const second = await engine.createRun({ pipelineId: "p", title: "Palace Theater 2", issue: "", subjects: [{ name: "Palace Theater", kind: "building" }], seed: b });
    const d2 = await until(engine, second.id, "succeeded", "failed");
    expect(store.visits(second.id).find((v) => v.stage === "write")!.outcome).toBe("unchanged");
    expect(articleOf(bundleOf(d2.workspace).pages[0]!).body).toBe("Hand-written.");
  });

  test("an agent stage with no backend fails the run, saying why", async () => {
    const yaml = "name: A\nstages:\n  w: { type: agent, role: worker, prompt: Write., on: { submitted: done } }\n  done: { type: end }\n";
    const { engine, store } = await setup({ p: yaml }, new NoBackend());
    const run = await engine.createRun({ pipelineId: "p", title: "X", issue: "" });
    const done = await until(engine, run.id, "failed", "succeeded");
    expect(done.status).toBe("failed");
    expect(JSON.stringify(store.log(run.id))).toContain("--backend none");
  });

  test("the mock backend is unaffected by stages that save", async () => {
    const yaml = "name: A\nstages:\n  c: { type: command, run: 'echo 42', save: { facts: { floors: '${output}' } }, on: { pass: done, fail: done } }\n  done: { type: end }\n";
    const { engine } = await setup({ p: yaml }, new MockBackend());
    const run = await engine.createRun({ pipelineId: "p", title: "X", issue: "" });
    const done = await until(engine, run.id, "succeeded", "failed");
    expect(factsOf(bundleOf(done.workspace).pages[0]!)).toEqual([{ key: "floors", value: 42 }]);
  });
});
