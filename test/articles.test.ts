import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { MockBackend, type MockScript, defaultScript, writeMockArticle } from "../src/backends/mock";
import type { SessionSpec } from "../src/backends/types";
import { groupItems, streetOf } from "../src/core/grouping";
import { parseBundleText } from "../src/core/bundle";
import { createApp } from "../src/server/app";
import { setup, until } from "./helpers";

const pipeline = (id: string) => readFileSync(join(import.meta.dir, "..", "pipelines", `${id}.yaml`), "utf8");
const guidesDir = join(import.meta.dir, "..", "guides");

describe("one article", () => {
  test("plan → write → check (fails, then passes) → fact-check → done, with revisions", async () => {
    const { engine, store } = await setup({ article: pipeline("article") }, new MockBackend(), { guidesDir });
    const run = await engine.createRun({ pipelineId: "article", title: "Palace Theater", issue: "The movie palace at 791 Broadway.", subjects: [{ name: "Palace Theater", kind: "building" }] });
    const done = await until(engine, run.id, "succeeded", "failed");
    expect(done.status).toBe("succeeded");
    const path = store.visits(run.id).map((v) => `${v.stage}:${v.outcome}`);
    expect(path).toEqual(["plan:planned", "research:answered", "write:submitted", "check:fail", "write:submitted", "check:pass", "review:fail", "write:submitted", "check:pass", "review:pass"]);
    // The planner's open questions went to the researcher; its answer went to the writer and into the library.
    expect(store.activity(run.id, { stage: "research" }).find((a) => a.kind === "prompt")!.body).toContain("Open questions: 1. When did it open?");
    expect(store.activity(run.id, { stage: "write" }).find((a) => a.kind === "prompt")!.body).toContain("It opened in 1925.");
    const kept = engine.library.search("opened 1925 demolished", { origin: "answer" });
    expect(kept.map((h) => h.source.title)).toContain("Research: The building opened in 1925 and was demolished in 1990.");
    expect(engine.library.search("Polk directory", {}).some((h) => h.source.url === "https://example.org/directory-1925")).toBe(true);
    // The first check failed on the source mix, and said so to the writer.
    const firstCheck = store.log(run.id).find((e) => e.kind === "check")!;
    expect(firstCheck.body).toContain("2 sources from 1 domains");
    expect((firstCheck.data!.findings as { issue: string }[]).map((f) => f.issue).join(" ")).toContain("needs 2 independent ones");
    const writerRound2 = store.activity(run.id, { stage: "write" }).filter((a) => a.kind === "prompt")[1]!.body;
    expect(writerRound2).toContain("needs 2 independent ones");
    // The writer saw the format card and the research rules on its first turn.
    const first = store.activity(run.id, { stage: "write" }).find((a) => a.kind === "prompt")!.body;
    expect(first).toContain("## Reference: the bundle format");
    expect(first).toContain("## Guide: research-rules");
    expect(first).toContain("`decay_check`");
    // Revisions, the last check, the folder.
    expect(store.revisions(run.id).length).toBe(2); // round 3 changed nothing after round 2
    expect(done.meta?.lastCheck).toMatchObject({ ok: true, sources: 3 });
    expect(readFileSync(join(done.workspace, "VOCABULARY.md"), "utf8")).toContain("`demolished`");

    const app = createApp(engine, { version: "t", trustAll: true });
    const art = (await (await app.request(`/api/runs/${run.id}/article`)).json()) as { report: { ok: boolean }; revision: number };
    expect(art.report.ok).toBe(true);
    const rev1 = (await (await app.request(`/api/runs/${run.id}/article?rev=1`)).json()) as { report: { ok: boolean } };
    expect(rev1.report.ok).toBe(false);
    const dl = await app.request(`/api/runs/${run.id}/bundle.json`);
    expect(dl.headers.get("content-disposition")).toContain(`palace-theater-${run.id.slice(-6)}.json`);
    expect(parseBundleText(await dl.text()).bundle!.pages[0]!.name).toBe("Palace Theater");
  });

  test("a bundle that isn't JSON is refused at submit; a human edit becomes a revision", async () => {
    const replies: string[] = [];
    const script: MockScript = async (t) => {
      if (t.turn === 1) writeFileSync(join(t.directory, "bundle.json"), "{ oops");
      else writeMockArticle(t.directory, { round: 2 });
      replies.push(await t.hooks.tool(t.runId, "decay_submit", { summary: "done" }));
    };
    const yaml = `name: W\nstages:\n  w: { type: agent, prompt: Write., nudges: 2, on: { submitted: done } }\n  done: { type: end }\n`;
    const { engine, store } = await setup(yaml, new MockBackend({ script }));
    const run = await engine.createRun({ pipelineId: "p", title: "X", issue: "" });
    const done = await until(engine, run.id, "succeeded");
    expect(replies[0]).toContain("bundle.json is not valid JSON");
    expect(replies[1]).toContain("Submission recorded");
    expect(() => engine.saveArticle(run.id, { bundle: "nope" })).toThrow("not valid JSON");
    const b = JSON.parse(readFileSync(join(done.workspace, "bundle.json"), "utf8"));
    b.pages[0].summary = "Edited by a person.";
    engine.saveArticle(run.id, { bundle: JSON.stringify(b, null, 2) }, "Fixed the summary");
    const last = store.revision(run.id)!;
    expect(last.summary).toBe("Fixed the summary");
    expect(last.stage).toBe("human");
    expect(last.bundle).toContain("Edited by a person.");
  });
});

