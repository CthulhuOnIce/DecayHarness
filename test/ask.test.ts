import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { NoBackend } from "../src/backends/none";
import { checkGraph } from "../src/core/graph";
import { stageOutcomes } from "../src/core/schema";
import type { AskForm } from "../src/core/types";
import { loadPipeline } from "../src/core/yamlio";
import { choicesToText, textToChoices } from "../web/src/lib/cases-text";
import { fakeWeb } from "./fake-web";
import { setup, until } from "./helpers";
import { garyEditions } from "./polkadot-fixture";

const YAML = `
name: Ask
stages:
  seed:
    type: vars
    set: { names: ["Smith Jno A", "J. Smith", "John A. Smith"] }
    on: { done: what }
  what:
    type: ask
    title: What to look for
    prompt: "Search which of \${names}?"
    input: { var: query, label: Search for, default: "\${names:first}", required: true }
    pick: { var: forms, from: "\${names}", min: 1 }
    choices: { search: Search, done: Finish }
    on: { search: searched, done: finished }
  searched: { type: end, title: searched, status: success }
  finished: { type: end, title: finished, status: success }
`;

/** The next open question (not the one just answered). */
let answered = "";
async function waitAsk(engine: Awaited<ReturnType<typeof setup>>["engine"], runId: string) {
  for (let i = 0; i < 400; i++) {
    const open = engine.store.openAsks(runId, "gate").find((a) => a.id !== answered);
    if (open && engine.store.getRun(runId)?.status === "waiting") {
      answered = open.id;
      return open;
    }
    const st = engine.store.getRun(runId)?.status;
    if (st === "failed" || st === "succeeded") throw new Error(`the run ${st} at ${engine.store.getRun(runId)?.stage}`);
    await Bun.sleep(10);
  }
  throw new Error("no question came");
}

test("an ask stage shows a box, a list to tick and its buttons; the answers become variables and the button the route", async () => {
  const { engine } = await setup({ p: YAML }, new NoBackend());
  const run = await engine.createRun({ pipelineId: "p", title: "Looking", issue: "" });
  const ask = await waitAsk(engine, run.id);
  expect(ask.body).toBe("Search which of Smith Jno A; J. Smith; John A. Smith?");
  expect(ask.data?.form as AskForm).toEqual({
    input: { var: "query", label: "Search for", value: "Smith Jno A", required: true, split: "lines" },
    pick: { var: "forms", options: ["Smith Jno A", "J. Smith", "John A. Smith"], ticked: ["Smith Jno A", "J. Smith", "John A. Smith"], min: 1 },
    choices: [
      { id: "search", label: "Search" },
      { id: "done", label: "Finish" },
    ],
  });
  // Checked before it goes on: a choice it hasn't, an empty box, too few ticks.
  expect(() => engine.decideGate(ask.id, true, "", { choice: "nope", text: "x" })).toThrow("isn't one of the choices");
  expect(() => engine.decideGate(ask.id, true, "", { choice: "search", text: "  " })).toThrow("Search for is needed");
  expect(() => engine.decideGate(ask.id, true, "", { choice: "search", text: "x", picked: [] })).toThrow("tick at least 1");

  engine.decideGate(ask.id, true, "", { choice: "search", text: "John A. Smith\n\n900 Broadway ", picked: ["Smith Jno A", "John A. Smith", "Not offered"] });
  const done = await until(engine, run.id, "succeeded", "failed");
  expect(done.stage).toBe("searched");
  const vars = engine.runVariables(run.id)[""]!;
  expect(vars.query).toEqual(["John A. Smith", "900 Broadway"]);
  expect(vars.forms).toEqual(["Smith Jno A", "John A. Smith"]); // only what was offered
  const line = engine.store.log(run.id).find((e) => e.kind === "gate")!;
  expect(line.outcome).toBe("search");
  expect(line.body).toContain("**Search**.");
  expect(line.body).toContain("Search for: “John A. Smith”, “900 Broadway”");
  expect(line.body).toContain("Ticked 2 of 3 (left out “J. Smith”)");
});

