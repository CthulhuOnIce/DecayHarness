import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { MockBackend, type MockScript, defaultScript } from "../src/backends/mock";
import { buildPlace } from "../src/core/place";
import { ftsQuery, normUrl } from "../src/engine/library";
import { createApp } from "../src/server/app";
import { setup, until } from "./helpers";

const guidesDir = join(import.meta.dir, "..", "guides");
const fixture = (n: string) => readFileSync(join(import.meta.dir, "fixtures", `${n}.json`), "utf8");

/** A web and a Decaynet site that count their requests. */
function fakeWeb() {
  const hits: string[] = [];
  const fetchFn = (async (input: string | URL | Request) => {
    const url = new URL(String(input));
    hits.push(url.href);
    const json = (v: unknown) => new Response(JSON.stringify(v), { headers: { "content-type": "application/json" } });
    if (url.hostname === "news.example.com")
      return new Response(
        `<html><head><title>Fire at the Palace</title><style>x{}</style></head><body><nav>menu</nav><h1>Fire at the Palace</h1><p>The Palace Theater burned on May 3, 1931 &amp; reopened.</p><script>no()</script></body></html>`,
        { headers: { "content-type": "text/html" } },
      );
    if (url.hostname === "gone.example.com") return new Response("nope", { status: 404 });
    if (url.pathname === "/api/vocabulary") return json({});
    if (url.pathname === "/api/search") return json([{ slug: "hotel-gary", name: "Hotel Gary", kind: "building" }]);
    if (url.pathname === "/api/bundle")
      return json({ pages: [{ slug: "hotel-gary", name: "Hotel Gary", kind: "building", shapes: [{ role: "footprint", geometry: { type: "Polygon", coordinates: [[[-87.337, 41.6013], [-87.3366, 41.6013], [-87.3366, 41.6016], [-87.337, 41.6013]]] } }] }] });
    if (url.pathname === "/api/snapshot") return json({ type: "FeatureCollection", features: [] });
    return new Response("not found", { status: 404 });
  }) as typeof fetch;
  return { hits, fetchFn };
}

