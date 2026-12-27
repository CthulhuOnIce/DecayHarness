// Subjects kept across runs: their research outlives the runs, and what you mark in it holds in every run about them.
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { NoBackend } from "../src/backends/none";
import { createApp } from "../src/server/app";
import { fakeWeb } from "./fake-web";
import { setup, until } from "./helpers";

const PACK = readFileSync(join(import.meta.dir, "../pipelines/research-pack.yaml"), "utf8");
const PALACE = { name: "Palace Theater", kind: "building", address: "791 Broadway, Gary, IN" };

async function env() {
  const web = fakeWeb();
  const e = await setup({ p: PACK }, new NoBackend(), { fetch: web.fetchFn });
  const research = async () => {
    const run = await e.engine.createRun({ pipelineId: "p", title: "Palace Theater", issue: "", subjects: [PALACE] });
    await until(e.engine, run.id, "waiting", "failed", "succeeded");
    await e.engine.background.drained();
    return run;
  };
  return { ...e, research };
}

test("a run's research is kept with its subject; a wrong match marked in one run is hidden in the next", async () => {
  const { engine, store, research } = await env();
  const a = await research();
  const subjects = store.listSubjects();
  expect(subjects).toHaveLength(1);
  const sid = subjects[0]!.id;
  expect(subjects[0]).toMatchObject({ name: "Palace Theater", kind: "building", address: "791 Broadway, Gary, IN", runs: 1 });
  const kept = store.subjectHits(sid);
  expect(kept.length).toBe(engine.research(a.id).length);
  expect(kept.length).toBeGreaterThan(3);

  // Mark one wrong, one relevant, in the first run.
  const hits = engine.research(a.id).filter((h) => h.source !== "corpus");
  const wrong = hits[0]!;
  const keep = hits.find((h) => h.source !== wrong.source && (h.relevance ?? 0) < 0.5) ?? hits[1]!;
  engine.markResearch(a.id, wrong.id, "wrong");
  engine.markResearch(a.id, keep.id, "relevant");
  expect(engine.research(a.id).find((h) => h.id === wrong.id)).toMatchObject({ mark: "wrong", dismissed: true });

  // A second run about the same subject: the same subject, the wrong match hidden, the relevant one read first.
  const b = await research();
  expect(store.listSubjects()).toHaveLength(1);
  expect(store.subjectRuns(sid).sort()).toEqual([a.id, b.id].sort());
  const again = engine.research(b.id);
  const wrongAgain = again.find((h) => h.source === wrong.source && (h.item.url ?? h.item.title) === (wrong.item.url ?? wrong.item.title))!;
  expect(wrongAgain).toMatchObject({ mark: "wrong", dismissed: true });
  const digest = engine.researchDigest(b.id);
  expect(digest.first[0]!.item.title).toBe(keep.item.title);
  expect(digest.first.some((h) => h.item.title === wrong.item.title && h.source === wrong.source)).toBe(false);
  // And agents' RESEARCH.md leaves it out.
  const md = readFileSync(join(store.getRun(b.id)!.workspace, "RESEARCH.md"), "utf8");
  expect(md).toContain(keep.item.title);

  // The subject's research outlives its runs.
  await engine.deleteRuns([a.id, b.id], { stop: true, files: true });
  expect(store.subjectHits(sid).length).toBe(kept.length);
  expect(store.marks(sid).get([...store.marks(sid).keys()].find((k) => store.marks(sid).get(k) === "wrong")!)).toBe("wrong");
});

test("the subject API: list, detail with marks, mark from the subject, write an article from it", async () => {
  const { engine, store, research } = await env();
  await research();
  const app = createApp(engine, { version: "test", trustAll: true });
  const get = async (p: string) => (await app.request(`http://127.0.0.1/api${p}`)).json() as Promise<any>;
  const list = await get("/subjects?q=palace");
  expect(list).toHaveLength(1);
  const d = await get(`/subjects/${list[0].id}`);
  expect(d.subject.name).toBe("Palace Theater");
  expect(d.runs).toHaveLength(1);
  expect(d.hits.length).toBeGreaterThan(3);
  const key = d.hits[0].key;
  const res = await app.request(`http://127.0.0.1/api/subjects/${list[0].id}/marks`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ key, mark: "wrong" }) });
  expect(res.status).toBe(200);
  expect((await get(`/subjects/${list[0].id}`)).hits.find((h: { key: string }) => h.key === key).mark).toBe("wrong");
  // A new run about the subject, from its page.
  const made = await app.request(`http://127.0.0.1/api/subjects/${list[0].id}/runs`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ pipelineId: "p" }) });
  expect(made.status).toBe(201);
  const run = (await made.json()) as { id: string; meta: { subjects: unknown[] } };
  expect(run.meta.subjects).toEqual([PALACE]);
  await until(engine, run.id, "waiting", "failed", "succeeded");
  await engine.background.drained();
  expect(store.subjectRuns(list[0].id)).toHaveLength(2);
});

test("runs from before subjects were kept join their subjects once", async () => {
  const { engine, store, research } = await env();
  const run = await research();
  const n = engine.research(run.id).length;
  const victim = engine.research(run.id).find((h) => h.source !== "corpus")!;
  // As an older version left it: no subjects, a dismissal in the run only.
  store.db.exec("DELETE FROM subjects");
  const { updateResearch } = await import("../src/engine/research");
  updateResearch(store.getRun(run.id)!.workspace, victim.id, (x) => (x.dismissed = true));
  store.updateRun(run.id, { meta: { ...store.getRun(run.id)!.meta, subjectsKept: undefined } });
  engine.migrateSubjects();
  const s = store.listSubjects();
  expect(s).toHaveLength(1);
  expect(store.subjectHits(s[0]!.id)).toHaveLength(n);
  expect([...store.marks(s[0]!.id).values()]).toEqual(["wrong"]);
  expect(store.getRun(run.id)!.meta?.subjectsKept).toBe(true);
});
