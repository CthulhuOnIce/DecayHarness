import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MockBackend } from "../src/backends/mock";
import { Engine } from "../src/engine/engine";
import { PipelineRepo } from "../src/engine/pipelines";
import { Store } from "../src/engine/store";
import { createApp } from "../src/server/app";

const cleanups: (() => void | Promise<void>)[] = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
});

async function setup(token?: string) {
  const root = mkdtempSync(join(tmpdir(), "gauntlet-server-"));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  const web = join(root, "web");
  mkdirSync(join(web, "assets"), { recursive: true });
  writeFileSync(join(web, "index.html"), "<!doctype html><title>Gauntlet</title>");
  writeFileSync(join(web, "assets", "index-abc123.js"), "console.log('" + "x".repeat(4000) + "');");
  writeFileSync(join(web, "manifest.webmanifest"), "{}");
  const engine = new Engine({ store: new Store(), backend: new MockBackend(), pipelines: new PipelineRepo(join(root, "pipelines")), dataDir: join(root, "data"), articlesDir: join(root, "articles") });
  await engine.start();
  cleanups.push(() => engine.stop());
  const app = createApp(engine, { version: "test", webDir: web, token, trustAll: true });
  return (path: string, init?: RequestInit) => app.request(`http://127.0.0.1${path}`, init);
}

test("with a token, the app shell loads but the API needs the token", async () => {
  const req = await setup("s3cret");
  for (const path of ["/", "/runs/abc", "/manifest.webmanifest", "/assets/index-abc123.js"]) {
    expect((await req(path)).status).toBe(200);
  }
  const denied = await req("/api/runs");
  expect(denied.status).toBe(401);
  expect(await denied.json()).toEqual({ error: "unauthorized", auth: true });
  expect((await req("/api/runs", { method: "POST", headers: { "content-type": "application/json" }, body: "{}" })).status).toBe(401);

  // ?token= sets the cookie and redirects without it.
  const login = await req("/runs/abc?token=s3cret");
  expect(login.status).toBe(302);
  expect(login.headers.get("location")).toBe("/runs/abc");
  const cookie = login.headers.get("set-cookie")!.split(";")[0]!;
  expect((await req("/api/runs", { headers: { cookie } })).status).toBe(200);
  expect((await req("/api/runs", { headers: { authorization: "Bearer s3cret" } })).status).toBe(200);
  expect((await req("/api/runs", { headers: { cookie: "decay_token=wrong" } })).status).toBe(401);
});

test("assets are served even where CompressionStream doesn't exist", async () => {
  const req = await setup();
  const saved = (globalThis as any).CompressionStream;
  delete (globalThis as any).CompressionStream;
  try {
    const res = await req("/assets/index-abc123.js", { headers: { "accept-encoding": "gzip, deflate, br" } });
    expect(res.status).toBe(200);
    expect(res.headers.get("content-encoding")).toBe("gzip");
    expect(new TextDecoder().decode(Bun.gunzipSync(new Uint8Array(await res.arrayBuffer())))).toStartWith("console.log('xxx");
    const plain = await req("/assets/index-abc123.js");
    expect(plain.headers.get("content-encoding")).toBeNull();
    expect(await plain.text()).toStartWith("console.log('xxx");
    expect((await req("/assets/..%2Findex.html")).status).toBe(404);
  } finally {
    (globalThis as any).CompressionStream = saved;
  }
});

test("hashed assets are cached for good and compressed; the shell is not cached", async () => {
  const req = await setup();
  const asset = await req("/assets/index-abc123.js", { headers: { "accept-encoding": "gzip" } });
  expect(asset.status).toBe(200);
  expect(asset.headers.get("cache-control")).toContain("immutable");
  expect(asset.headers.get("content-encoding")).toBe("gzip");
  for (const path of ["/", "/runs/abc"]) {
    const shell = await req(path);
    expect(shell.headers.get("cache-control")).toBe("no-cache");
  }
  // A previous build's script is a 404, not the HTML page (which a browser
  // refuses as a script, leaving a blank screen).
  for (const path of ["/assets/index-OLD.js", "/assets/Editor-OLD.css", "/missing.png"]) {
    const res = await req(path);
    expect(res.status).toBe(404);
    expect(res.headers.get("content-type")).not.toContain("text/html");
  }
});
