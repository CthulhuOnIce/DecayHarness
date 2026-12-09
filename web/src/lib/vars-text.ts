/**
 * The vars editor's text form: one operation a line, which reads more easily
 * than YAML for what it mostly is.
 *
 *     names = ${subject.name:person_variants}
 *     names += ${parcels.all.owner}
 *     names -= Unknown
 *     terms = ${names:last_first}
 *     terms: sort, max 25
 *
 * `name = []` empties it; `name: keep repeats` keeps duplicate values.
 */
type Templates = string | number | (string | number)[];
interface Op {
  set?: Templates;
  add?: Templates;
  remove?: Templates;
  clear?: boolean;
  unique?: boolean;
  sort?: boolean;
  max?: number;
}
export type VarsBlockJs = Record<string, Templates | Op>;

const list = (t: Templates | undefined): string[] => (t === undefined ? [] : Array.isArray(t) ? t.map(String) : [String(t)]);
const one = (v: string[]): Templates => (v.length === 1 ? v[0]! : v);

export function varsToText(block: unknown): string {
  if (!block || typeof block !== "object") return "";
  const out: string[] = [];
  for (const [name, raw] of Object.entries(block as VarsBlockJs)) {
    if (typeof raw !== "object" || Array.isArray(raw)) {
      for (const v of list(raw)) out.push(`${name} = ${v}`);
      continue;
    }
    const op = raw as Op;
    const set = list(op.set);
    if (op.set !== undefined && !set.length) out.push(`${name} = []`);
    else if (op.clear && op.set === undefined) out.push(`${name} = []`);
    for (const v of set) out.push(`${name} = ${v}`);
    for (const v of list(op.add)) out.push(`${name} += ${v}`);
    for (const v of list(op.remove)) out.push(`${name} -= ${v}`);
    const flags = [op.sort ? "sort" : "", op.max ? `max ${op.max}` : "", op.unique === false ? "keep repeats" : ""].filter(Boolean);
    if (flags.length) out.push(`${name}: ${flags.join(", ")}`);
  }
  return out.join("\n");
}

/** Parse the text form; problems are reported a line each, and those lines are left out. */
export function textToVars(text: string): { block: VarsBlockJs; errors: string[] } {
  const ops = new Map<string, { set: string[] | null; add: string[]; remove: string[]; clear: boolean; sort: boolean; max?: number; keep: boolean }>();
  const errors: string[] = [];
  const get = (name: string) => {
    let o = ops.get(name);
    if (!o) ops.set(name, (o = { set: null, add: [], remove: [], clear: false, sort: false, keep: false }));
    return o;
  };
  text.split("\n").forEach((line, i) => {
    const l = line.trim();
    if (!l || l.startsWith("#")) return;
    let m = /^([A-Za-z_]\w*)\s*(\+=|-=|=)\s*(.*)$/.exec(l);
    if (m) {
      const [, name, op, value] = m as unknown as [string, string, string, string];
      const o = get(name);
      if (op === "=") {
        if (value === "[]") {
          o.clear = true;
          o.set ??= [];
        } else (o.set ??= []).push(value);
      } else if (!value) errors.push(`Line ${i + 1}: nothing to ${op === "+=" ? "add" : "take out"}.`);
      else (op === "+=" ? o.add : o.remove).push(value);
      return;
    }
    m = /^([A-Za-z_]\w*)\s*:\s*(.+)$/.exec(l);
    if (m) {
      const o = get(m[1]!);
      for (const f of m[2]!.split(",").map((x) => x.trim().toLowerCase())) {
        const max = /^max\s+(\d+)$/.exec(f);
        if (f === "sort") o.sort = true;
        else if (f === "keep repeats") o.keep = true;
        else if (max) o.max = Number(max[1]);
        else errors.push(`Line ${i + 1}: “${f}” isn't sort, max N or keep repeats.`);
      }
      return;
    }
    errors.push(`Line ${i + 1}: write name = value, name += value, name -= value or name: sort, max N.`);
  });
  const block: VarsBlockJs = {};
  for (const [name, o] of ops) {
    const simple = o.set && o.set.length && !o.add.length && !o.remove.length && !o.sort && !o.max && !o.keep;
    if (simple) {
      block[name] = one(o.set!);
      continue;
    }
    const op: Op = {};
    if (o.set && o.set.length) op.set = one(o.set);
    else if (o.clear) op.clear = true;
    if (o.add.length) op.add = one(o.add);
    if (o.remove.length) op.remove = one(o.remove);
    if (o.sort) op.sort = true;
    if (o.max) op.max = o.max;
    if (o.keep) op.unique = false;
    block[name] = op;
  }
  return { block, errors };
}
