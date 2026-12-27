#!/usr/bin/env bun
/** decayharness — agent pipelines that research and write Decaynet page bundles, in parallel */
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { MockBackend } from "./backends/mock";
import { NoBackend } from "./backends/none";
import { OpencodeBackend } from "./backends/opencode";
import { NativeBackend } from "./backends/native";
import { RouterBackend } from "./backends/router";
import type { AgentBackend } from "./backends/types";
import { loadPipeline } from "./core/yamlio";
import { Engine } from "./engine/engine";
import { syncBundled } from "./engine/bundled";
import { PipelineRepo } from "./engine/pipelines";
import { SettingsStore } from "./engine/settings";
import { Store } from "./engine/store";
import { contextLabel, priceLabel, searchModels } from "./core/models";
import type { ModelCatalog } from "./core/types";
import { tailscaleAddress } from "./server/access";
import { createApp } from "./server/app";
import { checkBundle, formatReport } from "./core/checks";
import { DEFAULT_VOCABULARY, fromDecaynet } from "./core/vocabulary";

const ROOT = resolve(import.meta.dir, "..");
const VERSION = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")).version as string;

const HELP = `decayharness ${VERSION}

Agent pipelines that research and write Decaynet articles (page bundles),
many at once, and a viewer for any bundle.

Usage:
  decayharness serve [options]        Start the server and web UI
  decayharness check <bundle.json> [--images images.md] [--site URL] [--min-words N]
                                      Check a bundle the way a check stage does (offline:
                                      the built-in vocabulary, or --site's)
  decayharness validate <file.yaml>   Check a pipeline file
  decayharness run <pipeline> --title T [--brief TEXT|@file] [--seed @bundle.json]
                                      Start one article on a running server
  decayharness batch <pipeline> (--subjects @file | --bundle @export.json) [--name N] [--queue]
                                      Start many articles: one per subject line
                                      ("Name | kind | address | notes"), or one rewrite
                                      per page of an exported bundle
  decayharness runs                   List runs on a running server
  decayharness bundle <run> [-o file.json]
                                      Write a run's article (its bundle)
  decayharness export <run> [--with-bundle] [-o file.md]
                                      Write a run's conversation as markdown
  decayharness models [search words]  List OpenCode models with prices
  decayharness mcp [--server URL] [--token T]
                                      DecayHarness as an MCP server over stdio (for Claude
                                      Desktop, Claude Code…): forwards to a running server's /mcp

Serve options:
  --port N                 Port (default 7319)
  --host H                 auto | localhost | tailscale | <ip>  (default auto:
                           localhost plus this machine's Tailscale address)
  --data DIR               Data directory (default ${defaultDataDir()})
  --pipelines DIR          Pipeline YAML directory (default <data>/pipelines)
  --articles DIR           Where article folders go (default <data>/articles)
  --backend B              native | opencode | mock | none (default native:
                           DecayHarness runs agents itself on the providers in
                           Settings › Models, and on OpenCode's models when OpenCode
                           is running; opencode: OpenCode only; none: no agents)
  --opencode-url URL       OpenCode service URL (default: discover the local service)
  --opencode-password PW   OpenCode service password (or OPENCODE_SERVER_PASSWORD)
  --ensure-opencode        Start the OpenCode service if it is not running
  --token T                Also require this token (or DECAYHARNESS_TOKEN)
  --allow CIDR             Extra network allowed besides localhost/Tailscale (repeatable)
  --mock-delay MS          Pace of the mock backend (default 1500)

Client options:
  --server URL             DecayHarness server (default http://127.0.0.1:7319)
`;

function defaultDataDir(): string {
  if (process.env.DECAYHARNESS_HOME) return process.env.DECAYHARNESS_HOME;
  if (process.platform === "win32") return join(process.env.LOCALAPPDATA ?? join(homedir(), "AppData", "Local"), "decayharness");
  return join(process.env.XDG_DATA_HOME ?? join(homedir(), ".local", "share"), "decayharness");
}

