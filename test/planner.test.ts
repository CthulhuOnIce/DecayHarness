import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MockBackend, type MockScript } from "../src/backends/mock";
import type { SessionSpec } from "../src/backends/types";
import type { Run, RunStatus } from "../src/core/types";
import { Engine } from "../src/engine/engine";
import { PipelineRepo } from "../src/engine/pipelines";
import { Store } from "../src/engine/store";
import { createApp } from "../src/server/app";

const cleanups: (() => void | Promise<void>)[] = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
});

async function setup(yaml: string, script: MockScript, specs: SessionSpec[] = []) {
  const root = mkdtempSync(join(tmpdir(), "gauntlet-plan-"));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  const repo = join(root, "repo");
  await Bun.$`mkdir -p ${repo} && cd ${repo} && git init -q -b main && git -c user.name=t -c user.email=t@t commit -q --allow-empty -m init`.quiet();
  const pipelines = new PipelineRepo(join(root, "pipelines"));
  pipelines.write("p", yaml);
  const store = new Store();
  const backend = new MockBackend({ script });
  const create = backend.createSession.bind(backend);
  backend.createSession = async (s) => (specs.push(s), create(s));
  const engine = new Engine({ store, backend, pipelines, dataDir: join(root, "data"), defaultRepo: repo });
  await engine.start();
  cleanups.push(() => engine.stop());
  return { engine, store };
}

async function until(engine: Engine, id: string, ...status: RunStatus[]): Promise<Run> {
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    const run = engine.store.getRun(id)!;
    if (status.includes(run.status)) return run;
    await Bun.sleep(5);
  }
  throw new Error(`run stuck in ${engine.store.getRun(id)!.status}: ${engine.store.log(id).slice(-2).map((e) => e.body).join(" | ")}`);
}

const PLANNED = `name: Planned
stages:
  plan:
    type: agent
    title: Planner
    role: planner
    prompt: Plan the work.
    on: { planned: dev }
  dev:
    type: agent
    title: Developer
    prompt: Build it.
    on: { submitted: tests }
  tests:
    type: command
    run: "exit 0"
    on: { pass: review, fail: dev }
  review:
    type: agent
    title: Reviewer
    role: reviewer
    verdicts: [pass, fail, replan]
    prompt: Break it.
    max_visits: 3
    on: { pass: done, fail: dev, replan: plan }
  done: { type: end }
`;

const role = (text: string) =>
  text.includes("call the `gauntlet_plan` tool") ? "planner" : text.includes("call the `gauntlet_verdict` tool") || text.includes("call `gauntlet_verdict`") ? "reviewer" : "worker";