test("an ask answered as a gate (approve or not) takes its first or last button; forcing takes any", async () => {
  const { engine } = await setup({ p: YAML.replace("required: true", "required: false") }, new NoBackend());
  const a = await engine.createRun({ pipelineId: "p", title: "A", issue: "" });
  engine.decideGate((await waitAsk(engine, a.id)).id, false, "");
  expect((await until(engine, a.id, "succeeded", "failed")).stage).toBe("finished");
  const b = await engine.createRun({ pipelineId: "p", title: "B", issue: "" });
  await waitAsk(engine, b.id);
  engine.force(b.id, "done", "skip");
  expect((await until(engine, b.id, "succeeded", "failed")).stage).toBe("finished");
});

test("an ask's outcomes are its buttons (or answered); the editor's text form for them", () => {
  const { pipeline } = loadPipeline(YAML);
  expect(stageOutcomes(pipeline!.stages.what!)).toEqual(["search", "done", "exhausted"]);
  expect(checkGraph(pipeline!)).toEqual([]);
  const plain = loadPipeline("name: x\nstages:\n  a: { type: ask, prompt: Go?, on: { answered: b } }\n  b: { type: end }\n").pipeline!;
  expect(stageOutcomes(plain.stages.a!)).toEqual(["answered", "exhausted"]);
  expect(loadPipeline("name: x\nstages:\n  a: { type: ask, choices: { exhausted: x }, on: {} }\n").diagnostics.length).toBeGreaterThan(0);
  const { choices, errors } = textToChoices("search = Search again\nnew_search\nexhausted = no\nBad Line");
  expect(choices).toEqual({ search: "Search again", new_search: "New search" });
  expect(errors).toHaveLength(2);
  expect(textToChoices(choicesToText(choices)).choices).toEqual(choices);
});

test("the bundled search pipeline: ask, every printed form, untick some, search, ask again, finish", async () => {
  const web = fakeWeb();
  const yaml = readFileSync(join(import.meta.dir, "../pipelines/search.yaml"), "utf8");
  const { engine } = await setup({ p: yaml }, new NoBackend(), { fetch: web.fetchFn });
  engine.corpus.link(garyEditions(mkdtempSync(join(tmpdir(), "polkadot-"))), "gary-directories");
  const run = await engine.createRun({ pipelineId: "p", title: "Searching", issue: "" });

  let ask = await waitAsk(engine, run.id);
  expect(ask.stage).toBe("query");
  engine.decideGate(ask.id, true, "", { choice: "search", text: "John A. Smith" });

  ask = await waitAsk(engine, run.id);
  expect(ask.stage).toBe("choose");
  const options = (ask.data!.form as AskForm).pick!.options;
  expect(options).toEqual(expect.arrayContaining(["John A. Smith", "Smith Jno A", "J. Smith"]));
  engine.decideGate(ask.id, true, "", { choice: "search", picked: options.filter((o) => o !== "J. Smith") });

  ask = await waitAsk(engine, run.id);
  expect(ask.stage).toBe("results");
  expect(ask.body).toContain("The results for John A. Smith");
  const hits = engine.research(run.id);
  const smith = hits.find((h) => h.source === "corpus" && /Smith Jno A/.test(h.item.title));
  expect(smith?.relevanceBy).toBe("name");
  expect(hits.some((h) => /Smithers/.test(h.item.title) && h.relevanceBy)).toBe(false);
  expect(engine.runVariables(run.id)[""]!.search_terms).not.toContain("J. Smith");

  // Again, with the last search in the box.
  engine.decideGate(ask.id, true, "", { choice: "again" });
  ask = await waitAsk(engine, run.id);
  expect(ask.stage).toBe("query");
  expect((ask.data!.form as AskForm).input!.value).toBe("John A. Smith");
  engine.decideGate(ask.id, true, "", { choice: "search", text: "791 Broadway" });
  ask = await waitAsk(engine, run.id);
  engine.decideGate(ask.id, true, "", { choice: "search" }); // every form ticked, as offered
  ask = await waitAsk(engine, run.id);
  expect(engine.research(run.id).some((h) => h.source === "corpus" && /Palace Theatre.*791/i.test(h.item.title))).toBe(true);
  engine.decideGate(ask.id, true, "", { choice: "done" });
  expect((await until(engine, run.id, "succeeded", "failed")).stage).toBe("done");
});
