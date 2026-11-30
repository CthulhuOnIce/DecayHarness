/**
 * YAML <-> Pipeline, keeping comments and key order intact.
 *
 * The YAML text is the source of truth. Graph/form edits are applied as
 * targeted operations on a `yaml` Document so untouched nodes (and their
 * comments) round-trip unchanged. Browser-safe.
 */
import { Document, LineCounter, Pair, Scalar, YAMLMap, isMap, isNode, isPair, isScalar, parseDocument } from "yaml";
import { type Diagnostic, checkGraph } from "./graph";
import { Pipeline } from "./schema";

export interface Loaded {
  doc: Document;
  pipeline?: Pipeline;
  diagnostics: Diagnostic[];
}

const TO_STRING = { lineWidth: 0, minContentWidth: 0, flowCollectionPadding: true } as const;

export function loadPipeline(text: string): Loaded {
  const lc = new LineCounter();
  const doc = parseDocument(text, { lineCounter: lc, prettyErrors: false });
  const diagnostics: Diagnostic[] = [];

  for (const e of [...doc.errors, ...doc.warnings]) {
    const a = lc.linePos(e.pos[0]);
    const b = lc.linePos(e.pos[1]);
    diagnostics.push({
      severity: e.name === "YAMLWarning" ? "warning" : "error",
      message: e.message.split("\n")[0]!,
      path: [],
      line: a.line,
      col: a.col,
      endLine: b.line,
      endCol: b.col,
    });
  }
  if (doc.errors.length) return { doc, diagnostics };

  const result = Pipeline.safeParse(doc.toJS() ?? {});
  if (!result.success) {
    for (const issue of result.error.issues) {
      const path = issue.path.map((k) => (typeof k === "symbol" ? String(k) : k));
      diagnostics.push(locate(doc, lc, { severity: "error", message: friendly(issue, path), path, stage: stageOf(path) }));
    }
    return { doc, diagnostics };
  }
  for (const g of checkGraph(result.data)) diagnostics.push(locate(doc, lc, g));
  return { doc, pipeline: result.data, diagnostics };
}

export function hasErrors(d: Diagnostic[]): boolean {
  return d.some((x) => x.severity === "error");
}

function friendly(issue: { code: string; message: string }, path: (string | number)[]): string {
  if (issue.code === "invalid_type" && /received undefined$/.test(issue.message)) return `missing required field "${path.at(-1)}"`;
  if (issue.code === "invalid_union" && path[0] === "stages" && path.length === 2) return "stage needs a valid type: agent, command, gate or end";
  return issue.message;
}

function stageOf(path: (string | number)[]): string | undefined {
  return path[0] === "stages" && typeof path[1] === "string" ? path[1] : undefined;
}

/** Attach a line/col to a diagnostic by walking up its path until a node exists. */
function locate(doc: Document, lc: LineCounter, d: Diagnostic): Diagnostic {
  for (let n = d.path.length; n >= 0; n--) {
    const node = n === 0 ? doc.contents : doc.getIn(d.path.slice(0, n), true);
    if (isNode(node) && node.range) {
      // For a missing key under a map, point at the map's key line rather than its whole body.
      const keyNode = n > 0 ? findKeyNode(doc, d.path.slice(0, n)) : undefined;
      const range = (keyNode?.range ?? node.range) as [number, number, number];
      const a = lc.linePos(range[0]);
      const b = lc.linePos(n === d.path.length ? range[1] : range[0] + 1);
      return { ...d, line: a.line, col: a.col, endLine: b.line, endCol: b.col };
    }
  }
  return d;
}

function findKeyNode(doc: Document, path: (string | number)[]): Scalar | undefined {
  const parent = path.length === 1 ? doc.contents : doc.getIn(path.slice(0, -1), true);
  if (!isMap(parent)) return undefined;
  const pair = parent.items.find((p) => keyOf(p) === String(path[path.length - 1]));
  return pair && isScalar(pair.key) ? pair.key : undefined;
}

export function serialize(doc: Document): string {
  return doc.toString(TO_STRING);
}

// ---------------------------------------------------------------------------
// Edit operations. Each mutates `doc` in place.
// ---------------------------------------------------------------------------

function ensureMap(doc: Document, path: string[]): YAMLMap {
  const node = path.length === 0 ? doc.contents : doc.getIn(path, true);
  if (isMap(node)) return node;
  const map = new YAMLMap();
  if (path.length === 0) doc.contents = map;
  else doc.setIn(path, map);
  return map;
}

function valueNode(doc: Document, value: unknown) {
  if (typeof value === "string" && value.includes("\n")) {
    const s = new Scalar(value.endsWith("\n") ? value : value + "\n");
    s.type = Scalar.BLOCK_LITERAL;
    return s;
  }
  return doc.createNode(value);
}

