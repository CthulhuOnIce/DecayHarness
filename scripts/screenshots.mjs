#!/usr/bin/env node
/**
 * Regenerates the README screenshots in docs/screenshots.
 *
 * It builds a throwaway demo repository, starts Gauntlet with the scripted
 * mock backend (no tokens spent), seeds runs, merges and a sequence through
 * the API, then captures desktop and phone views with Playwright.
 *
 *   bun run build && node scripts/screenshots.mjs
 *   node scripts/screenshots.mjs --serve      # seed, then keep serving (for poking around)
 *
 * Needs Node, Bun, git and Playwright with Chromium
 * (npm i -g playwright && npx playwright install chromium).
 */
import { execFileSync, spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const OUT = join(ROOT, "docs", "screenshots");
const PORT = Number(process.env.SHOTS_PORT ?? 7420);
const BASE = `http://127.0.0.1:${PORT}`;
const SERVE = process.argv.includes("--serve");

function loadPlaywright() {
  const req = createRequire(import.meta.url);
  for (const from of [ROOT, execFileSync("npm", ["root", "-g"]).toString().trim()]) {
    try {
      return req(req.resolve("playwright", { paths: [from] }));
    } catch {}
  }
  throw new Error("Playwright not found: npm i -g playwright && npx playwright install chromium");
}

const SHRINK = `
import glob, os, sys
from PIL import Image
for f in glob.glob(os.path.join(sys.argv[1], "*.png")):
    Image.open(f).convert("RGB").quantize(colors=256, method=Image.Quantize.FASTOCTREE, dither=Image.Dither.NONE).save(f, optimize=True)
`;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const git = (cwd, ...args) => execFileSync("git", args, { cwd, stdio: ["ignore", "pipe", "pipe"] }).toString().trim();

async function api(path, body, method) {
  const init = body !== undefined || method ? { method: method ?? "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body ?? {}) } : undefined;
  const r = await fetch(BASE + "/api" + path, init);
  const t = await r.text();
  if (!r.ok) throw new Error(`${method ?? (body !== undefined ? "POST" : "GET")} ${path}: ${r.status} ${t}`);
  return t ? JSON.parse(t) : null;
}

async function until(what, fn, timeoutMs = 90_000) {
  const end = Date.now() + timeoutMs;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await sleep(300);
  }
}
const runDone = (id) => until(`run ${id}`, async () => {
  const d = await api(`/runs/${id}`);
  return ["succeeded", "failed", "cancelled"].includes(d.run.status) && d;
});
const openAsk = (id, kind) => until(`${kind} on ${id}`, async () => {
  const d = await api(`/runs/${id}`);
  return d.asks.find((a) => !a.resolved && a.kind === kind);
});

// ------------------------------------------------------------------ demo repository

function makeRepo(dir) {
  mkdirSync(join(dir, "src"), { recursive: true });
  mkdirSync(join(dir, "test"), { recursive: true });
  writeFileSync(join(dir, "README.md"), "# shop-api\n\nThe public API for the shop.\n");
  writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "shop-api", private: true, type: "module" }, null, 2) + "\n");
  writeFileSync(join(dir, "src", "server.ts"), `export function handle(path: string): { status: number; body: string } {\n  if (path === "/health") return { status: 200, body: "ok" };\n  return { status: 404, body: "not found" };\n}\n`);
  writeFileSync(join(dir, "test", "server.test.ts"), `import { expect, test } from "bun:test";\nimport { handle } from "../src/server";\n\ntest("health", () => expect(handle("/health").status).toBe(200));\n`);
  git(dir, "init", "-q", "-b", "main");
  git(dir, "config", "user.email", "demo@example.com");
  git(dir, "config", "user.name", "Demo");
  git(dir, "add", "-A");
  git(dir, "commit", "-qm", "Initial commit");
}

// ------------------------------------------------------------------ seeding

