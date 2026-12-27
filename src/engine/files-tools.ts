/**
 * The article folder's files for agents, without file access: read a file (or
 * one part of the bundle by path), edit the bundle by path, or write a file
 * whole. Every change is checked before it's saved, so bundle.json always stays
 * readable JSON.
 */
import { existsSync, readFileSync, readdirSync, renameSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { type EditOp, applyEdits, getAt, outline } from "../core/jsonpath";
import { BUNDLE_FILE, IMAGES_FILE } from "./article";

const PAGE = 12_000;

/** A file directly in the article folder, by name only. */
function fileIn(dir: string, name: string): string {
  const f = basename(String(name || BUNDLE_FILE).trim());
  if (!f || f.startsWith(".") || f !== String(name || BUNDLE_FILE).trim()) throw new Error(`"${name}" isn't a file in the article folder: give just its name, like ${BUNDLE_FILE} or DOSSIER.md`);
  return join(dir, f);
}

function page(text: string, offset: number, what: string): string {
  const start = Math.max(0, Math.floor(offset) || 0);
  const part = text.slice(start, start + PAGE);
  const more = start + PAGE < text.length ? `\n\n[${what}: characters ${start}–${start + part.length} of ${text.length}. Read on with offset ${start + part.length}.]` : start ? `\n\n[${what}: the end, from character ${start}.]` : "";
  return part + more;
}

export function readFileTool(dir: string, args: Record<string, unknown>): string {
  try {
    return readFileToolInner(dir, args);
  } catch (err) {
    return (err as Error).message;
  }
}

function readFileToolInner(dir: string, args: Record<string, unknown>): string {
  const name = String(args.file ?? BUNDLE_FILE);
  const path = fileIn(dir, name);
  if (!existsSync(path)) {
    const there = existsSync(dir) ? readdirSync(dir).filter((f) => !f.startsWith(".")).join(", ") : "";
    return `There is no ${name} in the article folder${there ? ` (it has ${there})` : ""}.`;
  }
  const text = readFileSync(path, "utf8");
  const at = typeof args.path === "string" ? args.path.trim() : "";
  if (basename(path) === BUNDLE_FILE && (at || args.outline === true)) {
    let doc: unknown;
    try {
      doc = JSON.parse(text);
    } catch (err) {
      return `${BUNDLE_FILE} isn't valid JSON (${(err as Error).message}); read it without a path.`;
    }
    if (args.outline === true && !at) return `Outline of ${BUNDLE_FILE} (read a part with path):\n\n${outline(doc)}`;
    const v = getAt(doc, at);
    if (v === undefined) return `${at} isn't in ${BUNDLE_FILE}.\n\nOutline:\n\n${outline(doc)}`;
    return page(typeof v === "string" ? v : JSON.stringify(v, null, 1), Number(args.offset ?? 0), `${BUNDLE_FILE} ${at}`);
  }
  return page(text, Number(args.offset ?? 0), name);
}

function save(path: string, text: string) {
  const tmp = `${path}.tmp-${process.pid}`;
  writeFileSync(tmp, text);
  renameSync(tmp, path);
}

export function writeFileTool(dir: string, args: Record<string, unknown>): string {
  try {
    return writeFileToolInner(dir, args);
  } catch (err) {
    return (err as Error).message;
  }
}

function writeFileToolInner(dir: string, args: Record<string, unknown>): string {
  const name = String(args.file ?? "");
  if (name !== BUNDLE_FILE && name !== IMAGES_FILE) return `Write ${BUNDLE_FILE} or ${IMAGES_FILE}.`;
  const content = typeof args.content === "string" ? args.content : args.content !== undefined && name === BUNDLE_FILE ? JSON.stringify(args.content, null, 2) : null;
  if (content === null) return "Give the file's whole new text as `content`.";
  if (name === BUNDLE_FILE) {
    try {
      JSON.parse(content);
    } catch (err) {
      return `That isn't valid JSON (${(err as Error).message}), so ${BUNDLE_FILE} was left as it was.`;
    }
  }
  save(fileIn(dir, name), content.endsWith("\n") ? content : `${content}\n`);
  return `Wrote ${name} (${content.length} characters).`;
}

export function editFileTool(dir: string, args: Record<string, unknown>): string {
  try {
    return editFileToolInner(dir, args);
  } catch (err) {
    return (err as Error).message;
  }
}

function editFileToolInner(dir: string, args: Record<string, unknown>): string {
  const name = String(args.file ?? BUNDLE_FILE);
  const path = fileIn(dir, name);
  if (name === BUNDLE_FILE) {
    if (!existsSync(path)) return `There is no ${BUNDLE_FILE} yet: write it first with the write tool.`;
    let doc: unknown;
    try {
      doc = JSON.parse(readFileSync(path, "utf8"));
    } catch (err) {
      return `${BUNDLE_FILE} isn't valid JSON (${(err as Error).message}): write it whole instead.`;
    }
    const ops = (Array.isArray(args.ops) ? args.ops : args.op ? [args] : []) as EditOp[];
    if (!ops.length) return "Give `ops`: a list of edits, each { op: set|insert|remove|move, path, value (set, insert), to (move) }.";
    try {
      const { doc: next, done } = applyEdits(doc, ops);
      save(path, JSON.stringify(next, null, 2) + "\n");
      return `Done: ${done.join("; ")}.`;
    } catch (err) {
      return (err as Error).message;
    }
  }
  // Text files (images.md): replace one exact passage, or add to the end.
  const text = existsSync(path) ? readFileSync(path, "utf8") : "";
  if (typeof args.append === "string") {
    save(path, `${text.replace(/\s*$/, "")}${text.trim() ? "\n\n" : ""}${args.append.trim()}\n`);
    return `Added to ${name}.`;
  }
  const find = typeof args.find === "string" ? args.find : "";
  if (!find) return `For ${name}, give find and replace (one exact passage) or append.`;
  const n = text.split(find).length - 1;
  if (n !== 1) return n ? `That passage is in ${name} ${n} times: include more of it so it's only once.` : `That passage isn't in ${name}.`;
  save(path, text.replace(find, String(args.replace ?? "")));
  return `Changed ${name}.`;
}
