#!/usr/bin/env bun
/** gauntlet — adversarial multi-agent pipelines for OpenCode 2.x */
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { MockBackend } from "./backends/mock";
import { OpencodeBackend } from "./backends/opencode";
import type { AgentBackend } from "./backends/types";
import { loadPipeline } from "./core/yamlio";
import { Engine } from "./engine/engine";
import { PipelineRepo } from "./engine/pipelines";
import { SettingsStore } from "./engine/settings";
import { Store } from "./engine/store";
import { contextLabel, priceLabel, searchModels } from "./core/models";
import type { ModelCatalog } from "./core/types";
import { tailscaleAddress } from "./server/access";
import { createApp } from "./server/app";

const ROOT = resolve(import.meta.dir, "..");
const VERSION = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")).version as string;

const HELP = `gauntlet ${VERSION}

Usage:
  gauntlet serve [options]          Start the server and web UI
  gauntlet validate <file.yaml>     Check a pipeline file
  gauntlet run <pipeline> --title T [--issue TEXT|@file] [--repo DIR]
                                    Start a run on a running server
  gauntlet runs                     List runs on a running server
  gauntlet models [search words]    List OpenCode models with prices (e.g. gauntlet models flash 1017)
  gauntlet export <run> [--diff] [-o file.md]
                                    Write a run's PR conversation as markdown

Serve options:
  --port N                 Port (default 7317)
  --host H                 auto | localhost | tailscale | <ip>  (default auto:
                           localhost plus this machine's Tailscale address)
  --data DIR               Data directory (default ${defaultDataDir()})
  --pipelines DIR          Pipeline YAML directory (default <data>/pipelines)
  --repo DIR               Default repository for runs (default: current dir)
  --backend B              opencode | mock (default opencode)
  --opencode-url URL       OpenCode service URL (default: discover the local service)
  --opencode-password PW   OpenCode service password (or OPENCODE_SERVER_PASSWORD)
  --ensure-opencode        Start the OpenCode service if it is not running
  --token T                Also require this token (or GAUNTLET_TOKEN)
  --allow CIDR             Extra network allowed besides localhost/Tailscale (repeatable)
  --mock-delay MS          Pace of the mock backend (default 1500)

Client options:
  --server URL             Gauntlet server (default http://127.0.0.1:7317)
`;

function defaultDataDir(): string {
  if (process.env.GAUNTLET_HOME) return process.env.GAUNTLET_HOME;
  if (process.platform === "win32") return join(process.env.LOCALAPPDATA ?? join(homedir(), "AppData", "Local"), "gauntlet");
  return join(process.env.XDG_DATA_HOME ?? join(homedir(), ".local", "share"), "gauntlet");
}

