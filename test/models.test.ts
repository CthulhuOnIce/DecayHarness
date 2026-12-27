import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MOCK_MODELS, MockBackend, type MockScript } from "../src/backends/mock";
import { OpencodeBackend } from "../src/backends/opencode";
import type { SessionSpec } from "../src/backends/types";
import { findModel, priceLabel, searchModels, suggestModels } from "../src/core/models";
import type { RunStatus } from "../src/core/types";
import { Engine } from "../src/engine/engine";
import { PipelineRepo } from "../src/engine/pipelines";
import { SettingsStore } from "../src/engine/settings";
import { Store } from "../src/engine/store";
import { createApp } from "../src/server/app";
import { fakeOpencode } from "./fake-opencode";

const cleanups: (() => void | Promise<void>)[] = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
});

function tmp() {
  const root = mkdtempSync(join(tmpdir(), "gauntlet-models-"));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

async function setup(yaml: string, opts: { script?: MockScript; settings?: SettingsStore } = {}) {
  const root = tmp();
  const repo = join(root, "repo");
  await Bun.$`mkdir -p ${repo} && cd ${repo} && git init -q -b main && git -c user.name=t -c user.email=t@t commit -q --allow-empty -m init`.quiet();
  const pipelines = new PipelineRepo(join(root, "pipelines"));
  pipelines.write("p", yaml);
  const specs: SessionSpec[] = [];
  const backend = new MockBackend({
    script:
      opts.script ??
      (async (t) => {
        await t.hooks.tool(t.runId, "decay_submit", { summary: "ok" });
      }),
  });
  const create = backend.createSession.bind(backend);
  backend.createSession = async (s) => (specs.push(s), create(s));
  const engine = new Engine({ store: new Store(), backend, pipelines, dataDir: join(root, "data"), articlesDir: join(root, "articles"), settings: opts.settings });
  await engine.start();
  cleanups.push(() => engine.stop());
  return { engine, specs, root };
}

async function until(engine: Engine, id: string, ...status: RunStatus[]) {
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    const run = engine.store.getRun(id)!;
    if (status.includes(run.status)) return run;
    await Bun.sleep(5);
  }
  throw new Error(`stuck in ${engine.store.getRun(id)!.status}`);
}

const TWO = `name: two
stages:
  a: { type: agent, prompt: p, on: { submitted: b } }
  b: { type: agent, prompt: p, model: mock/smart-2, variant: high, on: { submitted: done } }
  done: { type: end }
`;

describe("model search", () => {
  test("every word must match name, id or provider, in any spelling", () => {
    expect(searchModels(MOCK_MODELS, "v4.1 1017 flash").map((m) => m.ref)).toEqual(["mock-cloud/flash-1017"]);
    expect(searchModels(MOCK_MODELS, "FLASH 1017")[0]!.ref).toBe("mock-cloud/flash-1017");
    expect(searchModels(MOCK_MODELS, "mock cloud").map((m) => m.ref)).toEqual(["mock-cloud/flash-1017"]);
    expect(searchModels(MOCK_MODELS, "smart nope")).toEqual([]);
    expect(searchModels(MOCK_MODELS, "")).toHaveLength(3);
    expect(findModel(MOCK_MODELS, "MOCK/fast-1")?.name).toBe("Mock Fast 1");
    expect(suggestModels(MOCK_MODELS, "mock/flash")[0]!.ref).toBe("mock-cloud/flash-1017");
    expect(priceLabel(MOCK_MODELS[0]!)).toBe("$0.10 in · $0.40 out");
  });
});

