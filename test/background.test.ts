// The Library of Congress takes 30 seconds or more a search: research doesn't wait for it.
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { NoBackend } from "../src/backends/none";
import { BackgroundQueue } from "../src/engine/background";
import { fakeWeb } from "./fake-web";
import { setup, until } from "./helpers";

test("research reaches its gate before the Library of Congress answers; its results come in afterwards", async () => {
  const web = fakeWeb();
  let open!: () => void;
  const loc = new Promise<void>((r) => (open = r));
  let inFlight = 0;
  let most = 0;
  const fetchFn = (async (u: string | URL | Request, i?: RequestInit) => {
    if (new URL(String(u)).host === "www.loc.gov") {
      inFlight++;
      most = Math.max(most, inFlight);
      await loc;
      inFlight--;
    }
    return web.fetchFn(u as never, i);
  }) as typeof fetch;
  const PACK = readFileSync(join(import.meta.dir, "../pipelines/research-pack.yaml"), "utf8");
  const { engine } = await setup({ p: PACK }, new NoBackend(), { fetch: fetchFn });
  const run = await engine.createRun({
    pipelineId: "p",
    title: "Gary buildings",
    issue: "",
    subjects: [
      { name: "Palace Theater", kind: "building", address: "791 Broadway, Gary, IN" },
      { name: "Gary State Bank", kind: "building", address: "504 Broadway, Gary, IN" },
    ],
  });
  // Both subjects researched and the run at its gate, with the Library of Congress still not answering.
  const waiting = await until(engine, run.id, "waiting", "failed", "succeeded");
  expect(waiting.status).toBe("waiting");
  const card = engine.store.log(run.id).find((e) => e.data?.research)!.body;
  expect(card).toContain("Chronicling America searching in the background");
  expect(card).toContain("Sanborn atlases searching in the background");
  expect(engine.background.forRun(run.id).length).toBeGreaterThan(0);
  expect(engine.research(run.id).some((h) => h.source === "loc_newspapers")).toBe(false);
  // One search at a time, whichever subject it's for: the others wait their turn.
  expect(most).toBe(1);

  open();
  await engine.background.drained();
  expect(engine.research(run.id).some((h) => h.source === "loc_newspapers")).toBe(true);
  expect(engine.research(run.id).some((h) => h.source === "sanborn")).toBe(true);
  const said = engine.store.log(run.id).filter((e) => e.kind === "system" && /\(in the background\)/.test(e.body)).map((e) => e.body);
  expect(said.some((b) => /^Chronicling America for Palace Theater \(in the background\): \d+ results?/.test(b))).toBe(true);
  expect(said.some((b) => /^Sanborn atlases for Palace Theater \(in the background\): 3 results/.test(b))).toBe(true);
});

test("the queue runs one job at a time, in order, and says how far each is", async () => {
  const seen: string[] = [];
  const q = new BackgroundQueue();
  let release!: () => void;
  const first = new Promise<void>((r) => (release = r));
  q.add("r1", "one", 2, async (progress) => {
    seen.push("one start");
    progress();
    await first;
    progress();
    seen.push("one end");
  });
  q.add("r2", "two", 1, async () => {
    seen.push("two");
  });
  await Bun.sleep(10);
  expect(q.forRun("r1")).toMatchObject([{ label: "one", state: "working", done: 1, total: 2 }]);
  expect(q.forRun("r2")).toMatchObject([{ label: "two", state: "queued" }]);
  release();
  await q.drained();
  expect(seen).toEqual(["one start", "one end", "two"]);
  expect(q.idle()).toBe(true);
});