async function serve(argv: string[]) {
  const { values: v } = parseArgs({
    args: argv,
    options: {
      port: { type: "string", default: process.env.GAUNTLET_PORT ?? "7317" },
      host: { type: "string", default: process.env.GAUNTLET_HOST ?? "auto" },
      data: { type: "string" },
      pipelines: { type: "string" },
      repo: { type: "string" },
      backend: { type: "string", default: process.env.GAUNTLET_BACKEND ?? "opencode" },
      "opencode-url": { type: "string", default: process.env.OPENCODE_URL },
      "opencode-password": { type: "string", default: process.env.OPENCODE_SERVER_PASSWORD },
      "ensure-opencode": { type: "boolean", default: false },
      token: { type: "string", default: process.env.GAUNTLET_TOKEN },
      allow: { type: "string", multiple: true, default: [] },
      "mock-delay": { type: "string", default: "1500" },
    },
  });
  const port = Number(v.port);
  const dataDir = resolve(v.data ?? defaultDataDir());
  mkdirSync(dataDir, { recursive: true });
  const pipelines = new PipelineRepo(resolve(v.pipelines ?? join(dataDir, "pipelines")));
  seedExamples(pipelines.dir);

  let backend: AgentBackend;
  if (v.backend === "mock") backend = new MockBackend({ delayMs: Number(v["mock-delay"]) });
  else if (v.backend === "opencode")
    backend = new OpencodeBackend({ url: v["opencode-url"], password: v["opencode-password"], ensure: v["ensure-opencode"] });
  else throw new Error(`unknown backend ${v.backend}`);

  const store = new Store(join(dataDir, "gauntlet.db"));
  const engine = new Engine({
    store,
    backend,
    pipelines,
    dataDir,
    defaultRepo: resolve(v.repo ?? process.cwd()),
    mcpBaseUrl: () => `http://127.0.0.1:${port}`,
    settings: new SettingsStore(join(dataDir, "settings.json")),
  });
  await engine.start();

  const webDir = join(ROOT, "web", "dist");
  warnIfStaleUi(webDir, join(ROOT, "web"));
  const app = createApp(engine, { version: VERSION, webDir, token: v.token, allow: v.allow });
  const hosts = resolveHosts(v.host!);
  const servers = hosts.map((hostname) =>
    Bun.serve({
      hostname,
      port,
      idleTimeout: 255, // SSE keepalives every 20s keep long streams open
      fetch: (req, server) => app.fetch(req, { server }),
    }),
  );

  console.log(`gauntlet ${VERSION} · bun ${Bun.version} · ${process.platform} · backend: ${backend.name}${backend instanceof OpencodeBackend ? ` (${backend.baseUrl})` : ""}`);
  for (const h of hosts) console.log(`  http://${h.includes(":") ? `[${h}]` : h}:${port}/`);
  if (!hosts.some((h) => h !== "127.0.0.1")) console.log("  (no Tailscale address found; reachable from this machine only)");
  console.log(`  data: ${dataDir}\n  pipelines: ${pipelines.dir}`);
  const st = engine.settings.get();
  console.log(`  default model: ${st.defaultModel ?? "none set (OpenCode's own default) — set one in Settings"}${st.maxCostUsd ? ` · cost cap $${st.maxCostUsd}/run` : ""}`);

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

/**
 * Copy bundled example pipelines that haven't been offered before. A small
 * ledger remembers what was copied, so deleting an example keeps it deleted
 * while new examples from an update still show up.
 */
function seedExamples(dir: string) {
  const src = join(ROOT, "pipelines");
  if (!existsSync(src)) return;
  const ledger = join(dir, ".examples.json");
  let offered: string[] = [];
  try {
    offered = JSON.parse(readFileSync(ledger, "utf8"));
  } catch {}
  const added: string[] = [];
  for (const f of readdirSync(src).filter((x) => /\.ya?ml$/.test(x))) {
    if (offered.includes(f)) continue;
    if (!existsSync(join(dir, f))) {
      copyFileSync(join(src, f), join(dir, f));
      added.push(f);
    }
    offered.push(f);
  }
  writeFileSync(ledger, JSON.stringify(offered, null, 2) + "\n");
  if (added.length) console.log(`  added example pipelines: ${added.join(", ")}`);
}

function validate(file: string | undefined) {
  if (!file) throw new Error("usage: gauntlet validate <file.yaml>");
  const { pipeline, diagnostics } = loadPipeline(readFileSync(file, "utf8"));
  for (const d of diagnostics) {
    const where = d.line ? `${file}:${d.line}:${d.col}` : file;
    console.log(`${where}: ${d.severity}: ${d.message}${d.stage ? ` [${d.stage}]` : ""}`);
  }
  const errors = diagnostics.filter((d) => d.severity === "error").length;
  if (pipeline && !errors) console.log(`${file}: ok — "${pipeline.name}", ${Object.keys(pipeline.stages).length} stages`);
  process.exit(errors ? 1 : 0);
}

async function client(cmd: "run" | "runs" | "models" | "export", argv: string[]) {
  const { values: v, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      server: { type: "string", default: process.env.GAUNTLET_SERVER ?? "http://127.0.0.1:7317" },
      title: { type: "string" },
      issue: { type: "string", default: "" },
      repo: { type: "string" },
      token: { type: "string", default: process.env.GAUNTLET_TOKEN },
      diff: { type: "boolean", default: false },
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
  if (cmd === "export") {
    const id = positionals[0];
    if (!id) throw new Error("usage: gauntlet export <run id> [--diff] [-o file.md]");
    const res = await fetch(`${v.server}/api/runs/${encodeURIComponent(id)}/export.md${v.diff ? "?diff=1" : ""}`, { headers });
    if (!res.ok) throw new Error(((await res.json().catch(() => ({}))) as { error?: string }).error ?? res.statusText);
    const text = await res.text();
    if (v.out) {
      await Bun.write(v.out, text);
      console.log(`wrote ${v.out}`);
    } else process.stdout.write(text);
    return;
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
  if (!pipelineId || !v.title) throw new Error("usage: gauntlet run <pipeline> --title T [--issue TEXT|@file]");
  const issue = v.issue!.startsWith("@") ? readFileSync(v.issue!.slice(1), "utf8") : v.issue!;
  const run = (await call("/api/runs", {
    method: "POST",
    body: JSON.stringify({ pipelineId, title: v.title, issue, repo: v.repo ? resolve(v.repo) : undefined }),
  })) as { id: string; branch: string | null };
  console.log(`started ${run.id}${run.branch ? ` on ${run.branch}` : ""}\n${v.server}/runs/${run.id}`);
}

async function main() {
  const [cmd, ...rest] = process.argv.slice(2);
  switch (cmd) {
    case "serve":
      return serve(rest);
    case "validate":
      return validate(rest[0]);
    case "run":
    case "runs":
    case "models":
    case "export":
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
  console.error(`gauntlet: ${(err as Error).message}`);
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
