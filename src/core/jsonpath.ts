/**
 * Reading and editing a JSON document by path, for agents that change one part
 * of a bundle instead of rewriting the whole file. Paths look like
 * `pages[0].conditions[2].until`; `[-]` (or an index equal to the length) is
 * the end of an array. Browser-safe.
 */

export type PathPart = string | number | "-";

export function parsePath(path: string): PathPart[] {
  const out: PathPart[] = [];
  const s = path.trim().replace(/^\$\.?/, "");
  if (!s) return out;
  const re = /([^.[\]]+)|\[(-|\d+)\]|\["([^"]*)"\]/g;
  let m: RegExpExecArray | null;
  let last = 0;
  while ((m = re.exec(s))) {
    const between = s.slice(last, m.index).replace(/\./g, "");
    if (between) throw new Error(`can't read "${between}" in the path ${path}`);
    last = re.lastIndex;
    if (m[1] !== undefined) out.push(/^\d+$/.test(m[1]) ? Number(m[1]) : m[1]);
    else if (m[2] !== undefined) out.push(m[2] === "-" ? "-" : Number(m[2]));
    else out.push(m[3]!);
  }
  if (s.slice(last).replace(/\./g, "")) throw new Error(`can't read the end of the path ${path}`);
  return out;
}

export function formatPath(parts: PathPart[]): string {
  return parts.map((p, i) => (typeof p === "number" || p === "-" ? `[${p}]` : i ? `.${p}` : p)).join("");
}

/** The value at a path (undefined when it isn't there). */
export function getAt(doc: unknown, path: string): unknown {
  let cur: unknown = doc;
  for (const p of parsePath(path)) {
    if (cur === null || typeof cur !== "object") return undefined;
    if (Array.isArray(cur)) {
      if (typeof p !== "number") return undefined;
      cur = cur[p];
    } else cur = (cur as Record<string, unknown>)[String(p)];
  }
  return cur;
}

export type EditOp =
  | { op: "set"; path: string; value: unknown }
  | { op: "insert"; path: string; value: unknown }
  | { op: "remove"; path: string }
  | { op: "move"; path: string; to: string };

/** The container a path points into, and the last key, creating objects on the way for `set`. */
function locate(doc: unknown, path: string, create: boolean): { parent: unknown; key: PathPart; where: string } {
  const parts = parsePath(path);
  if (!parts.length) throw new Error("the path is empty: name the part of the bundle to change, e.g. pages[0].summary");
  let cur: unknown = doc;
  for (let i = 0; i < parts.length - 1; i++) {
    const p = parts[i]!;
    const where = formatPath(parts.slice(0, i + 1));
    if (Array.isArray(cur)) {
      if (typeof p !== "number") throw new Error(`${formatPath(parts.slice(0, i))} is a list: use an index, like [0]`);
      if (p >= cur.length) throw new Error(`${where} doesn't exist (the list has ${cur.length} item${cur.length === 1 ? "" : "s"})`);
      cur = cur[p];
    } else if (cur && typeof cur === "object") {
      const o = cur as Record<string, unknown>;
      if (o[String(p)] === undefined) {
        if (!create) throw new Error(`${where} doesn't exist`);
        o[String(p)] = typeof parts[i + 1] === "number" || parts[i + 1] === "-" ? [] : {};
      }
      cur = o[String(p)];
    } else throw new Error(`${formatPath(parts.slice(0, i))} isn't an object or a list`);
  }
  return { parent: cur, key: parts.at(-1)!, where: formatPath(parts) };
}

/** Apply edits in order to a copy; the original is untouched if any fails. */
export function applyEdits<T>(doc: T, ops: EditOp[]): { doc: T; done: string[] } {
  const out = structuredClone(doc);
  const done: string[] = [];
  ops.forEach((op, n) => {
    const fail = (why: string): never => {
      throw new Error(`Edit ${n + 1} (${op.op} ${op.path}): ${why}. Nothing was changed.`);
    };
    try {
      if (op.op === "move") {
        const value = getAt(out, op.path);
        if (value === undefined) fail("there's nothing there");
        removeAt(out, op.path);
        insertAt(out, op.to, value);
        done.push(`moved ${op.path} to ${op.to}`);
      } else if (op.op === "remove") {
        removeAt(out, op.path);
        done.push(`removed ${op.path}`);
      } else if (op.op === "insert") {
        insertAt(out, op.path, op.value);
        done.push(`inserted at ${op.path}`);
      } else if (op.op === "set") {
        const { parent, key } = locate(out, op.path, true);
        if (Array.isArray(parent)) {
          if (key === "-" || (typeof key === "number" && key === parent.length)) parent.push(op.value);
          else if (typeof key === "number" && key < parent.length) parent[key] = op.value;
          else fail(`the list has ${parent.length} item${parent.length === 1 ? "" : "s"}`);
        } else if (parent && typeof parent === "object") (parent as Record<string, unknown>)[String(key)] = op.value;
        else fail("its parent isn't an object or a list");
        done.push(`set ${op.path}`);
      } else fail(`"${(op as { op: string }).op}" isn't an edit: use set, insert, remove or move`);
    } catch (err) {
      const msg = (err as Error).message;
      throw new Error(msg.startsWith("Edit ") ? msg : `Edit ${n + 1} (${op.op} ${op.path}): ${msg}. Nothing was changed.`);
    }
  });
  return { doc: out, done };
}