async function serve(argv: string[]) {
  const { values: v } = parseArgs({
    args: argv,
    options: {
      port: { type: "string", default: process.env.DECAYHARNESS_PORT ?? "7319" },
      host: { type: "string", default: process.env.DECAYHARNESS_HOST ?? "auto" },
      data: { type: "string" },
      pipelines: { type: "string" },
      articles: { type: "string" },
      backend: { type: "string", default: process.env.DECAYHARNESS_BACKEND ?? "native" },
      "opencode-url": { type: "string", default: process.env.OPENCODE_URL },
      "opencode-password": { type: "string", default: process.env.OPENCODE_SERVER_PASSWORD },
      "ensure-opencode": { type: "boolean", default: false },
      token: { type: "string", default: process.env.DECAYHARNESS_TOKEN },
      allow: { type: "string", multiple: true, default: [] },
      "mock-delay": { type: "string", default: "1500" },
    },
  });
  const port = Number(v.port);
  const dataDir = resolve(v.data ?? defaultDataDir());
  mkdirSync(dataDir, { recursive: true });
  const pipelines = new PipelineRepo(resolve(v.pipelines ?? join(dataDir, "pipelines")), join(ROOT, "pipelines"));
  const synced = syncBundled(join(ROOT, "pipelines"), pipelines.dir);
  if (synced.added.length) console.log(`  added pipelines: ${synced.added.join(", ")}`);
  if (synced.updated.length) console.log(`  updated pipelines to this version: ${synced.updated.join(", ")}`);
  if (synced.removed.length) console.log(`  removed retired pipelines: ${synced.removed.join(", ")}`);
  if (synced.edited.length) console.log(`  kept your edited pipelines: ${synced.edited.join(", ")} (Pipelines › Reset to bundled for the new version)`);

  const settings = new SettingsStore(join(dataDir, "settings.json"));
  let backend: AgentBackend;
  if (v.backend === "mock") backend = new MockBackend({ delayMs: Number(v["mock-delay"]) });
  else if (v.backend === "none") backend = new NoBackend();
  else if (v.backend === "opencode")
    backend = new OpencodeBackend({ url: v["opencode-url"], password: v["opencode-password"], ensure: v["ensure-opencode"] });
  else if (v.backend === "native")
    backend = new RouterBackend(
      new NativeBackend({ dataDir, providers: () => settings.get().providers ?? [] }),
      new OpencodeBackend({ url: v["opencode-url"], password: v["opencode-password"], ensure: v["ensure-opencode"] }),
    );
  else throw new Error(`unknown backend ${v.backend}`);

  const store = new Store(join(dataDir, "decayharness.db"));
  const articlesDir = resolve(v.articles ?? join(dataDir, "articles"));
  mkdirSync(articlesDir, { recursive: true });
  const engine = new Engine({
    store,
    backend,
    pipelines,
    dataDir,
    articlesDir,
    guidesDir: join(ROOT, "guides"),
    mcpBaseUrl: () => `http://127.0.0.1:${port}`,
    settings,
  });
  try {
    await engine.start();
  } catch (err) {
    if (backend instanceof OpencodeBackend) throw new Error(`${(err as Error).message}\n  (To run pipelines without agents, like skeleton, start with --backend none.)`);
    throw err;
  }

  const webDir = join(ROOT, "web", "dist");
  warnIfStaleUi(webDir, join(ROOT, "web"));
  const app = createApp(engine, { version: VERSION, webDir, token: v.token, allow: v.allow });
  const hosts = resolveHosts(v.host!);
  const servers = hosts.map((hostname) =>
    Bun.serve({
      hostname,
      port,
      idleTimeout: 255, // SSE keepalives every 20s keep long streams open
      maxRequestBodySize: 4 * 1024 ** 3, // a Workbench book with its scans
      fetch: (req, server) => app.fetch(req, { server }),
    }),
  );

  console.log(`decayharness ${VERSION} · bun ${Bun.version} · ${process.platform} · backend: ${backend.name}${backend instanceof OpencodeBackend ? ` (${backend.baseUrl})` : ""}${backend instanceof RouterBackend ? ` (providers: ${(settings.get().providers ?? []).map((x) => x.name).join(", ") || "none yet, add one in Settings › Models"})` : ""}`);
  for (const h of hosts) console.log(`  http://${h.includes(":") ? `[${h}]` : h}:${port}/`);
  if (!hosts.some((h) => h !== "127.0.0.1")) console.log("  (no Tailscale address found; reachable from this machine only)");
  console.log(`  data: ${dataDir}\n  pipelines: ${pipelines.dir}\n  articles: ${articlesDir}`);
  const st = engine.settings.get();
  console.log(`  default model: ${st.defaultModel ?? "none set: set one in Settings"}${st.maxCostUsd ? ` · cost cap $${st.maxCostUsd}/run` : ""} · ${engine.maxConcurrent()} runs at once`);
  console.log(`  vocabulary: ${st.decaynetUrl ? `from ${st.decaynetUrl}` : "built-in (set a Decaynet site in Settings to use its own)"}`);

  const shutdown = async () => {
    console.log("\nstopping…");
    for (const s of servers) s.stop(true);
    await engine.stop();
    store.close();
    process.exit(0);
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

function resolveHosts(host: string): string[] {
  const ts = tailscaleAddress();
  switch (host) {
    case "auto":
      return ts ? ["127.0.0.1", ts] : ["127.0.0.1"];
    case "localhost":
      return ["127.0.0.1"];
    case "tailscale":
      if (!ts) throw new Error("no Tailscale address found on this machine");
      return ["127.0.0.1", ts];
    default:
      return host === "127.0.0.1" ? [host] : ["127.0.0.1", host];
  }
}

function validate(file: string | undefined) {
  if (!file) throw new Error("usage: decayharness validate <file.yaml>");
  const { pipeline, diagnostics } = loadPipeline(readFileSync(file, "utf8"));
  for (const d of diagnostics) {
    const where = d.line ? `${file}:${d.line}:${d.col}` : file;
    console.log(`${where}: ${d.severity}: ${d.message}${d.stage ? ` [${d.stage}]` : ""}`);
  }
  const errors = diagnostics.filter((d) => d.severity === "error").length;
  if (pipeline && !errors) console.log(`${file}: ok — "${pipeline.name}", ${Object.keys(pipeline.stages).length} stages`);
  process.exit(errors ? 1 : 0);
}

async function check(argv: string[]) {
  const { values: v, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      images: { type: "string" },
      site: { type: "string" },
      "min-words": { type: "string" },
      "fail-on": { type: "string" },
      seed: { type: "string" },
      json: { type: "boolean", default: false },
    },
  });
  const file = positionals[0];
  if (!file) throw new Error("usage: decayharness check <bundle.json> [--images images.md] [--site URL] [--min-words N] [--seed seed.json]");
  let vocabulary = DEFAULT_VOCABULARY;
  if (v.site) {
    const res = await fetch(`${v.site.replace(/\/+$/, "")}/api/vocabulary`);
    if (!res.ok) throw new Error(`${v.site} answered ${res.status} for its vocabulary`);
    vocabulary = fromDecaynet(await res.json(), v.site);
  }
  const images = v.images ?? (existsSync(file.replace(/\.json$/i, ".md")) ? file.replace(/\.json$/i, ".md") : undefined);
  const report = checkBundle({
    bundle: readFileSync(file, "utf8"),
    images: images ? readFileSync(images, "utf8") : null,
    seed: v.seed ? JSON.parse(readFileSync(v.seed, "utf8")) : undefined,
    vocabulary,
    rules: {
      ...(v["min-words"] ? { min_words: Number(v["min-words"]) } : {}),
      ...(v["fail-on"] ? { fail_on: v["fail-on"] as "major" } : {}),
      ...(images ? {} : { images: "off" as const }),
      ...(v.seed ? { preserve: ["id", "slug", "shapes"] as ("id" | "slug" | "shapes")[] } : {}),
    },
  });
  if (v.json) console.log(JSON.stringify({ ...report, bundle: undefined }, null, 2));
  else console.log(`${file}${images ? ` + ${images}` : ""} (vocabulary: ${vocabulary.origin})\n\n${formatReport(report, { max: 500 })}`);
  process.exit(report.ok ? 0 : 1);
}

