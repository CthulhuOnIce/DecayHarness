/** Server-wide defaults persisted as JSON in the data directory. */
import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { SOURCE_KEY_NAMES, type SourceKey } from "../core/lookups";
import type { ProviderConfig, Settings } from "../core/types";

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
    if (v.providers) v.providers = v.providers.map((p) => ({ ...p, ...(p.key ? { key: true as const } : {}) }));
    return v;
  }

  /** A provider with its key. */
  provider(id: string): ProviderConfig | undefined {
    return this.value.providers?.find((p) => p.id === id);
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
    // Provider keys the same way: true keeps the saved one.
    if (Array.isArray(patch.providers)) {
      const old = new Map((this.value.providers ?? []).map((p) => [p.id, p]));
      patch = {
        ...patch,
        providers: (patch.providers as Record<string, unknown>[]).map((p) => {
          const before = old.get(String(p.id ?? ""));
          return p.key === true ? { ...p, key: before?.key } : p;
        }),
      };
    } else if (!("providers" in patch)) patch = { ...patch, providers: this.value.providers };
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
  if (Array.isArray(raw.providers)) {
    const seen = new Set<string>();
    const list: ProviderConfig[] = [];
    for (const r of raw.providers as Record<string, unknown>[]) {
      if (!r || typeof r !== "object") continue;
      const id = str(r.id)?.toLowerCase();
      if (!id) continue;
      if (!/^[a-z0-9][a-z0-9_-]*$/.test(id)) throw new Error(`the provider id "${id}" can only have letters, digits, - and _`);
      if (seen.has(id)) throw new Error(`two providers are called "${id}"`);
      seen.add(id);
      const kind = r.kind === "anthropic" ? "anthropic" : r.kind === "openai" ? "openai" : null;
      if (!kind) throw new Error(`the provider "${id}" needs a kind: anthropic or openai`);
      const baseUrl = str(r.baseUrl)?.replace(/\/+$/, "");
      if (baseUrl && !/^https?:\/\/\S+$/i.test(baseUrl)) throw new Error(`the address for "${id}" must start with http:// or https://`);
      if (kind === "openai" && !baseUrl) throw new Error(`the provider "${id}" needs its address, e.g. https://api.deepseek.com or http://localhost:11434/v1`);
      const key = str(r.key);
      if (key && (/\s/.test(key) || key.length > 500)) throw new Error(`the key for "${id}" doesn't look like a key`);
      const models = Array.isArray(r.models) ? [...new Set(r.models.map((m) => String(m).trim()).filter(Boolean))] : [];
      const prices: ProviderConfig["prices"] = {};
      if (r.prices && typeof r.prices === "object")
        for (const [m, pr] of Object.entries(r.prices as Record<string, Record<string, unknown>>)) {
          const n = (x: unknown) => (x === undefined || x === null || x === "" ? undefined : Number(x));
          const p = { in: n(pr?.in), out: n(pr?.out), cacheRead: n(pr?.cacheRead) };
          if (p.in === undefined && p.out === undefined) continue;
          if ([p.in, p.out, p.cacheRead].some((x) => x !== undefined && !(x >= 0))) throw new Error(`prices for ${id}/${m} must be numbers`);
          prices[m] = { in: p.in ?? 0, out: p.out ?? 0, ...(p.cacheRead !== undefined ? { cacheRead: p.cacheRead } : {}) };
        }
      const maxOutput = Number(r.maxOutput);
      list.push({
        id,
        name: str(r.name) ?? id,
        kind,
        ...(baseUrl ? { baseUrl } : {}),
        ...(key ? { key } : {}),
        ...(models.length ? { models } : {}),
        ...(Object.keys(prices).length ? { prices } : {}),
        ...(maxOutput > 0 ? { maxOutput: Math.floor(maxOutput) } : {}),
        ...(r.webSearch === false ? { webSearch: false } : {}),
      });
    }
    if (list.length) out.providers = list;
  }
  for (const k of Object.keys(out) as (keyof Settings)[]) if (out[k] === undefined) delete out[k];
  return out;
}