function insertAt(doc: unknown, path: string, value: unknown) {
  const { parent, key } = locate(doc, path, true);
  if (!Array.isArray(parent)) throw new Error("insert goes into a list: end the path with an index, like conditions[2] or conditions[-] for the end");
  if (key === "-") parent.push(value);
  else if (typeof key === "number" && key <= parent.length) parent.splice(key, 0, value);
  else throw new Error(`the list has ${parent.length} item${parent.length === 1 ? "" : "s"}`);
}

function removeAt(doc: unknown, path: string) {
  const { parent, key } = locate(doc, path, false);
  if (Array.isArray(parent)) {
    if (typeof key !== "number" || key >= parent.length) throw new Error(`there's no item ${String(key)} (the list has ${parent.length})`);
    parent.splice(key, 1);
  } else if (parent && typeof parent === "object") {
    if (!(String(key) in (parent as object))) throw new Error("there's nothing there");
    delete (parent as Record<string, unknown>)[String(key)];
  } else throw new Error("its parent isn't an object or a list");
}

/** A compact outline of a bundle-like document: what's where, for reading the rest by path. */
export function outline(doc: unknown, maxDepth = 3): string {
  const lines: string[] = [];
  const walk = (v: unknown, path: string, depth: number) => {
    if (Array.isArray(v)) {
      lines.push(`${"  ".repeat(depth)}${path}: list of ${v.length}`);
      if (depth >= maxDepth) return;
      v.slice(0, 50).forEach((x, i) => {
        const label = x && typeof x === "object" && !Array.isArray(x) ? labelOf(x as Record<string, unknown>) : "";
        if (x && typeof x === "object") {
          if (label) lines.push(`${"  ".repeat(depth + 1)}${path}[${i}]: ${label}`);
          if (depth + 1 < maxDepth) walk(x, `${path}[${i}]`, depth + 1);
        }
      });
    } else if (v && typeof v === "object") {
      for (const [k, x] of Object.entries(v as Record<string, unknown>)) {
        const p = path ? `${path}.${k}` : k;
        if (x && typeof x === "object") walk(x, p, depth + (path ? 1 : 0));
        else if (typeof x === "string" && x.length > 80) lines.push(`${"  ".repeat(depth + (path ? 1 : 0))}${p}: text, ${x.length} characters`);
      }
    }
  };
  walk(doc, "", 0);
  return lines.join("\n");
}

function labelOf(o: Record<string, unknown>): string {
  for (const k of ["name", "key", "title", "status", "predicate", "raw", "url"]) if (typeof o[k] === "string" && o[k]) return String(o[k]).slice(0, 80);
  return "";
}

/** What changed between two JSON documents, one line per changed path (values clipped). */
export function diffJson(a: unknown, b: unknown, clip = 400): string[] {
  const out: string[] = [];
  const show = (v: unknown) => {
    const t = typeof v === "string" ? JSON.stringify(v) : JSON.stringify(v);
    return t.length > clip ? `${t.slice(0, clip)}… (${t.length} characters)` : t;
  };
  const same = (x: unknown, y: unknown) => JSON.stringify(x) === JSON.stringify(y);
  const walk = (x: unknown, y: unknown, path: string) => {
    if (same(x, y)) return;
    const at = path || "(the whole bundle)";
    if (Array.isArray(x) && Array.isArray(y)) {
      const n = Math.min(x.length, y.length);
      for (let i = 0; i < n; i++) walk(x[i], y[i], `${path}[${i}]`);
      for (let i = n; i < y.length; i++) out.push(`+ ${path}[${i}]: ${show(y[i])}`);
      for (let i = n; i < x.length; i++) out.push(`- ${path}[${i}] (removed; it was ${show(x[i])})`);
      return;
    }
    const obj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
    if (obj(x) && obj(y)) {
      for (const k of new Set([...Object.keys(x), ...Object.keys(y)])) {
        const p = path ? `${path}.${k}` : k;
        if (!(k in y)) out.push(`- ${p} (removed; it was ${show(x[k])})`);
        else if (!(k in x)) out.push(`+ ${p}: ${show(y[k])}`);
        else walk(x[k], y[k], p);
      }
      return;
    }
    out.push(`~ ${at}: ${show(y)} (was ${show(x)})`);
  };
  walk(a, b, "");
  return out;
}
