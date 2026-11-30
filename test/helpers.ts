import { afterEach, setDefaultTimeout } from "bun:test";

setDefaultTimeout(30_000);
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MockBackend } from "../src/backends/mock";
import type { AgentBackend } from "../src/backends/types";
import type { Run, RunStatus } from "../src/core/types";
import { Engine, type EngineOptions } from "../src/engine/engine";
import { PipelineRepo } from "../src/engine/pipelines";
import { SettingsStore } from "../src/engine/settings";
import { Store } from "../src/engine/store";

const cleanups: (() => void | Promise<void>)[] = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
});

export function tempDir(prefix = "decayharness-test-"): string {
  const root = mkdtempSync(join(tmpdir(), prefix));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

/** An engine on a temp data folder, with pipeline "p" (or several, by id). */
export async function setup(yaml: string | Record<string, string>, backend: AgentBackend = new MockBackend(), opts: Partial<EngineOptions> = {}) {
  const root = tempDir();
  const pipelines = new PipelineRepo(join(root, "pipelines"));
  for (const [id, y] of Object.entries(typeof yaml === "string" ? { p: yaml } : yaml)) pipelines.write(id, y);
  const store = new Store();
  const engine = new Engine({ store, backend, pipelines, dataDir: join(root, "data"), articlesDir: join(root, "articles"), settings: new SettingsStore(), ...opts });
  await engine.start();
  cleanups.push(() => engine.stop());
  return { engine, store, root, pipelines };
}

export async function until(engine: Engine, id: string, ...status: RunStatus[]): Promise<Run> {
  const deadline = Date.now() + 15_000;
  while (Date.now() < deadline) {
    const run = engine.store.getRun(id)!;
    if (status.includes(run.status)) return run;
    await Bun.sleep(5);
  }
  throw new Error(`run ${id} stuck in ${engine.store.getRun(id)!.status} at ${engine.store.getRun(id)!.stage}`);
}
