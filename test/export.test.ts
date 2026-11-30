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
  const engine = new Engine({ store: new Store(), backend: new MockBackend(), pipelines, dataDir: join(root, "data"), articlesDir: join(root, "articles") });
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
  expect(md).toContain(`| Article folder | \`${engine.store.getRun(run.id)!.workspace}\` |`);
  expect(md).toContain("## Brief\n\nRetry failed deliveries.\n\n- up to 5 times");
  // Plan with its briefs, keyed by stage title.
  expect(md).toContain("### **Planner** proposed a plan · `planned`");
  expect(md).toContain("**Briefs**\n\n- **Developer**:");
  // Headings inside entries sit below the entry heading; code is untouched.
  expect(md).toContain("\n##### What it is\n");
  expect(md).not.toMatch(/^## What it is$/m);
  // The reviewer's failing verdict with findings, then the second round.
  expect(md).toContain("### **Reviewer** reviewed · `fail`");
  expect(md).toContain("- **major** `pages[0].conditions[2]`: The 1990 demolition is cited to the 1925 directory, which can't show it.\n  - Suggestion: Cite the 1990 newspaper report.");
  expect(md).toContain("### **Developer** submitted the article · round 2 · `submitted`");
  // Transitions, revisions, human comment and gate decision.
  expect(md).toContain("> **fail** → Developer");
  expect(md).toContain('- Revision 2: Round 2');
  expect(md).toContain('  - Sources added (1): "City clears vacant buildings"');
  expect(md).toContain("### **human** commented");
  expect(md).toContain("Looks close, **ship it** after review.");
  expect(md).toContain("### **human** approved · `pass`");
  expect(md).toContain("_Reached **done**. Run succeeded. The article is revision 2._");
  expect(md).not.toContain("## The bundle");
  // Conversation order is preserved.
  expect(md.indexOf("proposed a plan")).toBeLessThan(md.indexOf("approved · `pass`"));

  const withBundle = await (await app.request(`/api/runs/${run.id}/export.md?bundle=1&inline=1`)).text();
  expect(withBundle).toContain("## The bundle\n\n```json\n{");
  expect(withBundle).toContain("## The images\n\n##### Image 1");
  const inline = await app.request(`/api/runs/${run.id}/export.md?inline=1`);
  expect(inline.headers.get("content-disposition")).toStartWith("inline;");
  expect((await app.request("/api/runs/nope/export.md")).status).toBe(404);
});