/** Set (or delete, when value is undefined/null/"") a value at a path. */
export function setIn(doc: Document, path: string[], value: unknown): void {
  if (value === undefined || value === null || value === "") {
    if (doc.hasIn(path)) doc.deleteIn(path);
    return;
  }
  ensureMap(doc, path.slice(0, -1).length ? path.slice(0, -1) : []);
  const existing = doc.getIn(path, true);
  // Keep scalar styling/comments when only the value changes.
  if (isScalar(existing) && typeof value !== "object" && !(typeof value === "string" && value.includes("\n") !== String(existing.value).includes("\n"))) {
    existing.value = value;
    return;
  }
  doc.setIn(path, valueNode(doc, value));
}

export function setStageField(doc: Document, stage: string, field: string, value: unknown): void {
  setIn(doc, ["stages", stage, field], value);
}

export function setRoute(doc: Document, from: string, outcome: string, to: string | null): void {
  if (to === null) {
    if (doc.hasIn(["stages", from, "on", outcome])) doc.deleteIn(["stages", from, "on", outcome]);
    const on = doc.getIn(["stages", from, "on"], true);
    if (isMap(on) && on.items.length === 0) doc.deleteIn(["stages", from, "on"]);
    return;
  }
  const stage = doc.getIn(["stages", from], true);
  if (!isMap(stage)) throw new Error(`no stage "${from}"`);
  if (!isMap(stage.get("on", true))) {
    const on = new YAMLMap();
    on.flow = true;
    stage.set("on", on);
  }
  setIn(doc, ["stages", from, "on", outcome], to);
}

export function addStage(doc: Document, id: string, stage: Record<string, unknown>): void {
  const stages = ensureMap(doc, ["stages"]);
  if (stages.has(id)) throw new Error(`stage "${id}" already exists`);
  const node = doc.createNode(stage) as YAMLMap;
  for (const pair of node.items) {
    if (isScalar(pair.value) && typeof pair.value.value === "string" && pair.value.value.includes("\n")) {
      pair.value = valueNode(doc, pair.value.value) as Scalar;
    }
    if (isScalar(pair.key) && pair.key.value === "on" && isMap(pair.value)) pair.value.flow = true;
  }
  stages.set(id, node);
}

export function removeStage(doc: Document, id: string): void {
  if (doc.hasIn(["stages", id])) doc.deleteIn(["stages", id]);
  forEachRoute(doc, (on, pair) => {
    if (isScalar(pair.value) && pair.value.value === id) on.delete(keyOf(pair));
  });
  if (doc.getIn(["start"]) === id) doc.deleteIn(["start"]);
  if (doc.hasIn(["ui", "layout", id])) doc.deleteIn(["ui", "layout", id]);
}

export function renameStage(doc: Document, from: string, to: string): void {
  if (from === to) return;
  const stages = doc.getIn(["stages"], true);
  if (!isMap(stages)) throw new Error("no stages");
  if (stages.has(to)) throw new Error(`stage "${to}" already exists`);
  const pair = stages.items.find((p) => keyOf(p) === from);
  if (!pair) throw new Error(`no stage "${from}"`);
  if (isScalar(pair.key)) pair.key.value = to; // keeps position and comments
  else pair.key = to;
  forEachRoute(doc, (_on, p) => {
    if (isScalar(p.value) && p.value.value === from) p.value.value = to;
  });
  const start = doc.get("start", true);
  if (isScalar(start) && start.value === from) start.value = to;
  const layout = doc.getIn(["ui", "layout"], true);
  if (isMap(layout)) {
    const lp = layout.items.find((p) => keyOf(p) === from);
    if (lp) {
      if (isScalar(lp.key)) lp.key.value = to;
      else lp.key = to;
    }
  }
}

/** Pair keys are Scalar nodes when parsed, plain values when created with set(). */
function keyOf(pair: { key: unknown }): string {
  return String(isScalar(pair.key) ? pair.key.value : pair.key);
}

function forEachRoute(doc: Document, fn: (on: YAMLMap, pair: Pair) => void): void {
  const stages = doc.getIn(["stages"], true);
  if (!isMap(stages)) return;
  for (const s of stages.items) {
    if (!isMap(s.value)) continue;
    const on = s.value.get("on", true);
    if (!isMap(on)) continue;
    for (const p of [...on.items]) if (isPair(p)) fn(on, p as Pair);
  }
}

/** Store node positions under ui.layout as compact [x, y] flow sequences. */
export function setLayout(doc: Document, positions: Record<string, [number, number]>): void {
  const layout = ensureMap(doc, ["ui", "layout"]);
  for (const [id, [x, y]] of Object.entries(positions)) {
    const seq = doc.createNode([Math.round(x), Math.round(y)], { flow: true });
    layout.set(id, seq);
  }
  for (const p of [...layout.items]) {
    const key = keyOf(p);
    if (!doc.hasIn(["stages", key])) layout.delete(key);
  }
}

export function uniqueStageId(doc: Document, base: string): string {
  let id = base;
  for (let i = 2; doc.hasIn(["stages", id]); i++) id = `${base}_${i}`;
  return id;
}
