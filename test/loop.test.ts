import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MockBackend, defaultScript } from "../src/backends/mock";
import { checkGraph, loopBody } from "../src/core/graph";
import { loadPipeline } from "../src/core/yamlio";
import type { Run, RunStatus } from "../src/core/types";
import { Engine } from "../src/engine/engine";
import { PipelineRepo } from "../src/engine/pipelines";
import { Store } from "../src/engine/store";

const cleanups: (() => void | Promise<void>)[] = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
});

async function setup(yaml: string) {
  const root = mkdtempSync(join(tmpdir(), "gauntlet-loop-"));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  const repo = join(root, "repo");
  await Bun.$`mkdir -p ${repo} && cd ${repo} && git init -q -b main && git -c user.name=t -c user.email=t@t commit -q --allow-empty -m init`.quiet();
  const pipelines = new PipelineRepo(join(root, "pipelines"));
  pipelines.write("p", yaml);
  const prompts: { stage: string; session: string; text: string }[] = [];
  const base = defaultScript(0);
  const backend = new MockBackend({
    script: async (t) => {
      prompts.push({ stage: t.stage, session: t.sessionId, text: t.text });
      return base(t);
    },
  });
  const engine = new Engine({ store: new Store(), backend, pipelines, dataDir: join(root, "data"), articlesDir: join(root, "articles") });
  await engine.start();
  cleanups.push(() => engine.stop());
  return { engine, store: engine.store, prompts };
}

async function until(engine: Engine, id: string, ...status: RunStatus[]): Promise<Run> {
  const deadline = Date.now() + 15_000;
  while (Date.now() < deadline) {
    const run = engine.store.getRun(id)!;
    if (status.includes(run.status)) return run;
    await Bun.sleep(5);
  }
  throw new Error(`run ${id} stuck in ${engine.store.getRun(id)!.status} at ${engine.store.getRun(id)!.stage}`);
}

const LIST = `name: List
stages:
  build:
    type: loop
    items: [Add the model, Add the API, Add the UI]
    on: { next: dev, done: finish }
  dev:
    type: agent
    prompt: Build it.
    on: { submitted: review }
  review:
    type: agent
    role: reviewer
    prompt: Break it.
    max_visits: 2
    on: { pass: build, fail: dev, exhausted: stuck }
  finish: { type: end }
  stuck: { type: end, status: failure }
`;

