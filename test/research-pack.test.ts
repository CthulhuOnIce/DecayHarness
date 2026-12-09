import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { NoBackend } from "../src/backends/none";
import { fakeWeb } from "./fake-web";
import { setup, until } from "./helpers";

test("the bundled research pack builds terms, searches every source, and stops at a gate with the results in the Research tab", async () => {
  const web = fakeWeb();
  const yaml = readFileSync(join(import.meta.dir, "../pipelines/research-pack.yaml"), "utf8");
  const { engine } = await setup({ p: yaml }, new NoBackend(), { fetch: web.fetchFn });
  engine.corpus.add({
    collection: "gary",
    name: "polk-1925.csv",
    content: "Name,Address,Page\nPalace Theatre,791 Bway,214\nSmith Jno A,600 Bway,214\n",
    meta: { title: "Polk's Gary City Directory, 1925", kind: "directory", published: "1925" },
  });
  const run = await engine.createRun({
    pipelineId: "p",
    title: "Palace Theater",
    issue: "",
    subjects: [{ name: "Palace Theater", kind: "building", address: "791 Broadway, Gary, IN", lat: 41.6, lon: -87.34 }],
  });
  const waiting = await until(engine, run.id, "waiting", "failed", "succeeded");
  expect(waiting.status).toBe("waiting");
  const vars = engine.runVariables(run.id)[""]!;
  expect(vars.names).toContain("Palace Theatre");
  expect(vars.search_terms).toContain('"Palace Theater"');
  expect(vars.directory_terms).toContain("791 Bway");
  // Nothing written for the person; the corpus row is waiting in the Research tab, citing the directory.
  const hits = engine.research(run.id);
  const row = hits.find((h) => h.source === "corpus");
  expect(row?.item.cite?.title).toBe("Polk's Gary City Directory, 1925");
  expect(row?.terms.length).toBeGreaterThan(0);
  const lookups = engine.store.log(run.id).filter((e) => e.kind === "lookup");
  for (const e of lookups) expect(e.body.split("\n").length).toBeLessThan(6);
});
