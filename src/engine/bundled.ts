/**
 * The pipelines that ship with DecayHarness, and the user's copies of them.
 * A copy the user never edited follows the bundled version: it's updated
 * when DecayHarness is, and removed when the pipeline is retired. A copy they
 * edited is left alone (Reset to bundled puts the bundled one back). A
 * bundled pipeline they deleted stays deleted.
 */
import { createHash } from "node:crypto";
import { copyFileSync, existsSync, readdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export const pipelineHash = (text: string) => createHash("sha256").update(text.replace(/\r\n/g, "\n")).digest("hex").slice(0, 32);

const LEDGER = ".examples.json";

export interface SyncResult {
  added: string[];
  updated: string[];
  removed: string[];
  /** Edited copies of a bundled pipeline that has changed since (Reset to bundled offers the new one). */
  edited: string[];
}

function readJson<T>(file: string, fallback: T): T {
  try {
    return JSON.parse(readFileSync(file, "utf8")) as T;
  } catch {
    return fallback;
  }
}

/** The bundled .yaml files, by file name. */
export function bundledFiles(srcDir: string): string[] {
  return existsSync(srcDir) ? readdirSync(srcDir).filter((f) => /\.ya?ml$/.test(f)) : [];
}

/** The bundled text of a pipeline id, if DecayHarness ships one. */
export function bundledText(srcDir: string, id: string): string | null {
  const f = bundledFiles(srcDir).find((x) => x.replace(/\.ya?ml$/, "") === id);
  return f ? readFileSync(join(srcDir, f), "utf8") : null;
}

export function syncBundled(srcDir: string, dir: string): SyncResult {
  const out: SyncResult = { added: [], updated: [], removed: [], edited: [] };
  if (!existsSync(srcDir)) return out;
  const history = readJson<Record<string, string[]>>(join(srcDir, ".history.json"), {});
  // The ledger: what was offered, and the hash of what was written. (Version 1 was a list of names.)
  const raw = readJson<unknown>(join(dir, LEDGER), {});
  const ledger: Record<string, string | null> = Array.isArray(raw) ? Object.fromEntries(raw.map((f) => [String(f), null])) : ((raw as { files?: Record<string, string | null> }).files ?? {});
  const unedited = (name: string, h: string) => h === ledger[name] || (history[name] ?? []).includes(h);

  const current = bundledFiles(srcDir);
  for (const f of current) {
    const text = readFileSync(join(srcDir, f), "utf8");
    const want = pipelineHash(text);
    const target = join(dir, f);
    if (!existsSync(target)) {
      if (f in ledger) continue; // offered before and deleted: stays deleted
      copyFileSync(join(srcDir, f), target);
      ledger[f] = want;
      out.added.push(f);
      continue;
    }
    const have = pipelineHash(readFileSync(target, "utf8"));
    if (have === want) ledger[f] = want;
    else if (unedited(f, have)) {
      writeFileSync(target, text);
      ledger[f] = want;
      out.updated.push(f);
    } else {
      ledger[f] ??= null;
      out.edited.push(f);
    }
  }
  // Retired pipelines: removed where the copy is one we wrote.
  for (const f of Object.keys(history)) {
    if (current.includes(f)) continue;
    const target = join(dir, f);
    if (existsSync(target) && unedited(f, pipelineHash(readFileSync(target, "utf8")))) {
      unlinkSync(target);
      out.removed.push(f);
    }
    delete ledger[f];
  }
  writeFileSync(join(dir, LEDGER), JSON.stringify({ version: 2, files: ledger }, null, 2) + "\n");
  return out;
}

/** Put the bundled version back over the user's copy (and follow updates again). */
export function resetBundled(srcDir: string, dir: string, id: string): string {
  const f = bundledFiles(srcDir).find((x) => x.replace(/\.ya?ml$/, "") === id);
  if (!f) throw new Error(`"${id}" isn't one of DecayHarness's own pipelines`);
  const text = readFileSync(join(srcDir, f), "utf8");
  for (const ext of [".yaml", ".yml"]) if (ext !== f.slice(f.lastIndexOf(".")) && existsSync(join(dir, id + ext))) unlinkSync(join(dir, id + ext));
  writeFileSync(join(dir, f), text);
  const raw = readJson<{ files?: Record<string, string | null> }>(join(dir, LEDGER), {});
  const files = Array.isArray(raw) ? {} : (raw.files ?? {});
  files[f] = pipelineHash(text);
  writeFileSync(join(dir, LEDGER), JSON.stringify({ version: 2, files }, null, 2) + "\n");
  return text;
}