async function client(cmd: "run" | "runs" | "models" | "export" | "bundle" | "batch", argv: string[]) {
  const { values: v, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      server: { type: "string", default: process.env.DECAYHARNESS_SERVER ?? "http://127.0.0.1:7319" },
      title: { type: "string" },
      brief: { type: "string", default: "" },
      issue: { type: "string", default: "" },
      seed: { type: "string" },
      subjects: { type: "string" },
      bundle: { type: "string" },
      name: { type: "string" },
      notes: { type: "string" },
      queue: { type: "boolean", default: false },
      "with-bundle": { type: "boolean", default: false },
      token: { type: "string", default: process.env.DECAYHARNESS_TOKEN },
      out: { type: "string", short: "o" },
    },
  });
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (v.token) headers.authorization = `Bearer ${v.token}`;
  const call = async (path: string, init?: RequestInit) => {
    const res = await fetch(`${v.server}${path}`, { ...init, headers });
    const body = await res.json();
    if (!res.ok) throw new Error((body as { error?: string }).error ?? res.statusText);
    return body;
  };
  const fileArg = (x: string | undefined) => (x === undefined ? undefined : x.startsWith("@") ? readFileSync(x.slice(1), "utf8") : x);
  const save = async (path: string, fallback: string) => {
    const res = await fetch(`${v.server}${path}`, { headers });
    if (!res.ok) throw new Error(((await res.json().catch(() => ({}))) as { error?: string }).error ?? res.statusText);
    const text = await res.text();
    if (v.out) {
      await Bun.write(v.out, text);
      console.log(`wrote ${v.out}`);
    } else if (fallback) process.stdout.write(text);
  };
  if (cmd === "export") {
    const id = positionals[0];
    if (!id) throw new Error("usage: decayharness export <run id> [--with-bundle] [-o file.md]");
    return save(`/api/runs/${encodeURIComponent(id)}/export.md${v["with-bundle"] ? "?bundle=1" : ""}`, "stdout");
  }
  if (cmd === "bundle") {
    const id = positionals[0];
    if (!id) throw new Error("usage: decayharness bundle <run id> [-o file.json]");
    return save(`/api/runs/${encodeURIComponent(id)}/bundle.json`, "stdout");
  }
  if (cmd === "models") {
    const cat = (await call("/api/models?refresh=1")) as ModelCatalog;
    if (cat.error) console.error(`warning: ${cat.error}`);
    const found = searchModels(cat.models, positionals.join(" "));
    for (const m of found.slice(0, 60)) {
      const flags = [m.enabled ? "" : "disabled", m.variants.length ? `variants: ${m.variants.join("/")}` : ""].filter(Boolean).join(", ");
      console.log(`${m.ref.padEnd(44)} ${m.name.padEnd(34)} ${priceLabel(m).padEnd(24)} ${contextLabel(m).padEnd(10)} ${flags}`);
    }
    console.log(`\n${found.length} of ${cat.models.length} models${positionals.length ? ` match "${positionals.join(" ")}"` : ""}. Prices are USD per 1M tokens. OpenCode default: ${cat.opencodeDefault ?? "unknown"}`);
    return;
  }
  if (cmd === "runs") {
    for (const r of (await call("/api/runs")) as { id: string; status: string; title: string; stage: string; pipelineName: string }[]) {
      console.log(`${r.id}  ${r.status.padEnd(9)}  ${(r.stage ?? "").padEnd(16)}  ${r.pipelineName} · ${r.title}`);
    }
    return;
  }
  const pipelineId = positionals[0];
  if (cmd === "batch") {
    if (!pipelineId || (!v.subjects && !v.bundle)) throw new Error("usage: decayharness batch <pipeline> (--subjects @file | --bundle @export.json) [--name N] [--notes TEXT] [--queue]");
    const res = (await call("/api/batches", {
      method: "POST",
      body: JSON.stringify({ pipelineId, name: v.name, notes: fileArg(v.notes), subjects: fileArg(v.subjects), bundle: fileArg(v.bundle), start: !v.queue }),
    })) as { batch: { id: string; name: string }; runs: unknown[]; errors: string[] };
    console.log(`batch ${res.batch.id} "${res.batch.name}": ${res.runs.length} article${res.runs.length === 1 ? "" : "s"}${v.queue ? " queued" : ", starting as slots free up"}`);
    for (const e of res.errors) console.error(`  skipped: ${e}`);
    console.log(`${v.server}/batches/${res.batch.id}`);
    return;
  }
  if (!pipelineId || !v.title) throw new Error("usage: decayharness run <pipeline> --title T [--brief TEXT|@file] [--seed @bundle.json]");
  const run = (await call("/api/runs", {
    method: "POST",
    body: JSON.stringify({ pipelineId, title: v.title, brief: fileArg(v.brief || v.issue) ?? "", seed: fileArg(v.seed) }),
  })) as { id: string; status: string; workspace: string };
  console.log(`${run.status === "queued" ? "queued" : "started"} ${run.id}${run.workspace ? ` in ${run.workspace}` : ""}\n${v.server}/runs/${run.id}`);
}