async function seed(repo) {
  const ids = {};
  const run = (pipelineId, title, issue, extra = {}) => api("/runs", { pipelineId, title, issue, ...extra });

  await api("/settings", { defaultModel: "mock/fast-1", maxCostUsd: 2 }, "PUT").catch(() => {});

  // Two runs that finish, to merge later.
  const a = await run("quick-review", "Paginate the /orders endpoint", "Add cursor pagination to `GET /orders`.\n\n- `limit` defaults to 50, max 200\n- return `next_cursor`");
  const b = await run("quick-review", "Request IDs in logs", "Every request gets an `X-Request-Id` (generated if missing) that shows up in every log line.");
  const r = await run("research", "How do public APIs version their endpoints?", "Compare URL, header and date-based API versioning. Which fits a small public API?");
  await Promise.all([runDone(a.id), runDone(b.id), runDone(r.id)]);
  ids.research = r.id;

  // A full adversarial run that ends at the human approval gate.
  const g = await run("adversarial-feature", "Retry failed webhook deliveries", "Webhook deliveries that fail (5xx or timeout) should be retried with exponential backoff, up to 6 attempts over ~1 hour.\n\nAcceptance:\n- attempts and their outcome are visible in the admin API\n- a delivery is never sent twice concurrently");
  await openAsk(g.id, "gate");
  ids.gate = g.id;

  // A phased run: the plan's steps go through dev + review one at a time, then
  // the final reviewer sends fix steps back into the loop.
  const ph = await run("phased-feature", "User accounts, step by step", "Add user accounts: sign-up, login with sessions, password reset and an account settings page.");
  await openAsk(ph.id, "gate");
  ids.phased = ph.id;

  // One that stops to ask the human a question (issue ends with "?").
  const q = await run("adversarial-feature", "Add rate limiting to the public API", "Limit each API key to a fixed number of requests per minute and return 429 with `Retry-After` when exceeded.\n\nShould the limit be per key, or per key and endpoint?");
  await openAsk(q.id, "question");
  ids.question = q.id;

  // Queued, not started.
  const d = await run("quick-review", "Audit log for admin actions", "Record who changed what in the admin API.", { deferred: true });
  ids.queued = d.id;

  // A merge run of the two finished runs.
  const m = await api("/merge-runs", { repo, target: "main", branches: [a, b].map((x) => ({ branch: null, runId: x.id })).map((x, i) => ({ ...x, branch: [a, b][i].branch })), pipelineId: "merge", push: "off" });
  await runDone(m.id);
  ids.merge = m.id;
  ids.mergedRun = a.id;

  // A sequence: Foundation merged, Features in progress (one run waits on a question), Polish queued.
  const s = await api("/sequences", { name: "Accounts", repo, target: "main", mergePipelineId: "merge", phases: ["Foundation", "Features", "Polish"] });
  const add = (phase, pipelineId, title, issue) => api(`/sequences/${s.id}/runs`, { phase, pipelineId, title, issue });
  await add(0, "quick-review", "User table and migrations", "Create the users table.");
  await add(0, "quick-review", "Password hashing", "Hash passwords with argon2id.");
  await add(1, "quick-review", "Sign-up endpoint", "POST /signup.");
  await add(1, "adversarial-feature", "Login with sessions", "Session cookies for logged-in users.\n\nShould sessions expire after a fixed time or after inactivity?");
  await add(2, "quick-review", "Account settings page", "Let users change their email and password.");
  ids.sequence = s.id;
  await api(`/sequences/${s.id}/start`, {});
  await until("phase 2 of the sequence", async () => {
    const x = await api(`/sequences/${s.id}`);
    return x.sequence.current === 1 && x.runs.some((r) => r.phase === 1 && r.status === "waiting") && x.runs.some((r) => r.phase === 1 && r.status === "succeeded");
  });
  await api("/sequences", { name: "Billing v2", repo, target: "main", mergePipelineId: "merge", phases: ["Schema", "Invoices"] });

  // A merge that has to ask first: the repository is on another branch with changes.
  const c = await run("quick-review", "Dark mode for the dashboard", "Respect prefers-color-scheme.");
  await runDone(c.id);
  git(repo, "checkout", "-q", "-b", "experiment");
  writeFileSync(join(repo, "README.md"), "# shop-api\n\nThe public API for the shop. (local notes)\n");
  const w = await api("/merge-runs", { repo, target: "main", branches: [{ branch: c.branch, runId: c.id }], pipelineId: "merge", push: "upstream" });
  await openAsk(w.id, "workspace");
  ids.workspace = w.id;
  return ids;
}