describe("the source library", () => {
  test("harvests every revision's sources, one entry per source, and finds them by their words", async () => {
    const { engine } = await setup({ article: readFileSync(join(import.meta.dir, "..", "pipelines", "quick-stub.yaml"), "utf8") }, new MockBackend(), { guidesDir });
    const a = await engine.createRun({ pipelineId: "article", title: "Palace Theater", issue: "" });
    const b = await engine.createRun({ pipelineId: "article", title: "Hotel Gary", issue: "" });
    await until(engine, a.id, "succeeded");
    await until(engine, b.id, "succeeded");
    const st = engine.library.stats();
    expect(st.sources).toBe(2); // the quick stub's two sources (one round each), shared by both articles
    const hits = engine.library.search("directory 1925");
    expect(hits[0]!.source.title).toBe("Polk's City Directory, 1925");
    expect(hits[0]!.snippet).toContain("[Directory]");
    expect(hits[0]!.usedBy.map((u) => u.page).sort()).toEqual(["Hotel Gary", "Palace Theater"]);
    expect(hits[0]!.source.uses).toBe(2);
    expect(engine.library.asBundleSource(hits[0]!.source)).toMatchObject({ key: "polk-s-city-directory", kind: "directory", url: "https://example.org/directory-1925" });
  });

  test("preloading: URLs fetched through the cache into text, entries, an export's sources", async () => {
    const web = fakeWeb();
    const { engine } = await setup("name: X\nstages:\n  done: { type: end }\n", new MockBackend(), { fetch: web.fetchFn });
    const added = await engine.preload(["https://news.example.com/1931/palace-fire?utm_source=x", { title: "Notes from the 1930 census", kind: "public_record", text: "Enumeration district 45-12: the Palace staff." }, "https://gone.example.com/x"], ["palace"]);
    expect(added.map((s) => s.title)).toEqual(["Fire at the Palace", "Notes from the 1930 census", "https://gone.example.com/x"]);
    const fire = engine.library.text(added[0]!.id)!.text;
    expect(fire).toContain("# Fire at the Palace");
    expect(fire).toContain("burned on May 3, 1931 & reopened.");
    expect(fire).not.toContain("menu");
    expect(fire).not.toContain("no()");
    expect(engine.library.get(added[2]!.id)!.notes).toBe("Fetch failed: HTTP 404");
    // The same page again (another tracking parameter) is the same source, and isn't fetched again.
    const before = web.hits.length;
    const again = await engine.preload(["https://www.news.example.com/1931/palace-fire/"]);
    expect(again[0]!.id).toBe(added[0]!.id);
    expect(web.hits.length).toBe(before);
    expect(engine.library.search("enumeration district")[0]!.source.title).toBe("Notes from the 1930 census");
    expect(engine.library.harvest(JSON.parse(fixture("christys-motel-court")), null, "preload")).toBe(3);
    expect(engine.library.search("herald dispatch motel")[0]!.source.publisher).toBe("La Porte County Herald-Dispatch");
    expect(normUrl("https://WWW.Example.com/a/?fbclid=1#x")).toBe("example.com/a");
    expect(ftsQuery('motel "court" OR x')).toBe('"motel" "court" "or" "x"');
  });

  test("agents: a source pack on the first turn, decay_sources, decay_source, decay_fetch", async () => {
    const web = fakeWeb();
    const prompts: string[] = [];
    const replies: Record<string, string> = {};
    const script: MockScript = async (t) => {
      prompts.push(t.text);
      replies.sources = await t.hooks.tool(t.runId, "decay_sources", { query: "palace fire" });
      replies.fetch = await t.hooks.tool(t.runId, "decay_fetch", { url: "https://news.example.com/1931/palace-fire" });
      const id = /`(src_[a-z0-9]+)`/.exec(replies.sources)?.[1] ?? "";
      replies.source = await t.hooks.tool(t.runId, "decay_source", { id });
      await t.hooks.tool(t.runId, "decay_submit", { summary: "ok" });
    };
    const yaml = `name: W\nstages:\n  w: { type: agent, prompt: Write., on: { submitted: done } }\n  done: { type: end }\n`;
    const { engine } = await setup(yaml, new MockBackend({ script }), { fetch: web.fetchFn, guidesDir });
    const run = await engine.createRun({ pipelineId: "p", title: "Palace Theater", issue: "", subjects: [{ name: "Palace Theater", kind: "building" }], sources: ["https://news.example.com/1931/palace-fire"] });
    await until(engine, run.id, "succeeded");
    expect(prompts[0]).toContain("## Sources handed to this article");
    expect(prompts[0]).toContain("**Fire at the Palace**");
    expect(prompts[0]).toContain("Search the library before the web.");
    expect(prompts[0]).toContain("## Writing this kind of page\n\n### building");
    expect(replies.sources).toContain("**Fire at the Palace**");
    expect(replies.sources).toContain('As a source: {"key":"fire-at-the-palace"');
    expect(replies.fetch).toContain("from the cache");
    expect(replies.source).toContain("Text 0–");
    expect(web.hits.filter((h) => h.includes("news.example.com"))).toHaveLength(1);
  });
});

describe("the cache", () => {
  test("site responses are reused until they expire; stats, listing and clearing", async () => {
    const web = fakeWeb();
    const { engine } = await setup("name: X\nstages:\n  done: { type: end }\n", new MockBackend(), { fetch: web.fetchFn });
    engine.updateSettings({ decaynetUrl: "https://site.example" });
    await engine.siteSearch("hotel", undefined);
    await engine.siteSearch("hotel", undefined);
    expect(web.hits.filter((h) => h.includes("/api/search"))).toHaveLength(1);
    const st = engine.cache.stats();
    expect(st.find((s) => s.kind === "site")).toMatchObject({ entries: 1, hits: 1, ttlHours: 6 });
    expect(engine.cache.list({ kind: "site" })[0]!.url).toContain("/api/search?q=hotel");
    engine.updateSettings({ ...engine.settings.get(), cacheTtlHours: { site: 0 } });
    await engine.siteSearch("hotel", undefined);
    expect(web.hits.filter((h) => h.includes("/api/search"))).toHaveLength(2); // 0 hours: not cached
    expect(engine.cache.clear({ kind: "site" })).toBe(1);
    expect(() => engine.updateSettings({ cacheTtlHours: { web: -1 } })).toThrow("cache hours");
  });
});

