// Nothing gathered is thrown away from the Research tab; searches, variables and plans keep sensible sizes.
import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { NoBackend } from "../src/backends/none";
import { houseNumbers } from "../src/core/names";
import { Pipeline } from "../src/core/schema";
import { applyVars } from "../src/core/vars";
import { parsePlanSteps, parseSteps } from "../src/engine/engine";
import { addResearch, readResearch, relevance, RESEARCH_FILE } from "../src/engine/research";
import { allPages } from "../src/engine/sources/util";
import { fakeWeb } from "./fake-web";
import { setup, tempDir, until } from "./helpers";
import { garyEditions } from "./polkadot-fixture";

const item = (title: string, text = "") => ({ title, text, url: `https://example.org/${encodeURIComponent(title)}` }) as never;

test("a run keeps every result: 40 subjects of 100 results each", () => {
  const ws = tempDir();
  for (let s = 0; s < 40; s++)
    addResearch(ws, {
      stage: { id: "research", title: "Research" },
      source: "loc_newspapers",
      sourceTitle: "Chronicling America",
      subject: `Subject ${s}`,
      items: Array.from({ length: 100 }, (_, i) => ({ item: item(`Subject ${s}, page ${i}`), terms: [`"Subject ${s}"`] })),
      about: { names: [`Subject ${s}`], addresses: [] },
    });
  const hits = readResearch(ws);
  expect(hits).toHaveLength(4000);
  // The first subject researched is still all there.
  expect(hits.filter((h) => h.subject === "Subject 0")).toHaveLength(100);
});

test("a result is scored on all its text, against every name", () => {
  const far = relevance(item("Gary Evening Post, 1921", `${"lorem ipsum dolor ".repeat(2000)} the Palace Theater opened`), { names: ["Palace Theater"], addresses: [] });
  expect(far.score).toBeGreaterThan(0);
  const names = Array.from({ length: 19 }, (_, i) => `Nobody Number${i}`).concat("Gary Land Company");
  expect(relevance(item("Gary Land Company office"), { names, addresses: [] }).score).toBeGreaterThan(0);
});

test("a range gives the house numbers on its side; one too long to be a building's gives its first", () => {
  expect(houseNumbers("900-14")).toEqual([900, 902, 904, 906, 908, 910, 912, 914]);
  expect(houseNumbers("900-1010")).toEqual([900]);
});

test("a source is paged to the end with limit all, one page otherwise", async () => {
  const pages = [Array.from({ length: 100 }, (_, i) => i), Array.from({ length: 100 }, (_, i) => 100 + i), [200, 201, 202]];
  const fetch = async (page: number) => ({ items: pages[page] ?? [], more: page < pages.length - 1 });
  const all = await allPages(Infinity, 100, fetch);
  expect(all.items).toHaveLength(203);
  expect(all.pages).toBe(3);
  const some = await allPages(8, 100, async (page, size) => ({ items: pages[page]!.slice(0, size), more: true }));
  expect(some.items).toHaveLength(8);
  expect(some.pages).toBe(1);
});

test("a variable keeps 1,000 values of 2,000 characters at most (it goes into prompts)", () => {
  const many = Array.from({ length: 1500 }, (_, i) => `value ${i}`);
  const { scope } = applyVars({}, { terms: { set: ["x".repeat(10_000), ...many] } }, () => []);
  expect(scope.terms).toHaveLength(1000);
  expect(scope.terms![0]).toHaveLength(2000);
});

test("a plan has 50 steps at most; a loop takes 30 fix items and for_each 25 values unless told otherwise", () => {
  const sixty = Array.from({ length: 60 }, (_, i) => `Article ${i + 1}`);
  expect(parseSteps(JSON.stringify(sixty))).toHaveLength(50);
  expect(parsePlanSteps(JSON.stringify(sixty), []).steps).toHaveLength(50);
  const p = Pipeline.parse({
    name: "x",
    stages: {
      each: { type: "loop", items: "subjects", on: { next: "write", done: "look" } },
      write: { type: "agent", prompt: "write", on: { done: "each" } },
      look: { type: "lookup", source: "corpus", for_each: "terms", args: { q: "${term}" } },
    },
  });
  expect((p.stages.each as { max_items?: number }).max_items).toBe(30);
  expect((p.stages.look as { for_each?: { max?: number } }).for_each?.max).toBe(25);
});