describe("models in runs", () => {
  test("stage model > pipeline model > Gauntlet default; variants pass through", async () => {
    const settings = new SettingsStore();
    settings.update({ defaultModel: "mock/fast-1" });
    const { engine, specs } = await setup(TWO, { settings });
    const run = await engine.createRun({ pipelineId: "p", title: "t", issue: "i" });
    await until(engine, run.id, "succeeded");
    expect(specs.map((s) => [s.stage, s.model, s.variant])).toEqual([
      ["a", "mock/fast-1", undefined],
      ["b", "mock/smart-2", "high"],
    ]);
    // The session records the model it ran on.
    expect(engine.store.sessions(run.id).map((s) => s.model)).toEqual(["mock/fast-1", "mock/smart-2"]);

    // A run-level model overrides the default for stages without their own, and is kept in the snapshot.
    specs.length = 0;
    const r2 = await engine.createRun({ pipelineId: "p", title: "t", issue: "i", model: "mock-cloud/flash-1017" });
    await until(engine, r2.id, "succeeded");
    expect(specs.map((s) => s.model)).toEqual(["mock-cloud/flash-1017", "mock/smart-2"]);
    expect(engine.store.getRun(r2.id)!.pipelineYaml).toContain("model: mock-cloud/flash-1017");
  });

  test("unknown models and variants are refused before anything runs", async () => {
    const { engine, specs } = await setup(TWO.replace("model: mock/smart-2", "model: mock/flash"));
    await expect(engine.createRun({ pipelineId: "p", title: "t", issue: "i" })).rejects.toThrow(
      /b: model "mock\/flash" isn't available \(add its provider in Settings › Models\) \(did you mean mock-cloud\/flash-1017/,
    );
    const { engine: e2 } = await setup(TWO.replace("variant: high", "variant: max"));
    await expect(e2.createRun({ pipelineId: "p", title: "t", issue: "i" })).rejects.toThrow(/has no variant "max" \(it has: low, high\)/);
    expect(specs).toHaveLength(0);
    expect(engine.store.listRuns()).toHaveLength(0);
  });

  test("the cost cap stops a run mid-stage", async () => {
    const settings = new SettingsStore();
    settings.update({ maxCostUsd: 0.5 });
    const script: MockScript = async (t) => {
      t.hooks.session({ sessionId: t.sessionId, runId: t.runId, stage: t.stage, costUsd: 0.75 });
      await Bun.sleep(5_000); // a long, expensive turn
    };
    const { engine } = await setup(TWO, { script, settings });
    const started = Date.now();
    const run = await engine.createRun({ pipelineId: "p", title: "t", issue: "i" });
    const done = await until(engine, run.id, "failed");
    expect(Date.now() - started).toBeLessThan(2_000);
    expect(done.error).toBe("cost limit ($0.5) reached: spent $0.75");

    // A pipeline's own limit takes precedence over the default.
    const { engine: e2 } = await setup(TWO.replace("name: two", "name: two\nlimits: { max_cost_usd: 5 }"), { script: async (t) => {
      t.hooks.session({ sessionId: t.sessionId, runId: t.runId, stage: t.stage, costUsd: 0.75 });
      await t.hooks.tool(t.runId, "decay_submit", { summary: "ok" });
    }, settings });
    const r2 = await e2.createRun({ pipelineId: "p", title: "t", issue: "i" });
    expect((await until(e2, r2.id, "succeeded", "failed")).status).toBe("succeeded");
  });

  test("settings persist and are validated; HTTP endpoints", async () => {
    const root = tmp();
    const path = join(root, "settings.json");
    const s = new SettingsStore(path);
    s.update({ defaultModel: " mock/fast-1 ", maxCostUsd: "2.5", defaultVariant: "" });
    expect(JSON.parse(readFileSync(path, "utf8"))).toEqual({ defaultModel: "mock/fast-1", maxCostUsd: 2.5 });
    expect(new SettingsStore(path).get()).toEqual({ defaultModel: "mock/fast-1", maxCostUsd: 2.5 });
    expect(() => s.update({ defaultModel: "flash" })).toThrow(/provider\/model/);
    expect(s.update({ maxCostUsd: null }).maxCostUsd).toBeUndefined();

    const { engine } = await setup(TWO);
    const app = createApp(engine, { version: "t", trustAll: true });
    const json = { "content-type": "application/json" };
    const cat = (await (await app.request("/api/models")).json()) as { models: unknown[]; opencodeDefault: string };
    expect(cat.models).toHaveLength(3);
    expect(cat.opencodeDefault).toBe("mock/smart-2");
    const put = await app.request("/api/settings", { method: "PUT", headers: json, body: JSON.stringify({ defaultModel: "mock/fast-1", maxCostUsd: 3 }) });
    expect(await put.json()).toEqual({ defaultModel: "mock/fast-1", maxCostUsd: 3 });
    expect(await (await app.request("/api/settings")).json()).toEqual({ defaultModel: "mock/fast-1", maxCostUsd: 3 });
    const bad = await app.request("/api/settings", { method: "PUT", headers: json, body: JSON.stringify({ defaultModel: "nope" }) });
    expect(bad.status).toBe(400);
  });
});

describe("OpenCode model catalog", () => {
  test("lists models with provider names, base prices and variants", async () => {
    const oc = fakeOpencode();
    cleanups.push(() => oc.stop());
    const backend = new OpencodeBackend({ url: oc.url });
    await backend.connect({
      activity() {},
      delta() {},
      session() {},
      permission() {},
      tool: async () => "",
    });
    cleanups.push(() => backend.close());
    const { models, opencodeDefault } = await backend.listModels();
    expect(opencodeDefault).toBe("anthropic/claude-sonnet-5-5");
    const flash = searchModels(models, "v4.1 1017 flash");
    expect(flash.map((m) => m.ref)).toEqual(["deepseek/deepseek-v4.1-flash-1017"]);
    expect(flash[0]).toMatchObject({ providerName: "DeepSeek", costIn: 0.07, costOut: 0.28, context: 128_000, enabled: true });
    const sonnet = findModel(models, "anthropic/claude-sonnet-5-5")!;
    expect(sonnet.costIn).toBe(3); // the untiered price, not the >200k tier
    expect(sonnet.variants).toEqual(["high", "low"]);
    expect(findModel(models, "deepseek/deepseek-old")!.enabled).toBe(false);
  });
});
