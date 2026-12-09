import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { NoBackend } from "../src/backends/none";
import { fakeWeb } from "./fake-web";
import { setup, until } from "./helpers";
import { garyEditions, polkadotEdition } from "./polkadot-fixture";

test("the bundled skeleton-and-research pipeline writes a skeleton, consults the directories, and stops at a gate with what to read first", async () => {
  const web = fakeWeb();
  const yaml = readFileSync(join(import.meta.dir, "../pipelines/research-pack.yaml"), "utf8");
  const { engine } = await setup({ p: yaml }, new NoBackend(), { fetch: web.fetchFn });
  // PolkaDot's output for three editions: 1922 and 1925 list the Palace; 1930 doesn't.
  const dir = garyEditions(mkdtempSync(join(tmpdir(), "polkadot-")));
  polkadotEdition(dir, "gary1930", "Polk's Gary City Directory 1930.pdf", [
    { id: "p0150_e1", page: 150, printed: "240", section: "alphabetical", kind: "business", name: "Gary Drug Co", address: "789 Bway", text: "Gary Drug Co 789 Bway" },
  ]);
  engine.corpus.link(dir, "gary-directories");

  const run = await engine.createRun({ pipelineId: "p", title: "Palace Theater", issue: "", subjects: [{ name: "Palace Theater", kind: "building", address: "791 Broadway, Gary, IN" }] });
  const waiting = await until(engine, run.id, "waiting", "failed", "succeeded");
  expect(waiting.status).toBe("waiting");
  expect(waiting.stage).toBe("review");

  const vars = engine.runVariables(run.id)[""]!;
  expect(vars.names).toContain("Palace Theatre");
  expect(vars.addresses).toContain("791 Bway");
  expect(vars.search_terms).toContain('"Palace Theater"');

  // What to read first: the directories year by year, and 1930 doesn't list it.
  const d = engine.researchDigest(run.id);
  expect([...new Set(d.timeline.map((t) => t.year))]).toEqual(["1922", "1925"]);
  expect(d.timeline.find((t) => t.year === "1922" && t.section === "alphabetical")).toMatchObject({ by: "both", page: "214", listing: "PALACE THEATRE 791 Bway" });
  expect(d.timeline.some((t) => /drug/i.test(t.listing))).toBe(false);
  expect(d.notListed).toEqual([{ title: "Polk's Gary City Directory 1930", year: "1930" }]);
  expect(d.timeline.find((t) => t.image)?.image).toMatch(/^\/api\/corpus\/.+\/asset\?path=crops/);
  const md = readFileSync(join(waiting.workspace!, "RESEARCH.md"), "utf8");
  expect(md).toContain("## In the directories");
  expect(md).toContain("Not listed (neither the name nor the address): 1930");

  // Results are scored by whether they name the subject or are at its address.
  const hits = engine.research(run.id);
  const drug = hits.find((h) => /drug/i.test(h.item.title));
  expect(drug?.relevanceBy).toBeUndefined();
  expect(hits.find((h) => h.item.title.startsWith("PALACE") || h.item.title.startsWith("Palace Theatre, 791"))?.relevanceBy).toBe("both");

  // The conversation: a line per lookup, not the results.
  for (const e of engine.store.log(run.id).filter((x) => x.kind === "lookup")) expect(e.body.split("\n").length).toBeLessThan(6);
  // The skeleton was written; the directories weren't put into it by themselves.
  const bundle = readFileSync(join(waiting.workspace!, "bundle.json"), "utf8");
  expect(bundle).toContain("Palace Theater");
  expect(bundle).not.toContain("Polk's Gary City Directory");
});

test("a result names the subject, is at its address, or both; one that never names the town counts for less", async () => {
  const { relevance } = await import("../src/engine/research");
  const about = { names: ["Palace Theater"], addresses: ["791 Broadway"], city: "Gary" };
  expect(relevance({ title: "Gary Post-Tribune, 1931-05-02", text: "the Palace Theatre at 791 Broadway reopened" }, about)).toMatchObject({ score: 1, by: "both" });
  expect(relevance({ title: "The Freeman, 1912", text: "Palace theater Chattanooga Tenn week of July" }, about)).toMatchObject({ score: 0.75 });
  expect(relevance({ title: "The Freeman, 1912", text: "Palace theater Chattanooga Tenn week of July" }, about).by).toBeUndefined();
  expect(relevance({ title: "Gary news", text: "a fire on Washington street" }, about).score).toBe(0);
});