describe("planner", () => {
  test("sees the pipeline, briefs each agent, and re-plans with the run's history", async () => {
    const prompts: Record<string, string[]> = { planner: [], worker: [], reviewer: [] };
    const replies: string[] = [];
    let reviews = 0;
    const script: MockScript = async (t) => {
      // Round > 1 prompts no longer restate the protocol; route by stage id instead.
      const r = t.stage === "plan" ? "planner" : t.stage === "review" ? "reviewer" : "worker";
      prompts[r]!.push(t.text);
      if (r === "planner") {
        replies.push(
          await t.hooks.tool(t.runId, "gauntlet_plan", {
            summary: `Plan v${prompts.planner!.length}`,
            plan: `## Approach v${prompts.planner!.length}\n\nDo it in small steps.`,
            steps: ["Write tests", "Implement"],
            briefs: { dev: "Start with the failing test.", review: "Check the retry limit is enforced.", tests: "commands can't be briefed", bogus: "x" },
          }),
        );
      } else if (r === "reviewer") {
        reviews++;
        await t.hooks.tool(t.runId, "gauntlet_verdict", reviews === 1 ? { verdict: "replan", summary: "The approach can't meet the spec." } : { verdict: "pass", summary: "ok" });
      } else {
        await t.hooks.tool(t.runId, "gauntlet_plan", { plan: "x", steps: [] }).then((m) => replies.push(m));
        await t.hooks.tool(t.runId, "gauntlet_submit", { summary: "done" });
      }
    };
    const specs: SessionSpec[] = [];
    const { engine, store } = await setup(PLANNED, script, specs);
    const run = await engine.createRun({ pipelineId: "p", title: "Retry webhooks", issue: "Retry failed deliveries." });
    await until(engine, run.id, "succeeded");

    // The planner sees every stage, its job and its routes.
    const first = prompts.planner![0]!;
    expect(first).toContain("## The pipeline you are planning for");
    expect(first).toContain("Happy path: **plan (you)** → dev → tests → review → done");
    expect(first).toContain("### `review` · Reviewer\n_reviewer agent, read-only, at most 3 visits_");
    expect(first).toContain("Routes: pass → done, fail → dev, replan → plan");
    expect(first).toContain("Runs: `exit 0` — exit 0 passes");
    expect(first).toContain("keyed by stage id (`dev`, `review`)");
    expect(first).not.toContain("## Execution so far");

    // Planner and reviewer default to read-only; the worker has full access.
    expect(specs.find((s) => s.stage === "plan")!.permissions.map((p) => p.action)).toEqual(["edit", "shell", "external_directory"]);
    expect(specs.find((s) => s.stage === "dev")!.permissions).toEqual([]);

    // Unknown and non-agent stages can't be briefed; the reply says so.
    expect(replies[0]).toContain("with briefs for dev, review");
    expect(replies[0]).toContain("Ignored briefs for stages you can't brief: tests, bogus (whole-run briefs: dev, review; per-step: none).");
    // Workers can't publish plans.
    expect(replies[1]).toContain("finish with gauntlet_submit instead of gauntlet_plan");

    // Each agent gets the plan plus only its own brief.
    const dev1 = prompts.worker![0]!;
    expect(dev1).toContain("## Current plan (by Planner)");
    expect(dev1).toContain("## Approach v1");
    expect(dev1).toContain("## Steps\n\n1. Write tests\n2. Implement");
    expect(dev1).toContain("## Your brief from the planner\n\nStart with the failing test.");
    expect(dev1).not.toContain("Check the retry limit");
    expect(prompts.reviewer![0]).toContain("## Your brief from the planner\n\nCheck the retry limit is enforced.");

    // The reviewer's "replan" sends the planner the run's history.
    const second = prompts.planner![1]!;
    expect(second).toContain("## Execution so far");
    expect(second).toContain("`review` (Reviewer) round 1 → **replan**");
    expect(second).toContain("The approach can't meet the spec.");
    expect(second).not.toContain("## The pipeline you are planning for"); // persistent session already has it

    // The developer is told the plan changed.
    expect(prompts.worker![1]).toContain("## New plan (by Planner)");
    expect(prompts.worker![1]).toContain("## Approach v2");

    const plans = store.log(run.id).filter((e) => e.kind === "plan");
    expect(plans).toHaveLength(2);
    expect(plans[1]!.data!.briefs).toEqual({ dev: "Start with the failing test.", review: "Check the retry limit is enforced." });
    expect(plans[1]!.outcome).toBe("planned");
  });

  test("validation: planner and reviewer outcomes", async () => {
    const { loadPipeline } = await import("../src/core/yamlio");
    const bad = loadPipeline("name: x\nstages:\n  p: { type: agent, role: planner, prompt: p, on: { submitted: p } }\n");
    expect(bad.diagnostics.some((d) => d.message.includes('never produces "submitted"') && d.message.includes("planned"))).toBe(true);
  });
});