test("Look it all up again brings back a run's lost results without touching the article", async () => {
  const web = fakeWeb();
  const PACK = readFileSync(join(import.meta.dir, "../pipelines/research-pack.yaml"), "utf8");
  const { engine } = await setup({ p: PACK }, new NoBackend(), { fetch: web.fetchFn });
  const dir = mkdtempSync(join(tmpdir(), "polkadot-"));
  garyEditions(dir);
  engine.corpus.link(dir, "gary-directories");
  const run = await engine.createRun({
    pipelineId: "p",
    title: "Broadway",
    issue: "",
    subjects: [
      { name: "Palace Theater", kind: "building", address: "791 Broadway, Gary, IN" },
      { name: "John A. Smith", kind: "person" },
    ],
  });
  const waiting = await until(engine, run.id, "waiting", "failed", "succeeded");
  expect(waiting.status).toBe("waiting");
  const before = engine.research(run.id);
  expect(before.length).toBeGreaterThan(0);
  const files = () => Object.fromEntries(readdirSync(waiting.workspace!).filter((f) => !/^(research\.json|RESEARCH\.md)$/.test(f) && /\.(json|md)$/.test(f)).map((f) => [f, readFileSync(join(waiting.workspace!, f), "utf8")]));
  const article = files();
  const revisions = engine.store.revisions(run.id).length;
  expect(revisions).toBeGreaterThan(0);

  // The results were lost (as the old 3,000-result limit lost them).
  writeFileSync(join(waiting.workspace!, RESEARCH_FILE), "[]");
  expect(engine.research(run.id)).toHaveLength(0);

  expect(engine.researchAgain(run.id).subjects).toBe(2);
  const deadline = Date.now() + 15_000;
  while (engine.researchAgainJobs.get(run.id)?.state === "working" && Date.now() < deadline) await Bun.sleep(10);
  expect(engine.researchAgainJobs.get(run.id)?.state).toBe("done");

  const after = engine.research(run.id);
  expect(new Set(after.map((h) => h.id))).toEqual(new Set(before.map((h) => h.id)));
  expect(engine.researchDigest(run.id, "Palace Theater").timeline.length).toBeGreaterThan(0);
  // Nothing was saved into the article.
  expect(files()).toEqual(article);
  expect(engine.store.revisions(run.id)).toHaveLength(revisions);
  expect(engine.store.getRun(run.id)!.status).toBe("waiting");
});

test("in the background, a page that fails is tried again, then fetched in smaller pages; nothing before or after it is lost", async () => {
  const { pageRetryDelays } = await import("../src/engine/sources/util");
  const saved = pageRetryDelays.splice(0, pageRetryDelays.length, 1, 1);
  const range = (page: number, size: number, total: number) => Array.from({ length: size }, (_, i) => page * size + i).filter((x) => x < total);
  try {
    // Busy, then fine: retried.
    let tries = 0;
    const flaky = await allPages(Infinity, 2, async (page, size) => {
      if (page === 1 && tries++ < 2) throw new Error("www.loc.gov is having trouble (HTTP 503); try again later");
      return { items: range(page, size, 6), more: page < 2 };
    }, { patient: true });
    expect(flaky.items).toEqual([0, 1, 2, 3, 4, 5]);

    // The Library of Congress: pages of 10 holding results 10–19 fail every time; pages of 2 don't.
    const asked: string[] = [];
    const loc = await allPages(Infinity, 10, async (page, size) => {
      asked.push(`${page}x${size}`);
      if (size === 10 && page === 1) throw new Error("www.loc.gov answered HTTP 404: {}");
      return { items: range(page, size, 35), more: (page + 1) * size < 35, total: 35 };
    }, { patient: true });
    expect(loc.items).toEqual(Array.from({ length: 35 }, (_, i) => i));
    // No page past the count.
    expect(asked).not.toContain("4x10");

    // One result that can't be fetched even alone: everything else is kept, and the note says which.
    const notes: string[] = [];
    const bad = await allPages(
      Infinity,
      10,
      async (page, size) => {
        if (page * size <= 13 && 13 < (page + 1) * size) throw new Error("www.loc.gov answered HTTP 404: {}");
        return { items: range(page, size, 30), more: (page + 1) * size < 30, total: 30 };
      },
      { note: (t) => notes.push(t), patient: true },
    );
    expect(bad.items).toEqual(Array.from({ length: 30 }, (_, i) => i).filter((x) => x !== 13));
    expect(notes[0]).toMatch(/^Got 29 of 30 results: 1 result \(number 14 in the source's order\) couldn't be fetched/);

    // No count, and the service fails from page 3 on, though page 2 said there was more.
    const broken: string[] = [];
    const tail = await allPages(
      Infinity,
      2,
      async (page, size) => {
        if (page * size >= 4) throw new Error("www.loc.gov is having trouble (HTTP 503); try again later");
        return { items: range(page, size, 100), more: true };
      },
      { note: (t) => broken.push(t), patient: true },
    );
    expect(tail.items).toEqual([0, 1, 2, 3]);
    expect(broken[0]).toMatch(/^Got 4 results: 2 results \(numbers 5, 6/);
  } finally {
    pageRetryDelays.splice(0, pageRetryDelays.length, ...saved);
  }
});

test("while a run waits, a page that fails gets one quick retry, then the lookup says which results are missing", async () => {
  const { quickRetryDelays } = await import("../src/engine/sources/util");
  const saved = quickRetryDelays.splice(0, quickRetryDelays.length, 1);
  try {
    let calls = 0;
    const notes: string[] = [];
    const r = await allPages(
      Infinity,
      10,
      async (page, size) => {
        calls++;
        if (page === 1) throw new Error("www.loc.gov is having trouble (HTTP 520); try again later (retry after 0 s)");
        return { items: Array.from({ length: size }, (_, i) => page * size + i).filter((x) => x < 30), more: true, total: 30 };
      },
      { note: (t) => notes.push(t) },
    );
    expect(r.items).toEqual([...Array.from({ length: 10 }, (_, i) => i), ...Array.from({ length: 10 }, (_, i) => 20 + i)]);
    // Page 1 twice (once retried), pages 0 and 2 once: no splitting into smaller pages.
    expect(calls).toBe(4);
    expect(notes[0]).toMatch(/^Got 20 of 30 results: 10 results \(numbers 11, 12/);
  } finally {
    quickRetryDelays.splice(0, quickRetryDelays.length, ...saved);
  }
});