describe("any kind of subject", () => {
  test("an event is placed by the place it happened at; a person gets the person guide", async () => {
    const web = fakeWeb();
    const place = await buildPlace({
      site: "https://site.example",
      http: web.fetchFn,
      bundle: { pages: [{ name: "Hotel Gary fire", kind: "event", from: "1931", links: [{ predicate: "occurred_at", target: "Hotel Gary" }] }] },
    });
    expect(place.source).toBe("link");
    expect(place.via).toEqual({ predicate: "occurred_at", target: "Hotel Gary", slug: "hotel-gary" });
    expect(place.linkedShapes).toHaveLength(1);
    expect(place.center![1]).toBeCloseTo(41.6014, 3);
    // A person with nothing to place by says so, without pretending it's a place.
    const nobody = await buildPlace({ site: null, bundle: { pages: [{ name: "Tom Lee", kind: "person" }] } });
    expect(nobody.notes[0]).toContain("give it an address, or link it to a place");

    const prompts: string[] = [];
    const base = defaultScript(0);
    const { engine } = await setup(`name: W\nstages:\n  w: { type: agent, prompt: Write., on: { submitted: done } }\n  done: { type: end }\n`, new MockBackend({ script: async (t) => (prompts.push(t.text), base(t)) }), { guidesDir });
    const run = await engine.createRun({ pipelineId: "p", title: "Tom Lee", issue: "A Gary alderman.", subjects: [{ name: "Tom Lee", kind: "person" }] });
    await until(engine, run.id, "succeeded");
    expect(prompts[0]).toContain("### person");
    expect(prompts[0]).toContain("Which person?");
    expect(prompts[0]).not.toContain("### building");
  });
});

describe("the control MCP server", () => {
  test("over HTTP: start an article, follow it, search the library, clear the cache, export", async () => {
    const { engine } = await setup({ article: readFileSync(join(import.meta.dir, "..", "pipelines", "quick-stub.yaml"), "utf8") }, new MockBackend(), { guidesDir });
    const app = createApp(engine, { version: "t", trustAll: true });
    let id = 0;
    const rpc = async (method: string, params?: unknown) => (await (await app.request("/mcp", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: ++id, method, params }) })).json()) as any;
    const call = async (name: string, args: Record<string, unknown> = {}) => {
      const r = await rpc("tools/call", { name, arguments: args });
      if (r.result.isError) throw new Error(r.result.content[0].text);
      return r.result.content[0].text as string;
    };
    const init = await rpc("initialize", { protocolVersion: "2025-06-18" });
    expect(init.result.serverInfo.name).toBe("decayharness");
    const tools = (await rpc("tools/list")).result.tools.map((t: { name: string }) => t.name);
    expect(tools).toContain("start_batch");
    expect(tools).toContain("add_sources");
    expect(tools).toContain("clear_cache");

    const started = JSON.parse(await call("start_article", { title: "Gary Works", kind: "organization", brief: "The steel works." }));
    await until(engine, started.id, "succeeded");
    const got = await call("get_article", { run: started.id, bundle: true });
    expect(got).toContain('"status": "succeeded"');
    expect(got).toContain("## Check");
    expect(got).toContain("## bundle.json");
    const batch = JSON.parse(await call("start_batch", { name: "Two", subjects: "A | building\nB | person" }));
    for (const r of batch.runs) await until(engine, r.id, "succeeded");
    const exported = await call("export_bundle", { batch: batch.batch });
    expect(JSON.parse(exported).pages.map((p: { name: string }) => p.name)).toEqual(["A", "B"]);
    expect(await call("search_sources", { query: "directory 1925" })).toContain("Polk's City Directory, 1925");
    expect(await call("clear_cache", {})).toMatch(/^Removed \d+ cached/);
    expect(JSON.parse(await call("status")).runs.succeeded).toBe(3);
    await expect(call("run_action", { run: started.id, action: "explode" })).rejects.toThrow("action is");
  });

  test("the stdio bridge forwards JSON-RPC lines to a running server", async () => {
    const { engine } = await setup("name: X\nstages:\n  done: { type: end }\n");
    const app = createApp(engine, { version: "t", trustAll: true });
    const server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: (req) => app.fetch(req) });
    try {
      const proc = Bun.spawn(["bun", join(import.meta.dir, "..", "src", "cli.ts"), "mcp", "--server", `http://127.0.0.1:${server.port}`], { stdin: "pipe", stdout: "pipe" });
      proc.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} })}\n`);
      proc.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })}\n`);
      proc.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "library_stats", arguments: {} } })}\n`);
      proc.stdin.end();
      const out = (await new Response(proc.stdout).text()).trim().split("\n").map((l) => JSON.parse(l));
      expect(out.map((m) => m.id)).toEqual([1, 2]);
      expect(out[0].result.serverInfo.name).toBe("decayharness");
      expect(JSON.parse(out[1].result.content[0].text)).toMatchObject({ sources: 0 });
    } finally {
      server.stop(true);
    }
  });
});