// ------------------------------------------------------------------ capture

async function capture(ids) {
  const { chromium } = loadPlaywright();
  mkdirSync(OUT, { recursive: true });
  const browser = await chromium.launch();
  const errors = [];
  const desktop = await browser.newContext({ viewport: { width: 1280, height: 820 }, deviceScaleFactor: 1, colorScheme: "light" });
  const phone = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true, colorScheme: "light" });
  const pages = { desktop: await desktop.newPage(), phone: await phone.newPage() };
  for (const [k, p] of Object.entries(pages)) p.on("pageerror", (e) => errors.push(`${k}: ${e.message}`));

  async function shot(kind, name, path, { wait, before, full = false, clip } = {}) {
    const p = pages[kind];
    await p.goto(BASE + path);
    if (wait) await p.waitForSelector(wait, { timeout: 15_000 });
    await p.waitForLoadState("networkidle").catch(() => {});
    if (before) await before(p);
    await sleep(350);
    await p.screenshot({ path: join(OUT, `${name}.png`), fullPage: full, clip });
    console.log("  ", name);
  }

  // Desktop
  await shot("desktop", "runs", "/", { wait: ".list" });
  await shot("desktop", "run-overview", `/runs/${ids.gate}`, { wait: ".convo" });
  await shot("desktop", "run-question", `/runs/${ids.question}`, { wait: ".ask", before: (p) => p.locator(".ask").scrollIntoViewIfNeeded() });
  await shot("desktop", "run-gate", `/runs/${ids.gate}`, { wait: ".ask", before: (p) => p.locator(".ask").scrollIntoViewIfNeeded() });
  await shot("desktop", "run-agents", `/runs/${ids.gate}?tab=agents`, { wait: ".tab-body" });
  await shot("desktop", "run-graph", `/runs/${ids.gate}?tab=graph`, { wait: ".svelte-flow" });
  await shot("desktop", "run-files", `/runs/${ids.gate}?tab=files`, { wait: ".tab-body" , before: () => sleep(600) });
  await shot("desktop", "run-research", `/runs/${ids.research}`, { wait: ".convo" });
  await shot("desktop", "new-run", "/new?pipeline=adversarial-feature", { wait: "form", full: true });
  await shot("desktop", "pipelines", "/pipelines", { wait: "main, .page" });
  await shot("desktop", "editor-graph", "/pipelines/adversarial-feature", {
    wait: ".svelte-flow",
    before: async (p) => {
      await p.locator('.svelte-flow__node[data-id="dev"]').click();
      await sleep(300);
    },
  });
  await shot("desktop", "editor-yaml", "/pipelines/adversarial-feature", {
    wait: ".svelte-flow",
    before: async (p) => {
      await p.getByRole("tab", { name: /YAML/i }).first().click().catch(() => p.getByRole("button", { name: /YAML/i }).first().click());
      await p.waitForSelector(".cm-editor");
    },
  });
  await shot("desktop", "run-loop", `/runs/${ids.phased}`, { wait: ".items-card" });
  await shot("desktop", "run-loop-graph", `/runs/${ids.phased}?tab=graph`, { wait: ".svelte-flow", before: () => sleep(600) });
  await shot("desktop", "editor-loop", "/pipelines/phased-feature", {
    wait: ".svelte-flow",
    before: async (p) => {
      await p.locator('.svelte-flow__node[data-id="steps"]').click();
      await sleep(300);
    },
  });
  await shot("desktop", "sequence", `/sequences/${ids.sequence}`, { wait: ".phase" });
  await shot("desktop", "sequences", "/sequences", { wait: ".page" });
  await shot("desktop", "merges", "/merges", { wait: ".list" });
  await shot("desktop", "new-merge", `/merges/new?run=${ids.research}`, {
    wait: "form",
    full: true,
    before: (p) => p.locator("label.field", { hasText: "Merge into" }).locator("select").selectOption("main"),
  });
  await shot("desktop", "model-picker", "/new?pipeline=adversarial-feature", {
    wait: ".models",
    before: async (p) => {
      await p.locator(".models").evaluate((el) => el.scrollIntoView({ block: "start" }));
      await p.evaluate(() => scrollBy(0, -70));
      await p.locator(".models button").first().click();
      await sleep(300);
    },
  });
  await shot("desktop", "merge-run", `/runs/${ids.merge}`, { wait: ".merge-info" });
  await shot("desktop", "merge-ask", `/runs/${ids.workspace}`, { wait: ".ask", full: true });
  await shot("desktop", "settings", "/settings", { wait: "form, .page", full: true });

  // Phone
  await shot("phone", "phone-runs", "/", { wait: ".list" });
  await shot("phone", "phone-question", `/runs/${ids.question}`, { wait: ".ask", before: (p) => p.locator(".ask").scrollIntoViewIfNeeded() });
  await shot("phone", "phone-gate", `/runs/${ids.gate}`, { wait: ".ask", before: (p) => p.locator(".ask").scrollIntoViewIfNeeded() });
  await shot("phone", "phone-agents", `/runs/${ids.gate}?tab=agents`, { wait: ".tab-body" });
  await shot("phone", "phone-new-run", "/new", { wait: "form" });
  await shot("phone", "phone-editor", "/pipelines/adversarial-feature", { wait: ".editor" });
  await shot("phone", "phone-editor-stage", "/pipelines/adversarial-feature", {
    wait: ".editor",
    before: async (p) => {
      await p.getByText("Developer", { exact: false }).first().tap();
      await sleep(300);
      await p.evaluate(() => scrollTo(0, 120));
    },
  });
  await shot("phone", "phone-graph", `/runs/${ids.gate}?tab=graph`, { wait: ".svelte-flow", before: () => sleep(600) });
  await shot("phone", "phone-sequence", `/sequences/${ids.sequence}`, { wait: ".phase" });
  await shot("phone", "phone-merge-ask", `/runs/${ids.workspace}`, { wait: ".ask", before: (p) => p.locator(".ask").scrollIntoViewIfNeeded() });
  await shot("phone", "phone-loop", `/runs/${ids.phased}`, { wait: ".items-card", before: (p) => p.locator(".items-card").scrollIntoViewIfNeeded() });

  // Dark mode follows the phone's setting.
  const dark = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true, colorScheme: "dark" });
  pages.phone = await dark.newPage();
  pages.phone.on("pageerror", (e) => errors.push(`dark: ${e.message}`));
  await shot("phone", "phone-dark-run", `/runs/${ids.question}`, { wait: ".ask" });

  await browser.close();
  if (errors.length) throw new Error("page errors:\n" + errors.join("\n"));
}