test("a loop runs its body once per item, each with fresh sessions and a fresh review budget", async () => {
  const { engine, store, prompts } = await setup(LIST);
  const run = await engine.createRun({ pipelineId: "p", title: "Three parts", issue: "Build it in three parts." });
  const done = await until(engine, run.id, "succeeded", "failed");
  expect(done.status).toBe("succeeded");

  const st = done.meta!.loops!.build!;
  expect(st.items.map((i) => [i.n, i.text, i.status, i.source])).toEqual([
    [1, "Add the model", "done", "list"],
    [2, "Add the API", "done", "list"],
    [3, "Add the UI", "done", "list"],
  ]);
  expect(st.current).toBeNull();

  // The mock reviewer fails each item's first look: 2 dev + 2 review visits per item.
  // review has max_visits 2, so without the per-item budget item 2 would be exhausted.
  const visits = store.visits(run.id);
  expect(visits.filter((v) => v.stage === "dev")).toHaveLength(6);
  expect(visits.filter((v) => v.stage === "review")).toHaveLength(6);
  expect(visits.filter((v) => v.stage === "build").map((v) => v.outcome)).toEqual(["next", "next", "next", "done"]);

  // A fresh dev session per item, and every prompt names the current item.
  const devSessions = [...new Set(prompts.filter((p) => p.stage === "dev").map((p) => p.session))];
  expect(devSessions).toHaveLength(3);
  const first = prompts.filter((p) => p.stage === "dev").map((p) => /## Current item: (\d) of 3/.exec(p.text)?.[1]);
  expect(first).toEqual(["1", "1", "2", "2", "3", "3"]);
  const item2 = prompts.find((p) => p.stage === "review" && p.text.includes("## Current item: 2 of 3"))!.text;
  expect(item2).toContain("Review the work for **this item only**");
  expect(item2).toContain("Done so far:\n1. Add the model");
  expect(item2).toContain("Still to come (not now):\n3. Add the UI");

  expect(store.log(run.id).filter((e) => e.stage === "build" && e.kind === "system").map((e) => e.body)).toEqual([
    "**build** · item 1 of 3: Add the model",
    "Item 1 is done. **build** · item 2 of 3: Add the API",
    "Item 2 is done. **build** · item 3 of 3: Add the UI",
    "Item 3 is done. **build**: all 3 items done.",
  ]);
});

const PHASED = `name: Phased
stages:
  plan:
    type: agent
    role: planner
    prompt: Plan it in steps.
    on: { planned: build }
  build:
    type: loop
    title: Build step by step
    on: { next: dev, done: final }
  dev:
    type: agent
    prompt: Build it.
    on: { submitted: review }
  review:
    type: agent
    role: reviewer
    prompt: Check this step.
    max_visits: 2
    on: { pass: build, fail: dev, exhausted: stuck }
  final:
    type: agent
    role: reviewer
    prompt: Review the whole change.
    max_visits: 3
    on: { pass: finish, fail: build, exhausted: stuck }
  finish: { type: end }
  stuck: { type: end, status: failure }
`;

test("the plan's steps feed the loop; a later reviewer's todos come back as fix items", async () => {
  const { engine, store, prompts } = await setup(PHASED);
  const run = await engine.createRun({ pipelineId: "p", title: "Webhooks", issue: "Retry failed webhooks." });
  const done = await until(engine, run.id, "succeeded", "failed");
  expect(done.status).toBe("succeeded");

  const items = done.meta!.loops!.build!.items;
  expect(items.map((i) => [i.source, i.status])).toEqual([
    ["plan", "done"],
    ["plan", "done"],
    ["plan", "done"],
    ["plan", "done"],
    ["fix", "done"],
    ["fix", "done"],
  ]);
  expect(items[0]!.text).toBe("Verify the subject against the address");
  expect(items.slice(4).map((i) => [i.text, i.by])).toEqual([
    ["Cite the demolition to the newspaper report", "final"],
    ["Name the street in the summary", "final"],
  ]);

  // The planner is told its steps are the loop's items; the final reviewer about todos.
  expect(prompts.find((p) => p.stage === "plan")!.text).toContain("are the work items of `build`");
  expect(prompts.find((p) => p.stage === "final")!.text).toContain("`todos`: when you send the work back to `build`");
  // Agents inside the loop see it; the final reviewer (outside) doesn't get an item section.
  expect(prompts.filter((p) => p.stage === "final").some((p) => p.text.includes("## Current item"))).toBe(false);
  expect(prompts.some((p) => p.stage === "dev" && p.text.includes("## Current item: 5 of 6 (a fix sent back by a later review)"))).toBe(true);

  expect(store.log(run.id).some((e) => e.body === "final sent the work back to **Build step by step** with 2 fix items.")).toBe(true);
  expect(store.visits(run.id).filter((v) => v.stage === "final").map((v) => v.outcome)).toEqual(["fail", "pass"]);
});

test("a human rejecting with a comment adds it as a fix item", async () => {
  const { engine, store } = await setup(`name: Gate
stages:
  build:
    type: loop
    items: [Add the flag]
    on: { next: dev, done: approve }
  dev:
    type: agent
    prompt: Build it.
    on: { submitted: build }
  approve:
    type: gate
    on: { pass: finish, fail: build }
  finish: { type: end }
`);
  const run = await engine.createRun({ pipelineId: "p", title: "Flag", issue: "Add a flag." });
  await until(engine, run.id, "waiting");
  const first = store.openAsks(run.id, "gate")[0]!.id;
  engine.decideGate(first, false, "Call it --dry-run, not --test.");
  const second = () => store.openAsks(run.id, "gate").find((a) => a.id !== first);
  for (let i = 0; i < 2000 && !second(); i++) await Bun.sleep(5);
  const items = engine.store.getRun(run.id)!.meta!.loops!.build!.items;
  expect(items.map((i) => [i.n, i.source, i.status])).toEqual([
    [1, "list", "done"],
    [2, "fix", "done"],
  ]);
  expect(items[1]!.text).toBe("Address the human's feedback:\n\nCall it --dry-run, not --test.");
  engine.decideGate(second()!.id, true, "");
  expect((await until(engine, run.id, "succeeded", "failed")).status).toBe("succeeded");
});

test("loop structure and diagnostics", () => {
  const p = loadPipeline(PHASED).pipeline!;
  expect(loopBody(p, "build")).toEqual(["dev", "review"]);
  // The loop bounds its own cycle: no "uncapped loop" note for it.
  expect(checkGraph(p).filter((d) => d.message.includes("has no max_visits"))).toEqual([]);

  const broken = loadPipeline(`name: Broken
stages:
  build:
    type: loop
    on: { next: dev, done: finish }
  dev:
    type: agent
    prompt: Build it.
    on: { submitted: finish }
  finish: { type: end }
`).pipeline!;
  const msgs = checkGraph(broken).map((d) => d.message);
  expect(msgs).toContain('nothing after "next" routes back to this loop, so it never moves on to the next item');
  expect(msgs).toContain("items: plan, but there is no planner stage; the whole issue becomes a single item");
});

test("sent back from outside mid-item, the loop resumes that item; fix items go before what's pending", async () => {
  const { engine, store } = await setup(`name: Resume
stages:
  build:
    type: loop
    items: [Part A, Part B]
    on: { next: dev, done: finish }
  dev:
    type: agent
    prompt: Build it.
    on: { submitted: review }
  review:
    type: agent
    role: reviewer
    prompt: Break it.
    max_visits: 1
    on: { pass: build, fail: dev, exhausted: approve }
  approve:
    type: gate
    on: { pass: finish, fail: build }
  finish: { type: end }
`);
  const run = await engine.createRun({ pipelineId: "p", title: "Resume", issue: "x" });
  await until(engine, run.id, "waiting");
  // The reviewer failed item 1 and its budget ran out, so the human was asked.
  engine.decideGate(store.openAsks(run.id, "gate")[0]!.id, false, "Use a map, not a list.");
  for (let i = 0; i < 2000 && !store.log(run.id).some((e) => e.body.includes("back to item 1")); i++) await Bun.sleep(5);
  await engine.cancel(run.id);
  const st = engine.store.getRun(run.id)!.meta!.loops!.build!;
  expect(st.items.map((i) => [i.n, i.text, i.source])).toEqual([
    [1, "Part A", "list"],
    [2, "Address the human's feedback:\n\nUse a map, not a list.", "fix"],
    [3, "Part B", "list"],
  ]);
  expect(store.log(run.id).find((e) => e.body.includes("back to item 1"))!.body).toBe("**build** · back to item 1 of 3, which wasn't finished: Part A");
});

test("a failing command outside the loop sends its output back as a fix item", async () => {
  const { engine } = await setup(`name: Cmd
stages:
  build:
    type: loop
    items: [Part A]
    on: { next: dev, done: tests }
  dev:
    type: agent
    prompt: Build it.
    on: { submitted: build }
  tests:
    type: command
    title: Test suite
    run: "echo 2 failing; exit 1"
    max_visits: 1
    on: { pass: finish, fail: build, exhausted: finish }
  finish: { type: end }
`);
  const run = await engine.createRun({ pipelineId: "p", title: "Cmd", issue: "x" });
  const done = await until(engine, run.id, "succeeded", "failed");
  const items = done.meta!.loops!.build!.items;
  expect(items.map((i) => [i.source, i.status])).toEqual([
    ["list", "done"],
    ["fix", "done"],
  ]);
  expect(items[1]!.text).toStartWith("Make Test suite pass: `echo 2 failing; exit 1` exit 1.");
  expect(items[1]!.text).toContain("2 failing");
});

const BRIEFED = (loopExtra: string, plannerExtra = "") => `name: Briefed
stages:
  plan:
    type: agent
    role: planner
    prompt: Plan it in steps.
${plannerExtra}    on: { planned: build }
  build:
    type: loop
${loopExtra}    on: { next: dev, done: finish }
  dev:
    type: agent
    prompt: Build it.
    on: { submitted: review }
  review:
    type: agent
    role: reviewer
    prompt: Check this step.
    on: { pass: build, fail: dev }
  finish: { type: end }
`;

test("the planner writes each step's instructions, limited to the stages it may brief; no extra agent runs", async () => {
  const { engine, prompts } = await setup(BRIEFED("    briefs_for: [dev]\n", "    max_plan_steps: 3\n"));
  const run = await engine.createRun({ pipelineId: "p", title: "Briefed", issue: "x" });
  const done = await until(engine, run.id, "succeeded", "failed");
  expect(done.status).toBe("succeeded");
  const items = done.meta!.loops!.build!.items;
  expect(items).toHaveLength(3); // max_plan_steps cut the mock's 4 steps
  expect(items[1]!.briefs).toEqual({ dev: 'Do "Read the city directories for its occupants" (from the plan).' });
  expect(items[1]!.briefsBy).toBe("plan");

  const planPrompt = prompts.find((p) => p.stage === "plan")!.text;
  expect(planPrompt).toContain("for these stages: `dev`.");
  expect(planPrompt).toContain("Write at most 3 steps.");
  const dev2 = prompts.find((p) => p.stage === "dev" && p.text.includes("## Current item: 2 of 3"))!.text;
  expect(dev2).toContain('### Your instructions for this item (from the plan)\n\nDo "Read the city directories for its occupants" (from the plan).');
  // The reviewer isn't in briefs_for: it gets the item, but no per-item instructions.
  const review2 = prompts.find((p) => p.stage === "review" && p.text.includes("## Current item: 2 of 3"))!.text;
  expect(review2).not.toContain("Your instructions for this item");
  // No briefing agent: nothing ran as the loop stage.
  expect(prompts.some((p) => p.stage === "build")).toBe(false);
});

test("item_briefs: agent — a briefing agent writes each item's instructions in one session", async () => {
  const { engine, store, prompts } = await setup(`name: Agent
stages:
  build:
    type: loop
    items: [Add the model, Add the API]
    item_briefs: agent
    prompt: Tell the developer which files to touch.
    on: { next: dev, done: finish }
  dev:
    type: agent
    prompt: Build it.
    on: { submitted: review }
  review:
    type: agent
    role: reviewer
    prompt: Check this step.
    on: { pass: build, fail: dev }
  finish: { type: end }
`);
  const run = await engine.createRun({ pipelineId: "p", title: "Agent", issue: "x" });
  const done = await until(engine, run.id, "succeeded", "failed");
  expect(done.status).toBe("succeeded");
  const briefing = prompts.filter((p) => p.stage === "build");
  expect(briefing).toHaveLength(2);
  expect(new Set(briefing.map((p) => p.session)).size).toBe(1); // one session across items
  expect(briefing[0]!.text).toContain("## Your instructions\n\nTell the developer which files to touch.");
  expect(briefing[1]!.text).toContain("## Item 2 of 2");
  expect(briefing[1]!.text).not.toContain("## Your instructions"); // not repeated: same session

  const items = done.meta!.loops!.build!.items;
  expect(items[1]!.briefsBy).toBe("agent");
  expect(Object.keys(items[1]!.briefs!)).toEqual(["dev", "review"]);
  const dev2 = prompts.find((p) => p.stage === "dev" && p.text.includes("## Current item: 2 of 2"))!.text;
  expect(dev2).toContain('### Your instructions for this item (from the briefing agent)\n\nFor "Add the API": research and write only this item');
  // The loop's prompt is for the briefing agent, not shown to the developer.
  expect(dev2).not.toContain("Tell the developer which files to touch.");
  expect(store.log(run.id).some((e) => e.stage === "build" && e.body.includes("- **dev**: For \"Add the API\""))).toBe(true);
});

test("item_briefs: agent skips the briefing agent for steps the plan already briefed", async () => {
  const { engine, prompts } = await setup(BRIEFED("    item_briefs: agent\n"));
  const run = await engine.createRun({ pipelineId: "p", title: "Skip", issue: "x" });
  const done = await until(engine, run.id, "succeeded", "failed");
  expect(done.status).toBe("succeeded");
  expect(done.meta!.loops!.build!.items.every((i) => i.briefsBy === "plan")).toBe(true);
  expect(prompts.some((p) => p.stage === "build")).toBe(false);
});

test("brief limits are checked in the editor", () => {
  const p = loadPipeline(`name: Limits
stages:
  plan:
    type: agent
    role: planner
    prompt: Plan.
    briefs_for: [dev, nope]
    on: { planned: build }
  build:
    type: loop
    items: [A]
    briefs_for: [dev, finish]
    on: { next: dev, done: finish }
  dev:
    type: agent
    prompt: Build it.
    on: { submitted: build }
  finish: { type: end }
`).pipeline!;
  const msgs = checkGraph(p).map((d) => d.message);
  expect(msgs).toContain('briefs_for: "nope" is not an agent stage');
  expect(msgs).toContain('briefs_for: "finish" is not an agent stage inside this loop');
  expect(msgs).toContain("a fixed list has no plan to brief its items: use item_briefs: agent or none");
});
