/** Server-wide defaults persisted as JSON in the data directory. */
import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import type { Settings } from "../core/types";

export class SettingsStore {
  private value: Settings;

  constructor(private path?: string) {
    this.value = {};
    if (path && existsSync(path)) {
      try {
        this.value = clean(JSON.parse(readFileSync(path, "utf8")));
      } catch (err) {
        console.warn(`ignoring unreadable settings file ${path}: ${(err as Error).message}`);
      }
    }
  }

  get(): Settings {
    return { ...this.value };
  }

  update(patch: Partial<Record<keyof Settings, unknown>>): Settings {
    this.value = clean({ ...this.value, ...patch });
    if (this.path) {
      const tmp = `${this.path}.tmp-${process.pid}`;
      writeFileSync(tmp, JSON.stringify(this.value, null, 2) + "\n");
      renameSync(tmp, this.path);
    }
    return this.get();
  }
}

function clean(raw: Record<string, unknown>): Settings {
  const out: Settings = {};
  const str = (v: unknown) => (typeof v === "string" && v.trim() ? v.trim() : undefined);
  out.defaultModel = str(raw.defaultModel);
  if (out.defaultModel && !out.defaultModel.includes("/")) throw new Error(`default model "${out.defaultModel}" must look like provider/model`);
  out.defaultVariant = out.defaultModel ? str(raw.defaultVariant) : undefined;
  const cap = Number(raw.maxCostUsd);
  out.maxCostUsd = raw.maxCostUsd === null || raw.maxCostUsd === undefined || raw.maxCostUsd === "" || !(cap > 0) ? undefined : cap;
  for (const k of Object.keys(out) as (keyof Settings)[]) if (out[k] === undefined) delete out[k];
  return out;
}