describe("parallel batches", () => {
  test("at most maxConcurrent runs work at once; the rest wait for a slot; the finished set exports as one bundle", async () => {
    let busy = 0;
    let peak = 0;
    const base = defaultScript(0);
    const script: MockScript = async (t) => {
      busy++;
      peak = Math.max(peak, busy);
      await Bun.sleep(15);
      busy--;
      return base(t);
    };
    const yaml = `name: Q\nstages:\n  w: { type: agent, prompt: Write., on: { submitted: done } }\n  done: { type: end }\n`;
    const { engine, store } = await setup(yaml, new MockBackend({ script }));
    engine.updateSettings({ maxConcurrent: 2, siteName: "Decaynet NWI" });
    const res = await engine.createBatch({ name: "Broadway", pipelineId: "p", items: ["A", "B", "C", "D"].map((t) => ({ title: `Building ${t}`, subject: { name: `Building ${t}`, kind: "building" } })), start: true });
    expect(res.runs.filter((r) => r.status === "running")).toHaveLength(2);
    expect(res.runs.filter((r) => r.status === "queued" && r.meta?.autoStart)).toHaveLength(2);
    for (const r of res.runs) await until(engine, r.id, "succeeded");
    expect(peak).toBeLessThanOrEqual(2);
    const runs = store.runsInBatch(res.batch.id);
    const log3 = store.log(runs[3]!.id).map((e) => e.body);
    expect(log3.findIndex((b) => b.startsWith("Queued to start with its batch"))).toBeLessThan(log3.findIndex((b) => b.startsWith("Started:")));

    const app = createApp(engine, { version: "t", trustAll: true });
    const exp = await app.request(`/api/export/bundle.json?batch=${res.batch.id}`);
    expect(exp.headers.get("content-disposition")).toContain('filename="broadway.json"');
    const bundle = parseBundleText(await exp.text()).bundle!;
    expect(bundle.site).toBe("Decaynet NWI");
    expect(bundle.pages.map((p) => p.name)).toEqual(["Building A", "Building B", "Building C", "Building D"]);
    expect(bundle.sources).toHaveLength(2); // one round each: the same two sources (by title) once, not eight
    const images = await (await app.request(`/api/export/images.md?batch=${res.batch.id}`)).text();
    expect(images.match(/^## Building /gm)).toHaveLength(4);
    expect(images).toContain("### Image 1");
  });

  test("a batch from an export: one rewrite per page, seeded with its page", async () => {
    const { engine } = await setup({ article: pipeline("article") }, new MockBackend(), { guidesDir });
    const app = createApp(engine, { version: "t", trustAll: true });
    const exp = readFileSync(join(import.meta.dir, "fixtures", "christys-motel-court.json"), "utf8");
    const res = (await (
      await app.request("/api/batches", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ pipelineId: "article", bundle: exp, start: false }) })
    ).json()) as { runs: { id: string; status: string }[] };
    expect(res.runs).toHaveLength(1);
    const run = engine.store.getRun(res.runs[0]!.id)!;
    expect(run.status).toBe("queued");
    expect(run.issue).toContain("Rewrite the Decaynet page **Christys Motel Court**");
    await engine.startRun(run.id);
    const started = engine.store.getRun(run.id)!;
    const b = JSON.parse(readFileSync(join(started.workspace, "bundle.json"), "utf8"));
    expect(b.pages[0].id).toBe("cafcc4c0-ec9f-48dd-b78c-04c9386d6f7f");
    expect(existsSync(join(started.workspace, "seed.json"))).toBe(true);
    await until(engine, run.id, "succeeded", "failed");
  });
});