/** stdio ⇄ the running server's /mcp: one JSON-RPC message per line each way. */
async function mcpBridge(argv: string[]) {
  const { values: v } = parseArgs({
    args: argv,
    options: {
      server: { type: "string", default: process.env.DECAYHARNESS_SERVER ?? "http://127.0.0.1:7319" },
      token: { type: "string", default: process.env.DECAYHARNESS_TOKEN },
    },
  });
  const headers: Record<string, string> = { "content-type": "application/json", accept: "application/json" };
  if (v.token) headers.authorization = `Bearer ${v.token}`;
  let chain = Promise.resolve();
  const send = (line: string) => {
    let id: unknown = null;
    try {
      id = (JSON.parse(line) as { id?: unknown }).id ?? null;
    } catch {}
    chain = chain.then(async () => {
      try {
        const res = await fetch(`${v.server}/mcp`, { method: "POST", headers, body: line });
        if (res.status === 202) return;
        const text = await res.text();
        process.stdout.write(text.replace(/\n/g, " ") + "\n");
      } catch (err) {
        if (id !== null) process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, error: { code: -32000, message: `DecayHarness isn't reachable at ${v.server}: ${(err as Error).message}` } }) + "\n");
      }
    });
  };
  let buf = "";
  for await (const chunk of process.stdin) {
    buf += new TextDecoder().decode(chunk as Uint8Array);
    let nl: number;
    while ((nl = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (line) send(line);
    }
  }
  if (buf.trim()) send(buf.trim());
  await chain;
}

