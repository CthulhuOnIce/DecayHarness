/** Pipeline YAML files on disk. The id is the file name without extension. */
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { PipelineSummary } from "../core/types";
import { hasErrors, loadPipeline } from "../core/yamlio";
import { bundledText, pipelineHash, resetBundled } from "./bundled";

const ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

export class PipelineRepo {
  /** `bundledDir`: DecayHarness's own pipelines/ folder, for Reset to bundled. */
  constructor(
    readonly dir: string,
    readonly bundledDir: string | null = null,
  ) {
    mkdirSync(dir, { recursive: true });
  }

  /** Put DecayHarness's own version of a pipeline back. */
  reset(id: string): string {
    if (!this.bundledDir) throw new Error("no bundled pipelines here");
    return resetBundled(this.bundledDir, this.dir, id);
  }

  private path(id: string): string {
    if (!ID.test(id)) throw new Error(`invalid pipeline id "${id}"`);
    for (const ext of [".yaml", ".yml"]) {
      const p = join(this.dir, id + ext);
      if (existsSync(p)) return p;
    }
    return join(this.dir, id + ".yaml");
  }

  list(): PipelineSummary[] {
    return readdirSync(this.dir)
      .filter((f) => /\.ya?ml$/.test(f))
      .map((f) => {
        const id = f.replace(/\.ya?ml$/, "");
        const text = readFileSync(join(this.dir, f), "utf8");
        const { pipeline, diagnostics, doc } = loadPipeline(text);
        const js = (doc.toJS() ?? {}) as { name?: string; description?: string; stages?: object };
        const shipped = this.bundledDir ? bundledText(this.bundledDir, id) : null;
        return {
          ...(shipped !== null ? { bundled: pipelineHash(shipped) === pipelineHash(text) ? ("same" as const) : ("changed" as const) } : {}),
          id,
          name: pipeline?.name ?? js.name ?? id,
          description: pipeline?.description ?? js.description,
          valid: !hasErrors(diagnostics),
          errors: diagnostics.filter((d) => d.severity === "error").length,
          stages: Object.keys(js.stages ?? {}).length,
          updated: statSync(join(this.dir, f)).mtimeMs,
        };
      })
      .sort((a, b) => a.name.localeCompare(b.name));
  }

  exists(id: string): boolean {
    return existsSync(this.path(id));
  }

  read(id: string): string {
    const p = this.path(id);
    if (!existsSync(p)) throw new Error(`pipeline "${id}" not found`);
    return readFileSync(p, "utf8");
  }

  /** Atomic write so a crash never leaves a half-written pipeline. */
  write(id: string, text: string): void {
    const p = this.path(id);
    const tmp = `${p}.tmp-${process.pid}`;
    writeFileSync(tmp, text);
    renameSync(tmp, p);
  }

  remove(id: string): void {
    const p = this.path(id);
    if (existsSync(p)) unlinkSync(p);
  }
}
