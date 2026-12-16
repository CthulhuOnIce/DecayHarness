// Deleting many runs at once, running ones included (stopped first), with their folders and queued background searches.
import { expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { NoBackend } from "../src/backends/none";
import { createApp } from "../src/server/app";
import { fakeWeb } from "./fake-web";
import { setup, until } from "./helpers";

const PACK = readFileSync(join(import.meta.dir, "../pipelines/research-pack.yaml"), "utf8");
const SUBJECTS = [
  { name: "Palace Theater", kind: "building", address: "791 Broadway, Gary, IN" },
  { name: "Gary State Bank", kind: "building", address: "504 Broadway, Gary, IN" },
];

/** The fake web, with the Library of Congress holding every request until released. */
function stalledLoc() {
  const web = fakeWeb();
  let open!: () => void;
  const loc = new Promise<void>((r) => (open = r));
  let calls = 0;
  const fetchFn = (async (u: string | URL | Request, i?: RequestInit) => {
    if (new URL(String(u)).host === "www.loc.gov") {
      calls++;
      await loc;
    }
    return web.fetchFn(u as never, i);
  }) as typeof fetch;
  return { fetchFn, release: () => open(), calls: () => calls };
}

test("delete with stop: a waiting run, a queued one and a finished one all go, with their folders and background searches", async () => {
  const loc = stalledLoc();
  const { engine, store } = await setup({ p: PACK }, new NoBackend(), { fetch: loc.fetchFn });
  const waiting = await engine.createRun({ pipelineId: "p", title: "Waiting", issue: "", subjects: SUBJECTS });
  const w = await until(engine, waiting.id, "waiting", "failed", "succeeded");
  expect(w.status).toBe("waiting");
  // Its Library of Congress searches are queued or running in the background.
  expect(engine.background.forRun(waiting.id).length).toBeGreaterThan(0);
  const queued = await engine.createRun({ pipelineId: "p", title: "Queued", issue: "", subjects: SUBJECTS, deferred: true });
  const done = await engine.createRun({ pipelineId: "p", title: "Done", issue: "", subjects: SUBJECTS.slice(0, 1) });
  await until(engine, done.id, "waiting", "failed", "succeeded");
  await engine.cancel(done.id);
  const finished = await until(engine, done.id, "cancelled", "failed", "succeeded");

  // Without stop, the waiting run is refused, as before.
  const refused = await engine.deleteRuns([waiting.id]);
  expect(refused.deleted).toEqual([]);
  expect(refused.skipped[0]!.why).toContain("cancel it first");

  const res = await engine.deleteRuns([waiting.id, queued.id, done.id], { stop: true, files: true });
  expect(res.deleted).toEqual([waiting.id, queued.id, done.id]);
  expect(res.skipped).toEqual([]);
  for (const id of [waiting.id, queued.id, done.id]) expect(store.getRun(id)).toBeUndefined();
  expect(existsSync(w.workspace)).toBe(false);
  expect(existsSync(finished.workspace)).toBe(false);
  // Queued background searches left with the run; the one already running adds nothing once the run is gone.
  expect(engine.background.forRun(waiting.id).filter((j) => j.state === "queued")).toEqual([]);
  loc.release();
  await engine.background.drained();
  expect(store.getRun(waiting.id)).toBeUndefined();
  expect(store.log(waiting.id)).toEqual([]);
  expect(existsSync(w.workspace)).toBe(false);
});

test("DELETE /batches/:id?runs=1&files=1 stops and deletes every run in it, then the batch", async () => {
  const loc = stalledLoc();
  const { engine, store } = await setup({ p: PACK }, new NoBackend(), { fetch: loc.fetchFn });
  const app = createApp(engine, { version: "test", trustAll: true });
  const { batch, runs } = await engine.createBatch({
    name: "Wrong pipeline",
    pipelineId: "p",
    items: [{ title: "Palace Theater", subject: SUBJECTS[0] }, { title: "Gary State Bank", subject: SUBJECTS[1] }],
    start: true,
  });
  const states = await Promise.all(runs.map((r) => until(engine, r.id, "waiting", "failed", "succeeded")));
  expect(states.map((r) => r.status)).toEqual(["waiting", "waiting"]);
  await engine.cancel(runs[1]!.id);
  await until(engine, runs[1]!.id, "cancelled");

  const res = await app.request(`http://127.0.0.1/api/batches/${batch.id}?runs=1&files=1`, { method: "DELETE" });
  expect(res.status).toBe(200);
  for (const r of states) {
    expect(store.getRun(r.id)).toBeUndefined();
    expect(existsSync(r.workspace)).toBe(false);
  }
  expect(store.getBatch(batch.id)).toBeUndefined();
  loc.release();
  await engine.background.drained();
});

test("the bulk endpoint deletes running runs with stop", async () => {
  const loc = stalledLoc();
  const { engine, store } = await setup({ p: PACK }, new NoBackend(), { fetch: loc.fetchFn });
  const app = createApp(engine, { version: "test", trustAll: true });
  const a = await engine.createRun({ pipelineId: "p", title: "A", issue: "", subjects: SUBJECTS.slice(0, 1) });
  await until(engine, a.id, "waiting");
  const post = async (body: object) => {
    const r = await app.request("http://127.0.0.1/api/runs/bulk", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    return (await r.json()) as { deleted: string[]; errors: { id: string }[] };
  };
  const without = await post({ ids: [a.id], action: "delete" });
  expect(without.deleted).toEqual([]);
  const withStop = await post({ ids: [a.id], action: "delete", stop: true, files: true });
  expect(withStop.deleted).toEqual([a.id]);
  expect(store.getRun(a.id)).toBeUndefined();
  loc.release();
  await engine.background.drained();
});