async function main() {
  const [cmd, ...rest] = process.argv.slice(2);
  switch (cmd) {
    case "serve":
      return serve(rest);
    case "validate":
      return validate(rest[0]);
    case "check":
      return check(rest);
    case "mcp":
      return mcpBridge(rest);
    case "run":
    case "runs":
    case "models":
    case "export":
    case "bundle":
    case "batch":
      return client(cmd, rest);
    case undefined:
    case "-h":
    case "--help":
    case "help":
      console.log(HELP);
      return;
    case "--version":
      console.log(VERSION);
      return;
    default:
      console.error(`unknown command ${cmd}\n\n${HELP}`);
      process.exit(2);
  }
}

main().catch((err) => {
  console.error(`decayharness: ${(err as Error).message}`);
  process.exit(1);
});


/** The built UI isn't in git: after pulling, it has to be rebuilt. Say so. */
function warnIfStaleUi(dist: string, web: string) {
  const { existsSync, readdirSync, statSync } = require("node:fs") as typeof import("node:fs");
  const index = join(dist, "index.html");
  if (!existsSync(index)) {
    console.warn("! The web UI isn't built. Run `bun run build`, then restart.");
    return;
  }
  const built = statSync(index).mtimeMs;
  const newest = (dir: string): number => {
    let m = 0;
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      const p = join(dir, e.name);
      m = Math.max(m, e.isDirectory() ? newest(p) : statSync(p).mtimeMs);
    }
    return m;
  };
  try {
    const src = Math.max(newest(join(web, "src")), statSync(join(web, "index.html")).mtimeMs, newest(join(ROOT, "src", "core")));
    if (src > built + 1000) console.warn("! The web UI is older than its source (pulled new code?). Run `bun run build` so the browser gets the current UI.");
  } catch {}
}
