import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MockBackend } from "../src/backends/mock";
import { Engine } from "../src/engine/engine";
import { PipelineRepo } from "../src/engine/pipelines";
import { Store } from "../src/engine/store";
import { createApp } from "../src/server/app";

const cleanups: (() => void | Promise<void>)[] = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
});

const PIPELINE = `name: Exported
stages:
  plan: { type: agent, title: Planner, role: planner, prompt: Plan it., on: { planned: dev } }
  dev: { type: agent, title: Developer, prompt: Build it., on: { submitted: review } }
  review: { type: agent, title: Reviewer, role: reviewer, prompt: Break it., on: { pass: approve, fail: dev } }
  approve: { type: gate, title: Approval, on: { pass: done, fail: dev } }
  done: { type: end }
`;

test("the PR conversation exports as markdown", async () => {
  const root = mkdtempSync(join(tmpdir(), "gauntlet-export-"));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  const repo = join(root, "app");
  await Bun.$`mkdir -p ${repo} && cd ${repo} && git init -q -b main && git -c user.name=t -c user.email=t@t commit -q --allow-empty -m init`.quiet();
  const pipelines = new PipelineRepo(join(root, "pipelines"));
  pipelines.write("p", PIPELINE);
  const engine = new Engine({ store: new Store(), backend: new MockBackend(), pipelines, dataDir: join(root, "data"), defaultRepo: repo });
  await engine.start();
  cleanups.push(() => engine.stop());

  const run = await engine.createRun({ pipelineId: "p", title: "Retry webhooks", issue: "Retry failed deliveries.\n\n- up to 5 times" });
  for (let i = 0; i < 400 && engine.store.getRun(run.id)!.status !== "waiting"; i++) await Bun.sleep(10);
  engine.comment(run.id, "Looks close, **ship it** after review.");
  engine.decideGate(engine.store.openAsks(run.id, "gate")[0]!.id, true, "Approved, thanks.");
  for (let i = 0; i < 400 && engine.store.getRun(run.id)!.status !== "succeeded"; i++) await Bun.sleep(10);

  const app = createApp(engine, { version: "t", trustAll: true });
  const res = await app.request(`/api/runs/${run.id}/export.md`);
  expect(res.status).toBe(200);
  expect(res.headers.get("content-type")).toContain("text/markdown");
  expect(res.headers.get("content-disposition")).toBe(`attachment; filename="retry-webhooks-${run.id.slice(-6)}.md"`);
  const md = await res.text();

  expect(md.startsWith("# Retry webhooks\n")).toBe(true);
  expect(md).toContain("| Pipeline | Exported |");
  expect(md).toContain("| Status | succeeded |");
  expect(md).toContain(`| Branch | \`${run.branch}\` |`);
  expect(md).toContain("## Issue\n\nRetry failed deliveries.\n\n- up to 5 times");
  // Plan with its briefs, keyed by stage title.
  expect(md).toContain("### **Planner** proposed a plan · `planned`");
  expect(md).toContain("**Briefs**\n\n- **Developer**:");
  // Headings inside entries sit below the entry heading; code is untouched.
  expect(md).toContain("\n##### Approach\n");
  expect(md).not.toMatch(/^## Approach$/m);
  // The reviewer's failing verdict with findings, then the second round.
  expect(md).toContain("### **Reviewer** reviewed · `fail`");
  expect(md).toContain("- **major** `review.md:1`: Empty input is not handled.\n  - Suggestion: Add a guard and a test.");
  expect(md).toContain("### **Developer** submitted work · round 2 · `submitted`");
  // Transitions, commits, human comment and gate decision.
  expect(md).toContain("> **fail** → Developer");
  expect(md).toMatch(/- Commit `[0-9a-f]{7}`: Developer round 1/);
  expect(md).toContain("### **human** commented");
  expect(md).toContain("Looks close, **ship it** after review.");
  expect(md).toContain("### **human** approved · `pass`");
  expect(md).toContain("_Reached **done**. Run succeeded._");
  expect(md).not.toContain("## Changes");
  // Conversation order is preserved.
  expect(md.indexOf("proposed a plan")).toBeLessThan(md.indexOf("approved · `pass`"));

  const withDiff = await (await app.request(`/api/runs/${run.id}/export.md?diff=1&inline=1`)).text();
  expect(withDiff).toMatch(/## Changes \(\d+ files, \+\d+ −\d+\)/);
  expect(withDiff).toContain("```diff\ndiff --git");
  const inline = await app.request(`/api/runs/${run.id}/export.md?inline=1`);
  expect(inline.headers.get("content-disposition")).toStartWith("inline;");
  expect((await app.request("/api/runs/nope/export.md")).status).toBe(404);
});