describe("one writer, several articles", () => {
  test("together: one run, a loop over its subjects, the same writer session for every page", async () => {
    const specs: SessionSpec[] = [];
    const backend = new MockBackend();
    const create = backend.createSession.bind(backend);
    backend.createSession = async (s) => (specs.push(s), create(s));
    const { engine, store } = await setup({ group: pipeline("group") }, backend, { guidesDir });
    const res = await engine.createBatch({
      name: "The 700 block",
      pipelineId: "group",
      style: "together",
      items: ["Kresge Building", "Palace Theater", "Hotel Gary"].map((t) => ({ title: t, issue: `About ${t}.`, subject: { name: t, kind: "building" } })),
      start: true,
    });
    expect(res.runs).toHaveLength(1);
    const run = await until(engine, res.runs[0]!.id, "succeeded", "failed");
    expect(run.status).toBe("succeeded");
    expect(run.issue).toContain("Write these 3 Decaynet articles");
    expect(run.meta!.loops!.pages!.items.map((i) => i.text)).toEqual([
      "Write the page for **Kresge Building** (building).",
      "Write the page for **Palace Theater** (building).",
      "Write the page for **Hotel Gary** (building).",
      // The group reviewer failed its first look with two todos: fix items.
      "Cite the demolition to the newspaper report",
      "Name the street in the summary",
    ]);
    expect(specs.filter((s) => s.stage === "write")).toHaveLength(1); // shared across items
    const b = parseBundleText(readFileSync(join(run.workspace, "bundle.json"), "utf8")).bundle!;
    expect(b.pages.map((p) => p.name)).toEqual(["Kresge Building", "Palace Theater", "Hotel Gary"]);
    for (const p of b.pages) expect((p.article as { body: string }).body.length).toBeGreaterThan(500);
    // The check applied the word count to every subject.
    expect(store.log(run.id).filter((e) => e.kind === "check").at(-1)!.outcome).toBe("pass");
  });
});

describe("long lists", () => {
  test("one writer takes every subject past 30, and the step budget grows with them", async () => {
    const { engine, store } = await setup({ group: pipeline("group") }, new MockBackend(), { guidesDir });
    const items = Array.from({ length: 45 }, (_, i) => ({ title: `Building ${i + 1}`, issue: "", subject: { name: `Building ${i + 1}`, kind: "building" } }));
    const res = await engine.createBatch({ name: "Long", pipelineId: "group", style: "together", items, start: true });
    const done = await until(engine, res.runs[0]!.id, "succeeded", "failed");
    expect(done.error ?? null).toBeNull();
    expect(done.status).toBe("succeeded");
    expect(done.steps).toBeGreaterThan(120);
    const b = parseBundleText(readFileSync(join(done.workspace, "bundle.json"), "utf8")).bundle!;
    expect(b.pages).toHaveLength(45);
    expect(store.log(done.id).some((e) => /were dropped/.test(e.body))).toBe(false);
  }, 120_000);
});

