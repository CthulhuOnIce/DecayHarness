/**
 * Regenerate docs/screenshots: a fake read-only Decaynet site, the server on
 * the mock backend, a few runs and batches, then Playwright at 2x.
 *   node scripts/screenshots.mjs        (needs Playwright + Chromium, and `bun run build` first)
 */
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const { chromium } = createRequire(import.meta.url)("playwright");
const out = join(root, "docs", "screenshots");
mkdirSync(out, { recursive: true });
const data = mkdtempSync(join(tmpdir(), "decayharness-shots-"));
const SITE = 7401;
const PORT = 7329;
const base = `http://127.0.0.1:${PORT}`;
const kids = [
  spawn("bun", [join(root, "scripts", "fake-decaynet.ts"), String(SITE)], { stdio: "ignore" }),
  spawn("bun", [join(root, "src", "cli.ts"), "serve", "--backend", "mock", "--mock-delay", "150", "--host", "localhost", "--port", String(PORT)], {
    stdio: "ignore",
    env: { ...process.env, DECAYHARNESS_HOME: data },
  }),
];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const api = async (path, method = "GET", body) => {
  const res = await fetch(base + "/api" + path, { method, headers: { "content-type": "application/json" }, body: body && JSON.stringify(body) });
  if (!res.ok) throw new Error(`${path}: ${await res.text()}`);
  return res.json();
};

try {
  for (let i = 0; i < 50; i++) {
    if (await fetch(base + "/api/info").then((r) => r.ok, () => false)) break;
    await sleep(200);
  }
  await api("/settings", "PUT", { decaynetUrl: `http://127.0.0.1:${SITE}`, siteName: "Decaynet NWI", maxConcurrent: 3, defaultModel: "mock/fast-1", region: "Gary, Indiana" });
  await api("/library", "POST", { sources: [{ title: "Polk's Gary City Directory, 1925, p. 214", kind: "directory", published: "1925", text: "Broadway 791: Palace Theatre (Gary Theatre Co.). Broadway 737: S. S. Kresge Co., 5-10-25c store. Broadway 504: Gary State Bank." }], tags: ["broadway"] });
  const ev = await api("/runs", "POST", { pipelineId: "article", title: "Hotel Gary fire", brief: "A fire at the hotel, sometime in the 1930s.", subject: { name: "Hotel Gary fire", kind: "event" }, seed: JSON.stringify({ pages: [{ name: "Hotel Gary fire", kind: "event", event_type: "fire", links: [{ predicate: "occurred_at", target: "Hotel Gary" }] }] }) });
  const run = await api("/runs", "POST", { pipelineId: "article", title: "Palace Theater", brief: "The movie palace on Broadway. The site has a stub with a footprint but no history.", slug: "palace-theater", subject: { name: "Palace Theater", kind: "building", address: "791 Broadway" } });
  const par = await api("/batches", "POST", { name: "Broadway, 700 block", pipelineId: "article", style: "parallel", start: true, subjects: "Kresge Building | building | 737 Broadway\nGary State Bank | building | 504 Broadway\nHotel Gary | building | 4 W 6th Ave\nGary Bus Station | building\nOrpheum Theater | building | 690 Broadway" });
  await api("/batches", "POST", { name: "Kresge and its store", pipelineId: "group", style: "together", start: true, subjects: "Kresge Building | building | 737 Broadway\nS. S. Kresge Company | organization" });
  const DOWNTOWN = "Palace Theater | building | 791 Broadway\nKresge Building | building | 737 Broadway\nGary State Bank | building | 504 Broadway\nOrpheum Theater | building | 690 Broadway\nHotel Gary | building | 4 W 6th Ave\nGary Hotel Company | organization\nGary Bethel AME Church | building | 2300 W 15th Ave\nGary Public Library | building | 220 W 5th Ave\nGary Land Company | organization";
  await api("/batches", "POST", { name: "Downtown Gary", pipelineId: "group", style: "grouped", groupSize: 4, start: true, subjects: DOWNTOWN });
  const q = await api("/runs", "POST", { pipelineId: "research", title: "When did the Palace Theater on Broadway close?", brief: "" });
  // Real lookups (aerial photos, the surveys, the parcel…) against the live services; a fake site has no aerials.
  const lk = await api("/runs", "POST", { pipelineId: "lookup-stub", title: "Palace Theater", brief: "", subject: { name: "Palace Theater", kind: "building", address: "791 Broadway" } });
  for (let i = 0; i < 400; i++) {
    const runs = await api("/runs");
    if (runs.every((r) => ["succeeded", "failed", "cancelled"].includes(r.status))) break;
    await sleep(300);
  }
  const b = await chromium.launch();
  const shot = async (page, path, name, opts = {}) => {
    await page.goto(base + path, { waitUntil: "networkidle" });
    if (opts.before) await opts.before(page);
    await page.waitForTimeout(opts.wait ?? 800);
    await page.screenshot({ path: join(out, `${name}.png`), fullPage: !!opts.full });
  };
  const desk = await b.newPage({ viewport: { width: 1280, height: 900 }, deviceScaleFactor: 2 });
  await shot(desk, `/runs/${run.id}?tab=article`, "article", { wait: 2500 });
  await shot(desk, `/runs/${run.id}?tab=bundle`, "bundle");
  await shot(desk, `/runs/${run.id}`, "conversation");
  await shot(desk, `/batches/${par.batch.id}`, "batch");
  await shot(desk, "/batches/new?style=grouped", "new-batch", {
    wait: 1500,
    before: async (p) => {
      await p.locator("textarea.code").first().fill(DOWNTOWN);
      await p.waitForTimeout(900);
    },
  });
  await shot(desk, `/runs/${q.id}`, "question", { wait: 1000 });
  await shot(desk, `/runs/${lk.id}?tab=conversation`, "lookups", { wait: 2500 });
  await shot(desk, "/settings", "sources", {
    wait: 1500,
    before: async (p) => {
      await p.getByRole("heading", { name: "Sources" }).scrollIntoViewIfNeeded();
      await p.locator(".sources li").first().getByRole("button", { name: "Test" }).click();
      await p.waitForSelector(".sources .result img", { timeout: 60000 }).catch(() => {});
      await p.getByRole("heading", { name: "Sources" }).evaluate((h) => window.scrollTo(0, h.getBoundingClientRect().top + window.scrollY - 70));
    },
  });
  const fx = readFileSync(join(root, "test", "fixtures", "christys-motel-court.json"), "utf8");
  await shot(desk, "/viewer", "viewer", { wait: 2500, before: async (p) => (await p.evaluate((t) => sessionStorage.setItem("decayharness.viewer", t), fx), await p.reload({ waitUntil: "networkidle" })) });
  await shot(desk, "/pipelines/group", "editor", { wait: 1500 });
  await shot(desk, "/library?q=broadway", "library", { wait: 1000 });
  await shot(desk, `/runs/${ev.id}?tab=article`, "event", { wait: 2500 });
  const phone = await b.newPage({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2 });
  await shot(phone, `/runs/${run.id}?tab=article`, "phone-article", { wait: 2500 });
  await shot(phone, `/batches/${par.batch.id}`, "phone-batch");
  await b.close();
  console.log(`wrote ${out}`);
} finally {
  for (const k of kids) k.kill();
  rmSync(data, { recursive: true, force: true });
}
