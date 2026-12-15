// Nothing gathered is thrown away: not results, search terms, variables or plan steps.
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

test("a long range gives every house number on its side", () => {
  const n = houseNumbers("900-1010");
  expect(n).toHaveLength(56);
  expect(n[0]).toBe(900);
  expect(n.at(-1)).toBe(1010);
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

test("variables keep every value, however many and however long", () => {
  const many = Array.from({ length: 1500 }, (_, i) => `value ${i}`);
  const long = "x".repeat(10_000);
  const { scope } = applyVars({}, { terms: { set: [...many, long] } }, () => []);
  expect(scope.terms).toHaveLength(1501);
  expect(scope.terms!.at(-1)).toHaveLength(10_000);
});

test("a plan keeps every step, and a loop and a lookup take every item unless told otherwise", () => {
  const sixty = Array.from({ length: 60 }, (_, i) => `Article ${i + 1}`);
  expect(parseSteps(JSON.stringify(sixty))).toHaveLength(60);
  expect(parsePlanSteps(JSON.stringify(sixty), []).steps).toHaveLength(60);
  const p = Pipeline.parse({
    name: "x",
    stages: {
      each: { type: "loop", items: "subjects", on: { next: "write", done: "look" } },
      write: { type: "agent", prompt: "write", on: { done: "each" } },
      look: { type: "lookup", source: "corpus", for_each: "terms", args: { q: "${term}" } },
    },
  });
  expect((p.stages.each as { max_items?: number }).max_items).toBeUndefined();
  expect((p.stages.look as { for_each?: { max?: number } }).for_each?.max).toBeUndefined();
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

test("a page that fails is tried again, and one that keeps failing keeps the pages before it", async () => {
  const { pageRetryDelays } = await import("../src/engine/sources/util");
  const saved = pageRetryDelays.splice(0, pageRetryDelays.length, 1, 1);
  try {
    let tries = 0;
    const flaky = await allPages(Infinity, 2, async (page) => {
      if (page === 1 && tries++ < 2) throw new Error("www.loc.gov is having trouble (HTTP 503); try again later");
      return { items: [page * 2, page * 2 + 1], more: page < 2 };
    });
    expect(flaky.items).toEqual([0, 1, 2, 3, 4, 5]);
    const notes: string[] = [];
    const broken = await allPages(
      Infinity,
      2,
      async (page) => {
        if (page >= 2) throw new Error("www.loc.gov is having trouble (HTTP 503); try again later");
        return { items: [page], more: true };
      },
      { note: (t) => notes.push(t) },
    );
    expect(broken.items).toEqual([0, 1]);
    expect(notes[0]).toMatch(/^Got 2 results: pages 3 on \(2 results a page\) couldn't be fetched/);
    // One bad page in the middle is skipped; the pages after it are still fetched.
    const holed: string[] = [];
    const hole = await allPages(Infinity, 1, async (page) => {
      if (page === 1) throw new Error("www.loc.gov answered HTTP 404: {}");
      return { items: [page], more: page < 3 };
    }, { note: (t) => holed.push(t) });
    expect(hole.items).toEqual([0, 2, 3]);
    expect(holed[0]).toMatch(/^Got 3 results: page 2 \(1 results a page\)/);
    // A page that fails, then comes on the second pass; and no page past the count the source gives.
    let second = 0;
    const asked: number[] = [];
    const late = await allPages(Infinity, 2, async (page) => {
      asked.push(page);
      if (page === 1 && second++ < 3) throw new Error("www.loc.gov answered HTTP 404: {}");
      return { items: [page * 2, page * 2 + 1].filter((x) => x < 5), more: true, total: 5 };
    });
    expect(late.items).toEqual([0, 1, 2, 3, 4]);
    expect(Math.max(...asked)).toBe(2);
  } finally {
    pageRetryDelays.splice(0, pageRetryDelays.length, ...saved);
  }
});
