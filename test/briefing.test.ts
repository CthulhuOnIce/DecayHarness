// What agents are sent: the stable part first, an outline for planners, and only the changes on later turns.
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { MockBackend, type MockScript } from "../src/backends/mock";
import { loadPipeline } from "../src/core/yamlio";
import { CACHE_BREAK, composePrompt } from "../src/engine/prompts";
import { setup, until } from "./helpers";

const BUNDLE = readFileSync(join(import.meta.dir, "fixtures/palace-theater.json"), "utf8");

const PIPE = `name: Reviewed
opencode: { model: mock/smart-2 }
stages:
  write: { type: agent, role: worker, title: Writer, prompt: Write it., context: persistent, on: { submitted: review } }
  review: { type: agent, role: reviewer, title: Fact-checker, prompt: Check it., context: fresh, on: { pass: done, fail: write } }
  done: { type: end }
`;

test("a writer's later turn and a fresh reviewer's second look get the changes, not the whole bundle", async () => {
  const prompts: { stage: string; text: string }[] = [];
  let reviews = 0;
  const script: MockScript = async (t) => {
    prompts.push({ stage: t.stage, text: t.text });
    if (t.stage === "write") {
      if (t.turn === 1) await t.hooks.tool(t.runId, "decay_write", { file: "bundle.json", content: BUNDLE });
      else await t.hooks.tool(t.runId, "decay_edit", { ops: [{ op: "set", path: "pages[0].summary", value: "A movie palace on Broadway, opened 1925." }] });
      await t.hooks.tool(t.runId, "decay_submit", { summary: "Done." });
    } else {
      reviews++;
      await t.hooks.tool(t.runId, "decay_verdict", reviews === 1 ? { verdict: "fail", summary: "Summary too thin.", findings: [{ severity: "major", path: "pages[0].summary", issue: "The summary says nothing about when it opened." }] } : { verdict: "pass", summary: "Good." });
    }
  };
  const { engine } = await setup(PIPE, new MockBackend({ script }));
  const run = await engine.createRun({ pipelineId: "p", title: "Palace Theater", issue: "791 Broadway" });
  expect((await until(engine, run.id, "succeeded", "failed")).status).toBe("succeeded");

  const writes = prompts.filter((p) => p.stage === "write");
  const reviewsSeen = prompts.filter((p) => p.stage === "review");
  expect(writes).toHaveLength(2);
  expect(reviewsSeen).toHaveLength(2);
  // First looks: the whole bundle.
  expect(reviewsSeen[0]!.text).toContain("## The article now: `bundle.json`");
  // The writer's second turn: what changed since its last turn (nothing it didn't do), not the bundle again.
  expect(writes[1]!.text).toContain("what changed since your last turn");
  expect(writes[1]!.text).not.toContain("## The article now");
  // The fresh reviewer's second look: the change, and what it found last time.
  const second = reviewsSeen[1]!.text;
  expect(second).toContain("what changed since the last review");
  expect(second).toContain("~ pages[0].summary: \"A movie palace on Broadway, opened 1925.\"");
  expect(second).toContain("The summary says nothing about when it opened.");
  expect(second).not.toContain("## The article now");
  expect(second.length).toBeLessThan(reviewsSeen[0]!.text.length - 5000);
});

test("first turns put the stable part first; planners get an outline of a long bundle", () => {
  const p = loadPipeline(readFileSync(join(import.meta.dir, "../pipelines/article.yaml"), "utf8")).pipeline!;
  const big = JSON.parse(BUNDLE);
  big.pages[0].article.body = `${big.pages[0].article.body}\n\n${"More history. ".repeat(800)}`;
  const bundle = JSON.stringify(big, null, 2);
  const base = { pipeline: p, firstTurn: true, visit: 1, log: [], article: { dir: "/a", bundle, images: "", exists: true }, plan: null, history: [] };
  const runA = { id: "a", title: "Palace Theater", issue: "791 Broadway", workspace: "/articles/palace" } as never;
  const runB = { id: "b", title: "Hotel Gary", issue: "600 Broadway", workspace: "/articles/hotel" } as never;
  const plan = composePrompt({ ...base, run: runA, stageId: "plan", stage: p.stages.plan as never } as never);
  const planB = composePrompt({ ...base, run: runB, stageId: "plan", stage: p.stages.plan as never } as never);
  // The part before the break is the same for every article.
  expect(plan.indexOf(CACHE_BREAK)).toBeGreaterThan(1000);
  expect(plan.slice(0, plan.indexOf(CACHE_BREAK))).toBe(planB.slice(0, planB.indexOf(CACHE_BREAK)));
  expect(plan.slice(0, plan.indexOf(CACHE_BREAK))).not.toContain("Palace");
  // The planner sees an outline of a long bundle, the writer the bundle.
  expect(plan).toContain("(outline,");
  expect(plan).not.toContain("More history. More history.");
  const write = composePrompt({ ...base, run: runA, stageId: "write", stage: p.stages.write as never } as never);
  expect(write).toContain("More history. More history.");
  expect(plan.length).toBeLessThan(write.length - 8000);
});
