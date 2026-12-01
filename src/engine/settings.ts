/** Server-wide defaults persisted as JSON in the data directory. */
import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { SOURCE_KEY_NAMES, type SourceKey } from "../core/lookups";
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

  /** Settings for the browser and the API: keys show as set (true), never their value. */
  public(): Settings {
    const v = this.get();
    if (v.sourceKeys) v.sourceKeys = Object.fromEntries(Object.entries(v.sourceKeys).map(([k, x]) => [k, !!x])) as Settings["sourceKeys"];
    return v;
  }

  /** A source key's value. */
  key(name: SourceKey): string | undefined {
    const v = this.value.sourceKeys?.[name];
    return typeof v === "string" ? v : undefined;
  }

  update(patch: Partial<Record<keyof Settings, unknown>>): Settings {
    // Keys: a string sets one, "" or null removes it, true (what the browser was shown) keeps it.
    if (patch.sourceKeys && typeof patch.sourceKeys === "object") {
      const next: Record<string, unknown> = { ...this.value.sourceKeys };
      for (const [k, v] of Object.entries(patch.sourceKeys as Record<string, unknown>)) {
        if (v === true) continue;
        if (typeof v === "string" && v.trim()) next[k] = v.trim();
        else delete next[k];
      }
      patch = { ...patch, sourceKeys: next };
    } else if (!("sourceKeys" in patch)) patch = { ...patch, sourceKeys: this.value.sourceKeys };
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
  const conc = Number(raw.maxConcurrent);
  if (raw.maxConcurrent !== null && raw.maxConcurrent !== undefined && raw.maxConcurrent !== "") {
    if (!Number.isInteger(conc) || conc < 1 || conc > 50) throw new Error("runs at once must be a whole number from 1 to 50");
    out.maxConcurrent = conc;
  }
  const url = str(raw.decaynetUrl);
  if (url) {
    if (!/^https?:\/\/[^\s/]+/i.test(url)) throw new Error(`the Decaynet site "${url}" must be an http(s) address, like https://history.example.org`);
    out.decaynetUrl = url.replace(/\/+$/, "");
  }
  out.siteName = str(raw.siteName);
  if (raw.cacheTtlHours && typeof raw.cacheTtlHours === "object") {
    const t: { site?: number; web?: number } = {};
    for (const k of ["site", "web"] as const) {
      const v = (raw.cacheTtlHours as Record<string, unknown>)[k];
      if (v === undefined || v === null || v === "") continue;
      const n = Number(v);
      if (!Number.isFinite(n) || n < 0 || n > 24 * 3650) throw new Error(`cache hours for ${k} must be a number from 0 to 87600`);
      t[k] = n;
    }
    if (Object.keys(t).length) out.cacheTtlHours = t;
  }
  if (raw.sourceKeys && typeof raw.sourceKeys === "object") {
    const k: Partial<Record<SourceKey, string>> = {};
    for (const name of SOURCE_KEY_NAMES) {
      const v = str((raw.sourceKeys as Record<string, unknown>)[name]);
      if (v) {
        if (/\s/.test(v) || v.length > 200) throw new Error(`the ${name} key doesn't look like a key`);
        k[name] = v;
      }
    }
    if (Object.keys(k).length) out.sourceKeys = k;
  }
  if (Array.isArray(raw.disabledSources)) {
    const d = [...new Set(raw.disabledSources.map(String).filter((x) => /^[a-z0-9_]+$/.test(x)))];
    if (d.length) out.disabledSources = d;
  }
  out.region = str(raw.region);
  for (const k of Object.keys(out) as (keyof Settings)[]) if (out[k] === undefined) delete out[k];
  return out;
}
