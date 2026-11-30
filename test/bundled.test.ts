import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pipelineHash, resetBundled, syncBundled } from "../src/engine/bundled";
import { PipelineRepo } from "../src/engine/pipelines";

const yaml = (name: string, extra = "") => `name: ${name}\nstages:\n  w: { type: agent, prompt: Write.${extra}, on: { submitted: done } }\n  done: { type: end }\n`;

describe("the bundled pipelines and the user's copies", () => {
  test("unedited copies follow updates, retired ones go, edited and deleted ones are left alone", () => {
    const root = mkdtempSync(join(tmpdir(), "dh-bundled-"));
    const src = join(root, "src");
    const dir = join(root, "mine");
    mkdirSync(src);
    mkdirSync(dir);
    const put = (f: string, text: string) => writeFileSync(join(src, f), text);
    put("article.yaml", yaml("Article"));
    put("stub.yaml", yaml("Stub"));
    put("old.yaml", yaml("Old"));
    expect(syncBundled(src, dir).added.sort()).toEqual(["article.yaml", "old.yaml", "stub.yaml"]);

    // A new release: article changes, old is retired, the user edited stub and deleted nothing yet.
    writeFileSync(join(dir, "stub.yaml"), yaml("Stub", " Mine."));
    put("article.yaml", yaml("Article", " Better."));
    put("stub.yaml", yaml("Stub", " Better."));
    unlinkSync(join(src, "old.yaml"));
    writeFileSync(join(src, ".history.json"), JSON.stringify({ "old.yaml": [pipelineHash(yaml("Old"))] }));
    const r = syncBundled(src, dir);
    expect(r).toEqual({ added: [], updated: ["article.yaml"], removed: ["old.yaml"], edited: ["stub.yaml"] });
    expect(readFileSync(join(dir, "article.yaml"), "utf8")).toContain("Better.");
    expect(readFileSync(join(dir, "stub.yaml"), "utf8")).toContain("Mine.");
    expect(existsSync(join(dir, "old.yaml"))).toBe(false);

    // Deleted by the user: stays deleted.
    unlinkSync(join(dir, "article.yaml"));
    expect(syncBundled(src, dir).added).toEqual([]);

    // Reset to bundled: the shipped version comes back and is followed again.
    const repo = new PipelineRepo(dir, src);
    expect(repo.list().find((p) => p.id === "stub")!.bundled).toBe("changed");
    expect(repo.reset("stub")).toContain("Better.");
    expect(repo.list().find((p) => p.id === "stub")!.bundled).toBe("same");
    put("stub.yaml", yaml("Stub", " Best."));
    expect(syncBundled(src, dir).updated).toEqual(["stub.yaml"]);
    expect(() => resetBundled(src, dir, "nope")).toThrow("isn't one of");
  });

  test("an old ledger (a list of names) and a copy matching a released version", () => {
    const root = mkdtempSync(join(tmpdir(), "dh-bundled-"));
    const src = join(root, "src");
    const dir = join(root, "mine");
    mkdirSync(src);
    mkdirSync(dir);
    writeFileSync(join(src, "article.yaml"), yaml("Article", " New."));
    writeFileSync(join(src, ".history.json"), JSON.stringify({ "article.yaml": [pipelineHash(yaml("Article"))], "orchestrated.yaml": [pipelineHash(yaml("Boss"))] }));
    writeFileSync(join(dir, ".examples.json"), JSON.stringify(["article.yaml", "orchestrated.yaml"]));
    writeFileSync(join(dir, "article.yaml"), yaml("Article"));
    writeFileSync(join(dir, "orchestrated.yaml"), yaml("Boss"));
    expect(syncBundled(src, dir)).toEqual({ added: [], updated: ["article.yaml"], removed: ["orchestrated.yaml"], edited: [] });
  });

  test("the shipped history knows every bundled pipeline's past versions", () => {
    const history = JSON.parse(readFileSync(join(import.meta.dir, "..", "pipelines", ".history.json"), "utf8")) as Record<string, string[]>;
    for (const f of ["article.yaml", "orchestrated.yaml", "quick-stub.yaml", "group.yaml"]) expect(history[f]?.length).toBeGreaterThan(0);
  });
});