describe("grouped batches", () => {
  test("a long list is grouped by what ties the articles together, and one writer takes each group", () => {
    const items = [
      { title: "Palace Theater", subject: { name: "Palace Theater", kind: "building", address: "791 Broadway" } },
      { title: "Hotel Gary", subject: { name: "Hotel Gary", kind: "building", address: "4 W 6th Ave" } },
      { title: "Kresge Building", subject: { name: "Kresge Building", kind: "building", address: "737 Broadway" } },
      { title: "Gary Bethel AME Church", subject: { name: "Gary Bethel AME Church", kind: "building", address: "2300 W 15th Ave" } },
      { title: "1925 Palace Theater fire", subject: { name: "1925 Palace Theater fire", kind: "event" }, seed: { pages: [{ name: "1925 Palace Theater fire", kind: "event", links: [{ predicate: "occurred_at", target: "Palace Theater" }] }] } },
      { title: "Gary Hotel Company", subject: { name: "Gary Hotel Company", kind: "organization" }, seed: { pages: [{ name: "Gary Hotel Company", kind: "organization", links: [{ predicate: "operates", target: "Hotel Gary" }] }] } },
    ];
    expect(streetOf("791 Broadway, Gary")).toBe("broadway");
    expect(streetOf("4 W. 6th Ave")).toBe("6th avenue");
    const groups = groupItems(items, { maxSize: 3, packLoose: false });
    const sets = groups.map((g) => g.items.map((i) => items[i]!.title).sort());
    // The fire goes with its theater (a link) and the Kresge Building (same street); the company with its hotel.
    expect(sets).toContainEqual(["1925 Palace Theater fire", "Kresge Building", "Palace Theater"]);
    expect(sets).toContainEqual(["Gary Hotel Company", "Hotel Gary"]);
    expect(sets).toContainEqual(["Gary Bethel AME Church"]);
    expect(groups[0]!.name).toBe("Broadway: Palace Theater and 2 more");
    expect(groups[0]!.reasons.join(" ")).toContain("link to each other");
    // Never more than the size limit; everything in exactly one group.
    for (const size of [1, 2, 4, 50]) {
      const gs = groupItems(items, { maxSize: size });
      expect(Math.max(...gs.map((g) => g.items.length))).toBeLessThanOrEqual(size);
      expect(gs.flatMap((g) => g.items).sort()).toEqual([0, 1, 2, 3, 4, 5]);
    }
  });

  test("each group becomes one run with its articles as subjects; groups can be given by hand", async () => {
    const { engine, store } = await setup({ group: pipeline("group") }, new MockBackend(), { guidesDir });
    const items = ["Palace Theater | building | 791 Broadway", "Kresge Building | building | 737 Broadway", "Hotel Gary | building | 4 W 6th Ave"].map((l) => {
      const [name, kind, address] = l.split(" | ");
      return { title: name!, issue: "", subject: { name: name!, kind, address } };
    });
    const res = await engine.createBatch({ name: "Downtown", pipelineId: "group", style: "grouped", items, groupSize: 2, start: true });
    expect(res.batch.style).toBe("grouped");
    expect(res.runs.map((r) => r.meta?.subjects?.map((s) => s.name))).toEqual([["Palace Theater", "Kresge Building"], ["Hotel Gary"]]);
    expect(res.runs[0]!.title).toBe("Broadway: Palace Theater and 1 more");
    for (const r of res.runs) expect((await until(engine, r.id, "succeeded", "failed")).status).toBe("succeeded");
    const b = parseBundleText(readFileSync(join(res.runs[0]!.workspace, "bundle.json"), "utf8")).bundle!;
    expect(b.pages.map((p) => p.name)).toEqual(["Palace Theater", "Kresge Building"]);

    const byHand = await engine.createBatch({ name: "Mine", pipelineId: "group", style: "grouped", items, groups: [{ name: "Pair", items: [0, 2] }, { name: "", items: [1] }], start: false });
    expect(byHand.runs.map((r) => [r.title, r.meta?.subjects?.length])).toEqual([["Pair", 2], ["Kresge Building", 1]]);
    await expect(engine.createBatch({ name: "Bad", pipelineId: "group", style: "grouped", items, groups: [{ name: "x", items: [0, 0] }], start: false })).rejects.toThrow();
    expect(store.listBatches().length).toBeGreaterThan(0);
  });
});

