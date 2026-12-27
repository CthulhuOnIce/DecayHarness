// Editing the bundle by path, and reading parts of it, without rewriting files.
import { expect, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { applyEdits, getAt, outline, parsePath } from "../src/core/jsonpath";
import { editFileTool, readFileTool, writeFileTool } from "../src/engine/files-tools";
import { tempDir } from "./helpers";

test("paths, and edits that apply together or not at all", () => {
  expect(parsePath("pages[0].conditions[-]")).toEqual(["pages", 0, "conditions", "-"]);
  expect(parsePath('pages[1]["odd key"].x')).toEqual(["pages", 1, "odd key", "x"]);
  const doc = { pages: [{ name: "Palace", conditions: [{ status: "open" }, { status: "closed" }] }] };
  const { doc: next, done } = applyEdits(doc, [
    { op: "set", path: "pages[0].summary", value: "A theater." },
    { op: "insert", path: "pages[0].conditions[1]", value: { status: "vacant" } },
    { op: "insert", path: "pages[0].conditions[-]", value: { status: "demolished" } },
    { op: "move", path: "pages[0].conditions[0]", to: "pages[0].conditions[-]" },
    { op: "remove", path: "pages[0].name" },
  ]);
  expect(next.pages[0] as unknown).toEqual({ summary: "A theater.", conditions: [{ status: "vacant" }, { status: "closed" }, { status: "demolished" }, { status: "open" }] });
  expect(done).toHaveLength(5);
  expect(doc.pages[0]!.conditions).toHaveLength(2); // the original is untouched
  expect(() => applyEdits(doc, [{ op: "set", path: "pages[0].summary", value: "x" }, { op: "remove", path: "pages[3]" }])).toThrow(/Edit 2 .*Nothing was changed/);
  expect(getAt(next, "pages[0].conditions[2].status")).toBe("demolished");
  expect(outline({ pages: [{ name: "Palace", conditions: [{ status: "open" }] }] })).toContain("pages[0]: Palace");
});

test("the file tools keep bundle.json valid and read it by part", () => {
  const dir = tempDir();
  expect(writeFileTool(dir, { file: "bundle.json", content: "{ not json" })).toContain("isn't valid JSON");
  expect(writeFileTool(dir, { file: "bundle.json", content: JSON.stringify({ sources: [], pages: [{ name: "Palace", conditions: [] }] }) })).toContain("Wrote");
  expect(editFileTool(dir, { ops: [{ op: "insert", path: "pages[0].conditions[-]", value: { status: "open", from: "1925" } }] })).toContain("Done");
  expect(JSON.parse(readFileSync(join(dir, "bundle.json"), "utf8")).pages[0].conditions).toEqual([{ status: "open", from: "1925" }]);
  expect(editFileTool(dir, { ops: [{ op: "remove", path: "pages[0].nope" }] })).toContain("Nothing was changed");
  expect(readFileTool(dir, { path: "pages[0].conditions" })).toContain('"1925"');
  expect(readFileTool(dir, { outline: true })).toContain("pages[0]: Palace");
  expect(readFileTool(dir, { file: "../secrets" })).toContain("isn't a file in the article folder");
  writeFileSync(join(dir, "images.md"), "## One\nurl: a\n");
  expect(editFileTool(dir, { file: "images.md", find: "url: a", replace: "url: b" })).toBe("Changed images.md.");
  expect(editFileTool(dir, { file: "images.md", append: "## Two\nurl: c" })).toBe("Added to images.md.");
  expect(readFileSync(join(dir, "images.md"), "utf8")).toBe("## One\nurl: b\n\n## Two\nurl: c\n");
  // Long text is read a page at a time.
  writeFileSync(join(dir, "DOSSIER.md"), "x".repeat(30_000));
  expect(readFileTool(dir, { file: "DOSSIER.md" })).toContain("Read on with offset 12000");
});
