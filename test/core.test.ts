import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { edges } from "../src/core/graph";
import { permissionRules, stageOutcomes } from "../src/core/schema";
import {
  addStage,
  loadPipeline,
  removeStage,
  renameStage,
  serialize,
  setLayout,
  setRoute,
  setStageField,
} from "../src/core/yamlio";

const example = readFileSync(join(import.meta.dir, "fixtures/round-trip.yaml"), "utf8");

describe("schema", () => {
  test("example pipeline is valid with no errors", () => {
    const { pipeline, diagnostics } = loadPipeline(example);
    expect(pipeline).toBeDefined();
    expect(diagnostics.filter((d) => d.severity === "error")).toEqual([]);
    expect(Object.keys(pipeline!.stages)).toContain("spec_review");
    expect(pipeline!.stages.spec_review!.type).toBe("agent");
  });

  test("defaults are applied", () => {
    const { pipeline } = loadPipeline("name: x\nstages:\n  a: { type: agent, prompt: hi }\n");
    const a = pipeline!.stages.a!;
    expect(a.type === "agent" && a.role).toBe("worker");
    expect(pipeline!.article.revisions).toBe(true);
    expect(pipeline!.article.place).toBe(true);
    expect(pipeline!.limits.max_steps).toBeUndefined();
  });

  test("reviewer outcomes come from verdicts", () => {
    const { pipeline } = loadPipeline(
      "name: x\nstages:\n  r: { type: agent, role: reviewer, prompt: p, verdicts: [pass, fail, needs_docs] }\n",
    );
    expect(stageOutcomes(pipeline!.stages.r!)).toEqual(["pass", "fail", "needs_docs", "error", "exhausted"]);
  });

  test("permission presets expand to V2 rules", () => {
    expect(permissionRules("read_only").map((r) => `${r.action}:${r.effect}`)).toEqual([
      "edit:deny",
      "shell:deny",
      "external_directory:deny",
    ]);
    expect(permissionRules("full")).toEqual([]);
  });
});

describe("diagnostics", () => {
  test("yaml syntax errors carry a line", () => {
    const { diagnostics, pipeline } = loadPipeline("name: x\nstages:\n  a: [unclosed\n");
    expect(pipeline).toBeUndefined();
    expect(diagnostics[0]!.severity).toBe("error");
    expect(diagnostics[0]!.line).toBeGreaterThan(0);
  });

  test("schema errors point at the offending node", () => {
    const { diagnostics } = loadPipeline("name: x\nstages:\n  a:\n    type: agent\n    role: boss\n    prompt: p\n");
    const d = diagnostics.find((x) => x.path.join(".") === "stages.a.role")!;
    expect(d).toBeDefined();
    expect(d.line).toBe(5);
    expect(d.stage).toBe("a");
  });

  test("graph checks: unknown target, invalid outcome, unrouted, unreachable, uncapped loop", () => {
    const text = `name: x
stages:
  dev: { type: agent, prompt: p, on: { submitted: rev, pass: nowhere } }
  rev: { type: agent, role: reviewer, prompt: p, on: { fail: dev } }
  orphan: { type: end }
`;
    const msgs = loadPipeline(text).diagnostics.map((d) => `${d.severity}:${d.stage}:${d.message}`);
    expect(msgs.some((m) => m.startsWith("error:dev:") && m.includes("unknown stage"))).toBe(true);
    expect(msgs.some((m) => m.startsWith("error:dev:") && m.includes('never produces "pass"'))).toBe(true);
    expect(msgs.some((m) => m.startsWith("warning:rev:") && m.includes('"pass" has no route'))).toBe(true);
    expect(msgs.some((m) => m.startsWith("warning:orphan:") && m.includes("unreachable"))).toBe(true);
    expect(msgs.some((m) => m.startsWith("warning:") && m.includes("loop dev → rev") && m.includes("set max_visits"))).toBe(true);
    // A person answering each round bounds a cycle as much as a visit cap.
    const asked = loadPipeline(`name: y
stages:
  q: { type: ask, prompt: p, choices: { done: Finish, search: Search }, on: { done: d, search: s } }
  s: { type: vars, set: { x: [a] }, on: { done: q } }
  d: { type: end }
`).diagnostics.map((d) => d.message);
    expect(asked.some((m) => m.includes("has no max_visits"))).toBe(false);
  });
});

describe("round-trip edits keep comments", () => {
  test("no-op round trip is byte-identical", () => {
    const { doc } = loadPipeline(example);
    expect(serialize(doc)).toBe(example);
  });

  test("routing edit touches only that line", () => {
    const { doc } = loadPipeline(example);
    setRoute(doc, "tests", "fail", "spec_review");
    const out = serialize(doc);
    expect(out).toContain("# A planner studies the code and this pipeline");
    expect(out).toContain("worktree: true # every run gets its own branch and worktree");
    expect(out).toContain("context: fresh # judge each round");
    expect(out).toContain("on: { pass: spec_review, fail: spec_review, exhausted: human_merge }");
    const changed = diffLines(example, out);
    expect(changed).toHaveLength(1);
  });

  test("rename updates routes, start and layout but keeps order", () => {
    const { doc } = loadPipeline(example + "ui:\n  layout:\n    dev: [0, 0]\n");
    renameStage(doc, "dev", "developer");
    const out = serialize(doc);
    const p = loadPipeline(out).pipeline!;
    expect(Object.keys(p.stages)[1]).toBe("developer");
    expect(edges(p).filter((e) => e.to === "developer").length).toBe(5);
    expect(p.ui!.layout!.developer).toEqual([0, 0]);
    expect(out).toContain("# A planner studies the code and this pipeline");
  });

  test("add, edit and remove a stage", () => {
    const { doc } = loadPipeline(example);
    addStage(doc, "security", { type: "agent", role: "reviewer", prompt: "Look for\ninjection bugs", on: { pass: "docs" } });
    setRoute(doc, "quality_review", "pass", "security");
    setStageField(doc, "security", "permissions", "read_only");
    let out = serialize(doc);
    expect(out).toContain("prompt: |\n      Look for\n      injection bugs");
    let res = loadPipeline(out);
    expect(res.diagnostics.filter((d) => d.severity === "error")).toEqual([]);
    const qr0 = res.pipeline!.stages.quality_review!;
    expect(qr0.type === "agent" && qr0.on.pass).toBe("security");

    removeStage(res.doc, "security");
    out = serialize(res.doc);
    res = loadPipeline(out);
    expect(res.pipeline!.stages.security).toBeUndefined();
    const qr = res.pipeline!.stages.quality_review!;
    expect(qr.type !== "end" && qr.on.pass).toBeUndefined();
  });

  test("layout is stored as compact pairs and pruned", () => {
    const { doc } = loadPipeline(example);
    setLayout(doc, { dev: [10.4, 20.6], ghost: [1, 1] });
    const out = serialize(doc);
    expect(out).toContain("dev: [ 10, 21 ]");
    expect(out).not.toContain("ghost");
  });
});

function diffLines(a: string, b: string): string[] {
  const al = a.split("\n");
  const bl = b.split("\n");
  return bl.filter((line, i) => al[i] !== line);
}