// ------------------------------------------------------------------ main

const work = mkdtempSync(join(tmpdir(), "gauntlet-shots-"));
const repo = join(work, "shop-api");
mkdirSync(repo);
makeRepo(repo);
const server = spawn("bun", ["src/cli.ts", "serve", "--port", String(PORT), "--host", "127.0.0.1", "--backend", "mock", "--mock-delay", "120", "--data", join(work, "data"), "--repo", repo], {
  cwd: ROOT,
  stdio: ["ignore", "ignore", "inherit"],
});
const stop = () => {
  server.kill();
  if (!SERVE) rmSync(work, { recursive: true, force: true });
};
process.on("SIGINT", () => (stop(), process.exit(130)));

try {
  await until("the server", () => fetch(BASE + "/api/info").then((r) => r.ok, () => false), 20_000);
  console.log("seeding…");
  const ids = await seed(repo);
  if (SERVE) {
    writeFileSync(join(work, "ids.json"), JSON.stringify(ids, null, 2));
    console.log(`serving ${BASE} (demo in ${work})`, JSON.stringify(ids));
    await new Promise(() => {});
  }
  console.log("capturing…");
  await capture(ids);
  stop();
  // Optional: 256-colour PNGs are ~4x smaller and look the same for UI shots.
  try {
    execFileSync("python3", ["-c", SHRINK, OUT], { stdio: "inherit" });
  } catch {
    console.log("(python3 with Pillow not found; screenshots left uncompressed)");
  }
} catch (err) {
  console.error(err);
  stop();
  process.exit(1);
}