describe("a live Decaynet site (read-only)", () => {
  const footprint = { type: "Polygon", coordinates: [[[-87.3372, 41.6005], [-87.3368, 41.6005], [-87.3368, 41.6008], [-87.3372, 41.6008], [-87.3372, 41.6005]]] };
  const site = "https://decaynet.example";
  const calls: string[] = [];
  const fake = (async (input: string | URL | Request) => {
    const url = new URL(String(input));
    calls.push(url.pathname + url.search);
    const json = (v: unknown) => new Response(JSON.stringify(v), { headers: { "content-type": "application/json" } });
    if (url.pathname === "/api/vocabulary") return json({ kinds: [{ id: "building", label: "Building" }, { id: "street", label: "Street" }, { id: "organization", label: "Organization" }] });
    if (url.pathname === "/api/snapshot")
      return json({
        type: "FeatureCollection",
        features: [
          { type: "Feature", geometry: { type: "LineString", coordinates: [[-87.3365, 41.599], [-87.3365, 41.602]] }, properties: { id: "s1", slug: "broadway", kind: "street", name: "Broadway" } },
          { type: "Feature", geometry: { type: "Polygon", coordinates: [[[-87.338, 41.6], [-87.336, 41.6], [-87.336, 41.601], [-87.338, 41.6]]] }, properties: { id: "d1", slug: "downtown", kind: "district", name: "Downtown" } },
          { type: "Feature", geometry: { type: "Point", coordinates: [-87.3375, 41.6006] }, properties: { id: "b2", slug: "hotel-gary", kind: "building", name: "Hotel Gary", status: "active", status_label: "Active / in use", tenant: "Hotel Gary" } },
        ],
      });
    if (url.pathname === "/api/search") {
      const q = url.searchParams.get("q")!;
      return json(q.toLowerCase().includes("broad") ? [{ slug: "broadway", name: "Broadway", kind: "street" }] : [{ slug: "rapp-and-rapp", name: "Rapp & Rapp", kind: "organization" }]);
    }
    return new Response("not found", { status: 404 });
  }) as typeof fetch;

  test("the subject's surroundings reach the agent; links are checked against the site; nearby works", async () => {
    calls.length = 0;
    const prompts: string[] = [];
    const base = defaultScript(0);
    const script: MockScript = async (t) => {
      prompts.push(t.text);
      return base(t);
    };
    const yaml = `name: W\nstages:\n  w: { type: agent, prompt: Write., on: { submitted: check } }\n  check: { type: check, rules: { min_words: 100 }, on: { pass: done, fail: done } }\n  done: { type: end }\n`;
    const { engine, store } = await setup(yaml, new MockBackend({ script }), { fetch: fake, guidesDir });
    engine.updateSettings({ decaynetUrl: `${site}/` });
    const seed = { pages: [{ name: "Palace Theater", kind: "building", slug: "palace-theater", shapes: [{ role: "footprint", geometry: footprint }], links: [{ predicate: "located_on", target: "Broadway" }, { predicate: "designed_by", target: "Rap and Rap", target_kind: "organization" }] }] };
    const run = await engine.createRun({ pipelineId: "p", title: "Palace Theater", issue: "Rewrite it.", seed });
    const done = await until(engine, run.id, "succeeded");
    const place = readFileSync(join(done.workspace, "PLACE.md"), "utf8");
    expect(place).toContain("from the page's footprint");
    expect(place).toMatch(/Streets: Broadway \(`broadway`\) \d+ m E/);
    expect(place).toContain("**Downtown** (`downtown`) · district");
    expect(place).toContain("**Hotel Gary** (`hotel-gary`) · building · Active / in use");
    expect(prompts[0]).toContain("## Where the subject is (PLACE.md)");
    expect(prompts[0]).toContain("The Decaynet site is https://decaynet.example (read-only)");
    expect(calls.some((c) => c.startsWith("/api/snapshot?at=") && c.includes("&bbox="))).toBe(true);

    const check = store.log(run.id).find((e) => e.kind === "check")!;
    const findings = (check.data!.findings as { issue: string; suggestion?: string }[]).filter((f) => f.issue.includes("there's no page"));
    expect(findings.map((f) => f.issue)).toEqual(['"Palace Theater": there\'s no page "Rap and Rap" on the site; the import will make a new organization for it.']);
    expect(findings[0]!.suggestion).toContain("Rapp & Rapp (`rapp-and-rapp`, organization)");
    // The site's vocabulary replaced the built-in one.
    expect((await engine.vocabulary()).origin).toBe(site);

    const nearby = await engine.handleTool(run.id, "decay_nearby", { year: "1930" });
    expect(nearby).toContain("## On https://decaynet.example in 1930 (1930-07-01)");
    expect(await engine.handleTool(run.id, "decay_search", { query: "broad" })).toContain("**Broadway** · street · slug `broadway`");

    const app = createApp(engine, { version: "t", trustAll: true });
    const pl = (await (await app.request(`/api/runs/${run.id}/place`)).json()) as { center: number[]; features: { features: unknown[] } };
    expect(pl.center[1]).toBeCloseTo(41.60065, 4);
    expect(pl.features.features.length).toBe(3);
  });
});