describe("agents asking the human", () => {
  const ASK = `name: Ask
stages:
  dev:
    type: agent
    prompt: Build it.
    nudges: 0
    on: { submitted: done }
  done: { type: end }
`;

  test("an agent pauses, the run waits, and the answer resumes the same session", async () => {
    const texts: string[] = [];
    const replies: string[] = [];
    const script: MockScript = async (t) => {
      texts.push(t.text);
      if (texts.length === 1) {
        replies.push(await t.hooks.tool(t.runId, "gauntlet_ask", { question: "Postgres or SQLite?", context: "Both work.", options: ["Postgres", "SQLite"] }));
        // Finishing while a question is open is refused.
        replies.push(await t.hooks.tool(t.runId, "gauntlet_submit", { summary: "too early" }));
        return { lastText: "Waiting." };
      }
      await t.hooks.tool(t.runId, "gauntlet_submit", { summary: "Used SQLite as asked." });
    };
    const { engine, store } = await setup(ASK, script);
    const run = await engine.createRun({ pipelineId: "p", title: "t", issue: "i" });
    await until(engine, run.id, "waiting");

    expect(replies[0]).toContain("End your turn now");
    expect(replies[1]).toContain("unanswered question");
    const [q] = store.openAsks(run.id, "question");
    expect(q!.body).toBe("Postgres or SQLite?");
    expect(q!.data).toMatchObject({ context: "Both work.", options: ["Postgres", "SQLite"] });
    const posted = store.log(run.id).find((e) => e.kind === "question")!;
    expect(posted.author).toBe("dev");
    expect(posted.data!.askId).toBe(q!.id);

    engine.answerQuestion(q!.id, "SQLite, please.");
    const done = await until(engine, run.id, "succeeded");
    expect(done.status).toBe("succeeded");
    // Asking doesn't use up nudges (nudges: 0), and the answer arrives as the next message.
    expect(texts).toHaveLength(2);
    expect(texts[1]).toContain("## The human answered");
    expect(texts[1]).toContain("**Q:** Postgres or SQLite?\n\n**A:** SQLite, please.");
    const kinds = store.log(run.id).map((e) => e.kind);
    expect(kinds.indexOf("answer")).toBeGreaterThan(kinds.indexOf("question"));
    expect(store.activity(run.id, { stage: "dev" }).filter((a) => a.kind === "prompt").map((a) => a.title)).toEqual(["Round 1", "Answers"]);
    expect(() => engine.answerQuestion(q!.id, "again")).toThrow(/already answered/);
  });

  test("ask_human: false and max_questions", async () => {
    const replies: string[] = [];
    const yaml = ASK.replace("nudges: 0", "nudges: 0\n    max_questions: 1");
    let n = 0;
    const script: MockScript = async (t) => {
      n++;
      if (n === 1) {
        replies.push(await t.hooks.tool(t.runId, "gauntlet_ask", { question: "first?" }));
        return;
      }
      replies.push(await t.hooks.tool(t.runId, "gauntlet_ask", { question: "second?" }));
      await t.hooks.tool(t.runId, "gauntlet_submit", { summary: "ok" });
    };
    const { engine, store } = await setup(yaml, script);
    const run = await engine.createRun({ pipelineId: "p", title: "t", issue: "i" });
    await until(engine, run.id, "waiting");
    engine.answerQuestion(store.openAsks(run.id, "question")[0]!.id, "yes");
    await until(engine, run.id, "succeeded");
    expect(replies[1]).toContain("used all 1 questions");

    const off: string[] = [];
    const { engine: e2 } = await setup(ASK.replace("nudges: 0", "nudges: 0\n    ask_human: false"), async (t) => {
      off.push(t.text);
      off.push(await t.hooks.tool(t.runId, "gauntlet_ask", { question: "?" }));
      await t.hooks.tool(t.runId, "gauntlet_submit", { summary: "ok" });
    });
    const r2 = await e2.createRun({ pipelineId: "p", title: "t", issue: "i" });
    await until(e2, r2.id, "succeeded");
    expect(off[0]).not.toContain("gauntlet_ask");
    expect(off[1]).toContain("disabled for this stage");
  });

  test("answer while paused is delivered on resume; force and cancel close questions", async () => {
    const texts: string[] = [];
    const script: MockScript = async (t) => {
      texts.push(t.text);
      if (texts.length === 1) {
        await t.hooks.tool(t.runId, "gauntlet_ask", { question: "Which region?" });
        return;
      }
      await t.hooks.tool(t.runId, "gauntlet_submit", { summary: "ok" });
    };
    const { engine, store } = await setup(ASK, script);
    const run = await engine.createRun({ pipelineId: "p", title: "t", issue: "i" });
    await until(engine, run.id, "waiting");
    engine.pause(run.id, true);
    await until(engine, run.id, "paused");
    await Bun.sleep(20);
    engine.answerQuestion(store.openAsks(run.id, "question")[0]!.id, "eu-west");
    expect(store.getRun(run.id)!.status).toBe("paused");
    engine.resume(run.id);
    await until(engine, run.id, "succeeded");
    // The resumed round re-prompts the same session and carries the answer.
    expect(texts).toHaveLength(2);
    expect(texts[1]).toContain("**A:** eu-west");

    // Forcing an outcome while an agent waits on the human ends the wait.
    const r2 = await engine.createRun({ pipelineId: "p", title: "t2", issue: "i" });
    texts.length = 0;
    await until(engine, r2.id, "waiting");
    engine.force(r2.id, "submitted", "Skip it");
    await until(engine, r2.id, "succeeded");
    expect(store.asks(r2.id, "question")[0]!.answer).toContain("skipped");

    // Cancelling closes open questions.
    const r3 = await engine.createRun({ pipelineId: "p", title: "t3", issue: "i" });
    texts.length = 0;
    await until(engine, r3.id, "waiting");
    await engine.cancel(r3.id);
    expect(store.openAsks(r3.id)).toHaveLength(0);
    expect(() => engine.answerQuestion(store.asks(r3.id, "question")[0]!.id, "late")).toThrow();
  });

  test("HTTP: answer a question", async () => {
    let n = 0;
    const { engine, store } = await setup(ASK, async (t) => {
      if (++n === 1) return void (await t.hooks.tool(t.runId, "gauntlet_ask", { question: "ok?" }));
      await t.hooks.tool(t.runId, "gauntlet_submit", { summary: "ok" });
    });
    const app = createApp(engine, { version: "t", trustAll: true });
    const run = await engine.createRun({ pipelineId: "p", title: "t", issue: "i" });
    await until(engine, run.id, "waiting");
    const q = store.openAsks(run.id, "question")[0]!;
    const res = await app.request(`/api/asks/${q.id}/answer`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ answer: "go ahead" }) });
    expect(res.status).toBe(200);
    await until(engine, run.id, "succeeded");
    const empty = await app.request(`/api/asks/${q.id}/answer`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ answer: "" }) });
    expect(empty.status).toBe(400);
  });
});

export { role };
