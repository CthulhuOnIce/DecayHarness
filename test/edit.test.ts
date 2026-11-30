import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { MockBackend } from "../src/backends/mock";
import { parseBundleText } from "../src/core/bundle";
import { applyPageEdit, changedSections, pageForm, pageIndex, patchForm, sortRows } from "../src/core/edit";
import { tryDate } from "../src/core/fuzzydate";
import { createApp } from "../src/server/app";
import { setup, until } from "./helpers";

const fixture = () => JSON.parse(readFileSync(join(import.meta.dir, "fixtures", "christys-motel-court.json"), "utf8"));

describe("editing a page's details", () => {
  test("rename, summary and lifespan: the old name is kept, the rest of the page untouched, and an existing page replaces what was edited", () => {
    const b = fixture();
    const form = pageForm(b.pages[0]);
    expect(form).toMatchObject({ name: "Christys Motel Court", kind: "building", from: "1970s" });
    const res = applyPageEdit(b, 0, { ...form, name: "Christy's Motel Court", summary: "A motel on U.S. 20.", until: "2025-10-07", confidence: "approximate" });
    const p = res.bundle.pages[0]!;
    expect(res.changed).toEqual(["identity", "names"]);
    expect(p).toMatchObject({ name: "Christy's Motel Court", summary: "A motel on U.S. 20.", until: "2025-10-07", confidence: "approximate" });
    expect(p.names).toContainEqual({ name: "Christys Motel Court", type: "historic" });
    expect(p.replace).toEqual(["identity", "names"]);
    expect(res.notes.join(" ")).toContain("existing site page");
    // Untouched: the article, the footprint, the conditions, the sources.
    expect(p.article).toEqual(b.pages[0].article);
    expect(p.shapes).toEqual(b.pages[0].shapes);
    expect(p.conditions).toEqual(b.pages[0].conditions);
    expect(res.bundle.sources).toEqual(b.sources);
    // The input isn't changed.
    expect(b.pages[0].name).toBe("Christys Motel Court");
  });

  test("timelines: rows edited, emptied rows dropped, sorting by date, nothing changed is nothing", () => {
    const b = { pages: [{ name: "Gary Works", kind: "organization", facts: { employees: 1000 } }] };
    const form = pageForm(b.pages[0] as never);
    expect(form.facts).toEqual([{ key: "employees", value: "1000", from: "", until: "", confidence: "", source: "" }]);
    expect(applyPageEdit(b, 0, form).changed).toEqual([]);
    const next = patchForm(form, {
      conditions: [{ status: "closed", from: "2000s" }, "active", { status: "" }],
      facts: [{ key: "employees", value: "18000", in: "1919" }],
      links: [{ predicate: "occupies", target: "Gary Works mill", target_kind: "site" }],
    });
    const res = applyPageEdit(b, 0, next, { replaceEdited: true });
    const p = res.bundle.pages[0]!;
    expect(p.conditions).toEqual([{ status: "closed", from: "2000s" }, { status: "active" }]);
    expect(p.facts).toEqual([{ key: "employees", value: 18000, from: "1919", until: "1919" }]);
    expect(p.links).toEqual([{ predicate: "occupies", target: "Gary Works mill", target_kind: "site" }]);
    expect(p.replace).toBeUndefined(); // not on the site yet: nothing to replace
    expect(changedSections(form, next)).toEqual(["conditions", "facts", "links"]);
    const sorted = sortRows([{ from: "1990" }, { from: "" }, { from: "1920s" }, { from: "c. 1950" }] as never[], (d) => tryDate(d)?.date ?? null);
    expect(sorted.map((r: { from: string }) => r.from)).toEqual(["1920s", "c. 1950", "1990", ""]);
    expect(() => applyPageEdit(b, 0, { ...form, name: " " })).toThrow("needs a name");
    expect(pageIndex({ pages: [{ name: "A" }, { name: "B", slug: "bee" }] }, "bee")).toBe(1);
    expect(() => pageIndex({ pages: [{ name: "A" }] }, 3)).toThrow("no page 3");
  });

  test("on a run (HTTP and MCP): saved as a revision, with a note in the conversation", async () => {
    const { engine, store } = await setup({ article: readFileSync(join(import.meta.dir, "..", "pipelines", "quick-stub.yaml"), "utf8") }, new MockBackend(), { guidesDir: join(import.meta.dir, "..", "guides") });
    const run = await engine.createRun({ pipelineId: "article", title: "Palace Theater", issue: "", seed: fixture(), subjects: [{ name: "Palace Theater", kind: "building" }] });
    await until(engine, run.id, "succeeded");
    const app = createApp(engine, { version: "t", trustAll: true });
    const res = (await (
      await app.request(`/api/runs/${run.id}/page`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ name: "Palace Theatre", conditions: [{ status: "active", from: "1925", until: "1972" }, { status: "demolished", from: "1990" }], note: "Fixed the name" }),
      })
    ).json()) as { changed: string[]; notes: string[] };
    // The writer had already recorded the old name, so it isn't added again.
    expect(res.changed).toEqual(["identity", "conditions"]);
    const last = store.revision(run.id)!;
    expect(last.summary).toBe("Fixed the name");
    expect(last.stage).toBe("human");
    const p = parseBundleText(last.bundle).bundle!.pages[0]!;
    expect(p.name).toBe("Palace Theatre");
    expect(p.replace).toEqual(["identity", "conditions"]);
    expect(p.names).toContainEqual(expect.objectContaining({ name: "Christys Motel Court" }));
    expect(store.log(run.id).at(-1)!.body).toContain("existing site page");

    let id = 0;
    const call = async (name: string, args: Record<string, unknown>) =>
      ((await (await app.request("/mcp", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: ++id, method: "tools/call", params: { name, arguments: args } }) })).json()) as any).result.content[0].text as string;
    const out = await call("edit_article", { run: run.id, summary: "The movie palace at 791 Broadway.", until: "1990" });
    expect(out).toMatch(/^Changed identity; saved as revision \d+\./);
    expect(parseBundleText(store.revision(run.id)!.bundle).bundle!.pages[0]!.summary).toBe("The movie palace at 791 Broadway.");
    expect(await call("edit_article", { run: run.id, until: "1990" })).toBe("Nothing changed.");
  });
});
