/**
 * Run variables: named lists of values a pipeline builds up as it goes (the
 * names a survey gave, the addresses a parcel had over the years, the search
 * terms made from both) and later stages use as `${name}`, or run once per
 * value (`each: { var: search_terms }`). Kept with the run, never in the
 * bundle. Browser-safe.
 */
import { z } from "zod";
import { type VarLookup, expandValues } from "./hydrate";
import { unique } from "./names";

export const VAR_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

/** Variables in one scope: each a list of values (a single value is a list of one). */
export type VarScope = Record<string, string[]>;

const Templates = z.union([z.string(), z.number(), z.array(z.union([z.string(), z.number()]))]);

/**
 * What to do to a variable. A template (or a list of them) sets it. An object
 * can set, add to, take from, sort, trim and clear it. Every value is a
 * template: `${subject.name:variants}`, `${shaard.all.title}`, `${addresses:directory}`.
 */
export const VarOp = z.union([
  Templates,
  z
    .object({
      /** Replace it with these values. */
      set: Templates.optional(),
      /** Add these values (after what it has). */
      add: Templates.optional(),
      /** Take out these values (case and spacing ignored). */
      remove: Templates.optional(),
      /** Empty it first. */
      clear: z.boolean().optional(),
      /** Drop repeats (case and spacing ignored). Default true. */
      unique: z.boolean().default(true),
      /** Sort the values. */
      sort: z.boolean().optional(),
      /** Keep at most this many values. */
      max: z.number().int().positive().max(1000).optional(),
    })
    .strict(),
]);
export type VarOp = z.infer<typeof VarOp>;

export const VarsBlock = z.record(z.string().regex(VAR_NAME, "a variable name is letters, digits and _"), VarOp);
export type VarsBlock = z.input<typeof VarsBlock>;

const templates = (t: z.infer<typeof Templates> | undefined): string[] => (t === undefined ? [] : Array.isArray(t) ? t.map(String) : [String(t)]);
const key = (s: string) => s.toLowerCase().replace(/\s+/g, " ").trim();

/**
 * Apply a vars block to a scope. Operations run in order, and each sees the
 * ones before it (`terms: "${names}"` after `names: …`). Returns the new scope
 * and what changed, for the conversation.
 */
export function applyVars(scope: VarScope, block: VarsBlock, vars: VarLookup): { scope: VarScope; changes: string[] } {
  const next: VarScope = { ...scope };
  const changes: string[] = [];
  const look: VarLookup = (name) => (name in next ? next[name] : vars(name));
  const values = (t: z.infer<typeof Templates> | undefined) => templates(t).flatMap((x) => expandValues(x, look));
  for (const [name, op] of Object.entries(block)) {
    const before = next[name] ?? [];
    let v: string[];
    if (typeof op !== "object" || Array.isArray(op)) v = unique(values(op));
    else {
      v = op.clear ? [] : [...before];
      if (op.set !== undefined) v = values(op.set);
      if (op.add !== undefined) v.push(...values(op.add));
      if (op.remove !== undefined) {
        const out = new Set(values(op.remove).map(key));
        v = v.filter((x) => !out.has(key(x)));
      }
      if (op.unique !== false) v = unique(v);
      if (op.sort) v.sort((a, b) => a.localeCompare(b));
      if (op.max) v = v.slice(0, op.max);
    }
    v = v.map((x) => (x.length > 2000 ? x.slice(0, 2000) : x)).slice(0, 1000);
    next[name] = v;
    if (v.join("\n") !== before.join("\n")) changes.push(describeChange(name, before, v));
  }
  return { scope: next, changes };
}

function describeChange(name: string, before: string[], after: string[]): string {
  const added = after.filter((x) => !before.some((b) => key(b) === key(x)));
  const removed = before.filter((x) => !after.some((a) => key(a) === key(x)));
  const show = (xs: string[]) => xs.slice(0, 6).map((x) => `“${x.length > 60 ? `${x.slice(0, 57)}…` : x}”`).join(", ") + (xs.length > 6 ? ` and ${xs.length - 6} more` : "");
  if (!after.length) return `\`${name}\` emptied`;
  const parts = [added.length ? `+${show(added)}` : "", removed.length ? `−${show(removed)}` : ""].filter(Boolean);
  return `\`${name}\` (${after.length}): ${parts.join("; ") || "reordered"}`;
}

/** A scope as text, one variable a line (for the conversation and agents). */
export function describeVars(scope: VarScope): string {
  const lines = Object.entries(scope).map(([k, v]) => `- \`${k}\` (${v.length}): ${v.length ? v.slice(0, 20).map((x) => `“${x}”`).join(", ") + (v.length > 20 ? ` … ${v.length - 20} more` : "") : "empty"}`);
  return lines.join("\n");
}
