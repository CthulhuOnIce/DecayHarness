/** HTTP API, live event stream, MCP endpoint and the web UI. */
import { runDigestMarkdown, summaryLine } from "../engine/digest";
import { existsSync } from "node:fs";
import { join, resolve, sep } from "node:path";
import { Hono } from "hono";
import { getCookie, setCookie } from "hono/cookie";
import { streamSSE } from "hono/streaming";
import { serveStatic } from "hono/bun";
import { itemsFromBundle, subjectsFromText } from "../core/batchitems";
import { groupItems } from "../core/grouping";
import { parseBundleText } from "../core/bundle";
import { SEVERITIES, type Severity, checkBundle } from "../core/checks";
import { CheckRulesSchema } from "../core/schema";
import { type AskResponse, type RunListItem, STOPPED, TERMINAL, type SubjectMark } from "../core/types";
import { loadPipeline } from "../core/yamlio";
import { BULK_ACTIONS, type BatchItem, type BulkAction, type Engine } from "../engine/engine";
import { slugify } from "../engine/article";
import { exportFilename, exportMarkdown } from "../engine/export";
import { buildPlace } from "../core/place";
import { isAllowedAddress } from "./access";
import { handleMcp } from "./mcp";
import { CONTROL_SERVER, controlCall } from "./control";
import { CACHE_KINDS, type CacheKind } from "../engine/cache";
import type { SourceOrigin } from "../engine/library";

export interface AppOptions {
  version: string;
  /** Built web UI (web/dist). */
  webDir?: string;
  /** Optional shared secret on top of the network policy. */
  token?: string;
  /** Extra CIDRs allowed besides loopback and Tailscale. */
  allow?: string[];
  /** Disable the address check (tests). */
  trustAll?: boolean;
}

type Env = { Bindings: { server?: { requestIP(req: Request): { address: string } | null } } };

export function createApp(engine: Engine, opts: AppOptions) {
  const app = new Hono<Env>();

  const remote = (c: { env: Env["Bindings"] | undefined; req: { raw: Request } }) => c.env?.server?.requestIP(c.req.raw)?.address ?? "";

  // Network policy: loopback + Tailscale (+ configured CIDRs).
  app.use("*", async (c, next) => {
    if (!opts.trustAll) {
      const ip = remote(c);
      if (!ip || !isAllowedAddress(ip, opts.allow)) return c.text("DecayHarness only answers on localhost and Tailscale.", 403);
    }
    await next();
  });

  // Agent tools. OpenCode runs on this machine, so only loopback may call them.
  app.post("/mcp/:runId", async (c) => {
    const ip = remote(c).replace(/^::ffff:/, "");
    if (!opts.trustAll && !(ip === "::1" || ip.startsWith("127."))) return c.text("forbidden", 403);
    const runId = c.req.param("runId");
    if (!engine.store.getRun(runId)) return c.json({ jsonrpc: "2.0", id: null, error: { code: -32001, message: "unknown run" } }, 404);
    let body: unknown;
    try {
      body = await c.req.json();
    } catch {
      return c.json({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "parse error" } }, 400);
    }
    const res = await handleMcp(body, (name, args) => engine.handleTool(runId, name, args), opts.version);
    if (res.status === 202) return c.body(null, 202);
    return c.json(res.body as object, 200);
  });
  app.get("/mcp/:runId", (c) => c.body(null, 405));
  app.delete("/mcp/:runId", (c) => c.body(null, 204));

  // Optional token: header, cookie, or ?token= once (sets the cookie).
  app.use("*", async (c, next) => {
    if (!opts.token) return next();
    const q = c.req.query("token");
    if (q && timingSafe(q, opts.token)) {
      setCookie(c, "decayharness_token", q, { httpOnly: true, sameSite: "Strict", path: "/", maxAge: 60 * 60 * 24 * 365 });
      const url = new URL(c.req.url);
      url.searchParams.delete("token");
      return c.redirect(url.pathname + url.search);
    }
    const bearer = c.req.header("authorization")?.replace(/^Bearer /i, "");
    const cookie = getCookie(c, "decayharness_token");
    if ((bearer && timingSafe(bearer, opts.token)) || (cookie && timingSafe(cookie, opts.token))) return next();
    // The app shell, its assets and icons hold no data, so they load without the
    // token; the UI then asks for it. This also lets a home-screen web app (which
    // has its own cookie jar on iOS) and links from other sites open normally.
    if ((c.req.method === "GET" || c.req.method === "HEAD") && !c.req.path.startsWith("/api/")) return next();
    return c.json({ error: "unauthorized", auth: true }, 401);
  });

  // Mutations must be JSON, which a cross-site form cannot send.
  app.use("/api/*", async (c, next) => {
    // DELETE has no body, and cross-site pages can't send it without a CORS preflight.
    // A map upload is the zip itself: application/zip isn't a type a cross-site form can send either.
    const type = c.req.header("content-type") ?? "";
    const upload = c.req.method === "POST" && c.req.path === "/api/maps" && type.startsWith("application/zip");
    if (["POST", "PUT", "PATCH"].includes(c.req.method) && !type.includes("application/json") && !upload) {
      return c.json({ error: "expected application/json" }, 415);
    }
    await next();
  });

  app.onError((err, c) => {
    const msg = err instanceof Error ? err.message : String(err);
    // Outside the API an error is a bug, not a bad request: make it visible.
    if (!c.req.path.startsWith("/api/")) {
      console.error(`${c.req.method} ${c.req.path} failed:`, err);
      return c.text(`DecayHarness: ${msg}`, 500);
    }
    const status = /not found/i.test(msg) ? 404 : 400;
    if (status === 400 && !(err instanceof Error && err.message)) console.error(err);
    return c.json({ error: msg }, status);
  });

  const api = new Hono<Env>();

  api.get("/info", (c) =>
    c.json({
      version: opts.version,
      backend: engine.backend.name,
      pipelinesDir: engine.pipelines.dir,
      maxConcurrent: engine.maxConcurrent(),
      running: engine.store.runsWithStatus("running").length,
    }),
  );

  // models, settings, vocabulary ------------------------------------------
  api.get("/models", async (c) => c.json(await engine.models(c.req.query("refresh") === "1")));
  api.get("/settings", (c) => c.json(engine.settings.public()));
  api.put("/settings", async (c) => c.json(engine.updateSettings(await c.req.json())));
  api.get("/vocabulary", async (c) => c.json(await engine.vocabulary(c.req.query("refresh") === "1")));

  // Check any bundle (the viewer uses this for files that aren't runs).
  api.post("/check", async (c) => {
    const b = await c.req.json<{ bundle: unknown; images?: string; seed?: unknown; rules?: unknown }>();
    const { fail_on, ...rest } = (b.rules ?? {}) as Record<string, unknown>;
    if (fail_on !== undefined && !(SEVERITIES as readonly string[]).includes(String(fail_on))) throw new Error(`fail_on must be one of ${SEVERITIES.join(", ")}`);
    const rules = { ...CheckRulesSchema.parse(rest), ...(fail_on ? { fail_on: fail_on as Severity } : {}) };
    const report = checkBundle({ bundle: b.bundle, images: b.images ?? "", seed: b.seed, vocabulary: await engine.vocabulary(), rules });
    return c.json({ ...report, bundle: undefined });
  });

  // sources (lookups) ---------------------------------------------------
  api.get("/sources", (c) => c.json(engine.lookups.catalog()));
  /** Run a lookup: for a run (its subject and place), or on its own (q, lat/lon or address). `save` adds it to the run's dossier. */
  api.post("/lookup", async (c) => {
    const { source, runId, save, ...args } = await c.req.json<Record<string, unknown>>();
    const run = runId ? engine.store.getRun(String(runId)) : null;
    if (runId && !run) return c.json({ error: "run not found" }, 404);
    const res = await engine.lookups.run(String(source ?? ""), args, run ?? null);
    if (run && save && res.items.length) engine.lookups.dossier(run, `${res.title}: ${res.query}`, res.markdown);
    return c.json(res);
  });

  // pipelines -----------------------------------------------------------
  api.get("/pipelines", (c) => c.json(engine.pipelines.list()));

  api.get("/pipelines/:id", (c) => {
    const id = c.req.param("id");
    const yaml = engine.pipelines.read(id);
    const { diagnostics } = loadPipeline(yaml);
    return c.json({ id, yaml, diagnostics, bundled: engine.pipelines.list().find((p) => p.id === id)?.bundled });
  });

  api.put("/pipelines/:id", async (c) => {
    const id = c.req.param("id");
    const { yaml, create } = await c.req.json<{ yaml: string; create?: boolean }>();
    if (typeof yaml !== "string") throw new Error("yaml is required");
    if (create && engine.pipelines.exists(id)) throw new Error(`a pipeline called "${id}" already exists`);
    const { diagnostics } = loadPipeline(yaml);
    // Drafts with errors are saved too; they just can't start runs.
    engine.pipelines.write(id, yaml);
    engine.bus.emit({ type: "pipelines" });
    return c.json({ id, diagnostics });
  });

  api.post("/pipelines/validate", async (c) => {
    const { yaml } = await c.req.json<{ yaml: string }>();
    return c.json({ diagnostics: loadPipeline(yaml ?? "").diagnostics });
  });

  api.post("/pipelines/:id/reset", (c) => {
    const id = c.req.param("id");
    const yaml = engine.pipelines.reset(id);
    engine.bus.emit({ type: "pipelines" });
    return c.json({ id, yaml, diagnostics: loadPipeline(yaml).diagnostics });
  });

  api.delete("/pipelines/:id", (c) => {
    engine.pipelines.remove(c.req.param("id"));
    engine.bus.emit({ type: "pipelines" });
    return c.json({ ok: true });
  });

  // runs (one article each) -----------------------------------------------
  const listItem = (r: ReturnType<typeof engine.store.listRuns>[number]): RunListItem => ({ ...r, ...(r.status === "queued" ? { pipelineStatus: engine.pipelineStatus(r) } : {}) });
  // Lists leave out the seed bundle (it can be big): the run page has it.
  const light = (r: RunListItem): RunListItem => (r.meta?.seed ? { ...r, meta: { ...r.meta, seed: undefined, seedImages: undefined } } : r);

  api.get("/runs", (c) => c.json(engine.store.listRuns(Number(c.req.query("limit") ?? 200)).map(listItem).map(light)));

  // Change a queued run before it starts: refresh or switch its pipeline, edit title, brief, model.
  api.patch("/runs/:id", async (c) => {
    const b = await c.req.json<{ pipelineId?: string; title?: string; brief?: string; issue?: string; model?: string | null; variant?: string | null }>();
    const { brief, ...rest } = b;
    return c.json(await engine.updateQueuedRun(c.req.param("id"), { ...rest, issue: brief ?? b.issue }));
  });

  api.post("/runs", async (c) => {
    const b = await c.req.json<{
      pipelineId: string;
      title: string;
      /** What the article should cover (the old name, issue, still works). */
      brief?: string;
      issue?: string;
      model?: string;
      variant?: string;
      deferred?: boolean;
      batchId?: string;
      seed?: unknown;
      seedImages?: string;
      subject?: { name: string; kind?: string; address?: string; notes?: string };
      /** Start from this existing page on the Decaynet site. */
      slug?: string;
      /** Library source ids or URLs to hand the agents. */
      sources?: string[];
    }>();
    if (!b.pipelineId || !b.title?.trim()) throw new Error("pipelineId and title are required");
    if (b.slug?.trim() && !b.seed) b.seed = await engine.siteBundle(b.slug.trim());
    if (typeof b.seed === "string") {
      const parsed = parseBundleText(b.seed);
      if (!parsed.bundle) throw new Error(`the starting bundle is ${parsed.error}`);
      b.seed = parsed.bundle;
    }
    const run = await engine.createRun({
      pipelineId: b.pipelineId,
      title: b.title,
      issue: b.brief ?? b.issue ?? "",
      model: b.model || undefined,
      variant: b.variant || undefined,
      deferred: !!b.deferred,
      batchId: b.batchId || null,
      seed: b.seed ?? undefined,
      seedImages: b.seedImages || undefined,
      subjects: b.subject?.name ? [b.subject] : undefined,
      sources: Array.isArray(b.sources) ? b.sources.map(String) : undefined,
    });
    return c.json(run, 201);
  });

  api.get("/runs/:id", (c) => {
    const d = engine.detail(c.req.param("id"));
    if (!d) return c.json({ error: "run not found" }, 404);
    const subjects = engine.store.runSubjects(d.run.id).map((s) => ({ id: s.subjectId, label: s.label }));
    return c.json({ ...d, subjects, ...(d.run.status === "queued" ? { pipelineStatus: engine.pipelineStatus(d.run) } : {}) });
  });

  // ?files=1 also deletes the article folder.
  api.delete("/runs/:id", async (c) => {
    const id = c.req.param("id");
    if (!engine.store.getRun(id)) return c.json({ error: "run not found" }, 404);
    const res = await engine.deleteRuns([id], { files: c.req.query("files") === "1", stop: c.req.query("stop") === "1" });
    if (res.skipped.length) throw new Error(res.skipped[0]!.why);
    return c.json({ ok: true, folderKept: res.foldersKept[0] ?? null });
  });

  // Many runs at once: retry, rerun, model, cancel, delete (files: also their folders) or collect (into a new batch).
  api.post("/runs/bulk", async (c) => {
    const b = await c.req.json<{ ids?: string[]; action?: string; model?: string | null; variant?: string | null; allStages?: boolean; fromStart?: boolean; files?: boolean; stop?: boolean; name?: string }>();
    if (!Array.isArray(b.ids) || !b.ids.length) throw new Error("ids is required");
    if (!BULK_ACTIONS.includes(b.action as BulkAction)) throw new Error(`action is one of ${BULK_ACTIONS.join(", ")}`);
    const res = await engine.bulk(b.ids.map(String), b.action as BulkAction, { model: b.model, variant: b.variant, allStages: !!b.allStages, fromStart: !!b.fromStart, files: !!b.files, stop: !!b.stop, name: b.name });
    return c.json({ ...res, done: res.done.map(listItem).map(light) });
  });

  // The article: as it is in its folder now, or revision ?rev=N; with its check.
  api.get("/runs/:id/article", async (c) => {
    const run = engine.store.getRun(c.req.param("id"));
    if (!run) return c.json({ error: "run not found" }, 404);
    const rev = c.req.query("rev");
    const files = engine.articleFiles(run, rev ? Number(rev) : undefined);
    const seedOnly = files.source === "none" && run.meta?.seed !== undefined;
    const bundle = seedOnly ? JSON.stringify(run.meta!.seed, null, 2) : files.bundle;
    const images = seedOnly ? (run.meta?.seedImages ?? "") : files.images;
    // Showing an article never waits on the site: link lookups come from the cache (the rest are fetched in the background).
    const report = bundle ? await engine.checkRun(run, engine.rulesFor(engineRunPipeline(run)), { bundle, images }, "cached") : null;
    return c.json({ ...files, bundle, images, source: seedOnly ? "seed" : files.source, report: report && { ...report, bundle: undefined } });
  });

  // Where the subject is and what the site's map shows around it. ?refresh=1 rebuilds it from the bundle as it is now.
  api.get("/runs/:id/place", async (c) => {
    const run = engine.store.getRun(c.req.param("id"));
    if (!run) return c.json({ error: "run not found" }, 404);
    if (!run.workspace) return c.json(await buildPlace({ site: engine.settings.get().decaynetUrl ?? null, bundle: run.meta?.seed ?? { pages: [] }, subject: run.meta?.subjects?.[0] }));
    return c.json(await engine.placeFor(run, c.req.query("refresh") === "1"));
  });
  // A page of the Decaynet site, as a bundle (read-only, for the viewer).
  api.get("/site/bundle", async (c) => c.json(await engine.siteBundle(String(c.req.query("slug") ?? "").trim())));
  // The same for any bundle (the viewer).
  api.post("/place", async (c) => {
    const b = await c.req.json<{ bundle: unknown; at?: string[] }>();
    const bundle = typeof b.bundle === "string" ? parseBundleText(b.bundle).bundle : b.bundle;
    if (!bundle) throw new Error("the bundle can't be read");
    return c.json(await buildPlace({ site: engine.settings.get().decaynetUrl ?? null, bundle, at: b.at }));
  });

  // Edit a page's details: { page?: index | name, name?, summary?, from?, until?, kind?, status?,
  // names?: [...], conditions?: [...], addresses?, facts?, links?, tags?, keepOldName?, replaceEdited?, note? }
  api.patch("/runs/:id/page", async (c) => {
    const b = await c.req.json<Record<string, unknown>>();
    const { keepOldName, replaceEdited, note, ...patch } = b;
    const res = engine.editPage(c.req.param("id"), patch, { keepOldName: keepOldName !== false, replaceEdited: replaceEdited !== false, note: typeof note === "string" ? note : undefined });
    return c.json({ changed: res.changed, notes: res.notes, run: res.run });
  });

  // Run variables (vars stages, a stage's `vars`), and setting them by hand.
  api.get("/runs/:id/vars", (c) => c.json({ vars: engine.runVariables(c.req.param("id")) }));
  api.put("/runs/:id/vars", async (c) => {
    const b = await c.req.json<{ scope?: string; vars?: Record<string, string[] | string | null> }>();
    const vals: Record<string, string[] | null> = {};
    for (const [k, v] of Object.entries(b.vars ?? {})) vals[k] = v === null ? null : Array.isArray(v) ? v.map(String) : String(v).split(/\r?\n/).map((x) => x.trim()).filter(Boolean);
    return c.json({ vars: engine.setRunVariables(c.req.param("id"), b.scope ?? "", vals) });
  });

  // The Research tab: what lookups found, and using it.
  // ?subject=: that subject's digest, in a run of several (the first by default); `subjects` a line each.
  api.get("/runs/:id/research", (c) => {
    const id = c.req.param("id");
    const digests = engine.researchDigests(id);
    const want = (c.req.query("subject") ?? "").toLowerCase();
    const digest = digests.find((d) => (d.subject ?? "").toLowerCase() === want) ?? digests[0]!;
    // Each result once (a research.json from an older version could hold one twice). In a run of
    // several subjects, the one shown's results: the rest come when it's picked.
    const seen = new Set<string>();
    const hits = engine.research(id, digests.length > 1 ? digest.subject : undefined).filter((h) => !seen.has(h.id) && !!seen.add(h.id));
    return c.json({
      hits,
      digest,
      total: engine.research(id).length,
      again: engine.researchAgainJobs.get(id) ?? null,
      background: engine.background.forRun(id),
      subjects: digests.length > 1 ? digests.map((d) => ({ id: d.subject!, name: d.subject!, flow: d.flow, summary: summaryLine(d), results: d.total })) : [],
    });
  });
  // RESEARCH.md as it is now: every subject's readback, as one page.
  api.get("/runs/:id/research.md", (c) => {
    const id = c.req.param("id");
    const run = engine.store.getRun(id);
    if (!run) return c.json({ error: "run not found" }, 404);
    return c.text(runDigestMarkdown(run.title, engine.researchDigests(id)), 200, { "content-type": "text/markdown; charset=utf-8" });
  });
  // Look it all up again: every subject (or, with onlyEmpty, those with no results kept), nothing saved into the article.
  api.post("/runs/:id/research/refresh", async (c) => {
    const b = await c.req.json<{ onlyEmpty?: boolean }>().catch(() => ({}) as { onlyEmpty?: boolean });
    try {
      return c.json(engine.researchAgain(c.req.param("id"), { onlyEmpty: !!b.onlyEmpty }));
    } catch (err) {
      return c.json({ error: (err as Error).message }, 400);
    }
  });
  // Mark a result for its subject: relevant, wrong (a wrong match, hidden in every run about it), used, or null to clear.
  api.post("/runs/:id/research/:hit/mark", async (c) => {
    const b = await c.req.json<{ mark: SubjectMark | null }>();
    if (b.mark !== null && !["relevant", "wrong", "used"].includes(String(b.mark))) throw new Error("mark is relevant, wrong, used or null");
    return c.json(engine.markResearch(c.req.param("id"), c.req.param("hit"), b.mark));
  });

  // subjects: everything known about a building, a person or an organization, across runs ----
  api.get("/subjects", (c) => c.json(engine.store.listSubjects(c.req.query("q") ?? "")));
  api.get("/subjects/:id", (c) => {
    const d = engine.subjectDetail(c.req.param("id"));
    return c.json({ ...d, runs: d.runs.map(listItem).map(light) });
  });
  api.patch("/subjects/:id", async (c) => {
    const b = await c.req.json<{ name?: string; kind?: string | null; address?: string | null; names?: string[]; notes?: string | null }>();
    return c.json(engine.store.updateSubject(c.req.param("id"), b));
  });
  api.post("/subjects/:id/marks", async (c) => {
    const b = await c.req.json<{ key: string; mark: SubjectMark | null }>();
    if (b.mark !== null && !["relevant", "wrong", "used"].includes(String(b.mark))) throw new Error("mark is relevant, wrong, used or null");
    engine.markSubjectHit(c.req.param("id"), String(b.key ?? ""), b.mark);
    return c.json({ ok: true });
  });
  // Write an article on the subject, or research it again, with a pipeline: a new run about it.
  api.post("/subjects/:id/runs", async (c) => {
    const subject = engine.store.subject(c.req.param("id"));
    if (!subject) return c.json({ error: "subject not found" }, 404);
    const b = await c.req.json<{ pipelineId: string; model?: string; variant?: string; brief?: string }>();
    if (!b.pipelineId) throw new Error("pipelineId is required");
    const run = await engine.createRun({
      pipelineId: b.pipelineId,
      title: subject.name,
      issue: b.brief ?? [subject.address, subject.notes].filter(Boolean).join("\n\n"),
      subjects: [{ name: subject.name, ...(subject.kind ? { kind: subject.kind } : {}), ...(subject.address ? { address: subject.address } : {}), ...(subject.notes ? { notes: subject.notes } : {}) }],
      ...(b.model ? { model: b.model, ...(b.variant ? { variant: b.variant } : {}) } : {}),
    });
    return c.json(run, 201);
  });

  api.post("/runs/:id/research/:hit", async (c) => {
    const b = await c.req.json<{ action: "cite" | "name" | "address" | "fact" | "dismiss" | "restore"; value?: string; key?: string; from?: string; until?: string }>();
    if (!["cite", "name", "address", "fact", "dismiss", "restore"].includes(b.action)) return c.json({ error: "action is cite, name, address, fact, dismiss or restore" }, 400);
    return c.json(engine.researchAction(c.req.param("id"), c.req.param("hit"), b.action, b));
  });

  api.put("/runs/:id/article", async (c) => {
    const b = await c.req.json<{ bundle?: string; images?: string; note?: string }>();
    return c.json(engine.saveArticle(c.req.param("id"), b, b.note));
  });

  const download = (body: string, type: string, name: string, inline: boolean) =>
    new Response(body, { headers: { "content-type": `${type}; charset=utf-8`, "content-disposition": `${inline ? "inline" : "attachment"}; filename="${name}"` } });
  const articleName = (run: { title: string; id: string }, bundle: string) => {
    const slug = parseBundleText(bundle).bundle?.pages[0]?.slug;
    return typeof slug === "string" && slug ? slugify(slug, 60) : `${slugify(run.title, 50)}-${run.id.slice(-6)}`;
  };

  api.get("/runs/:id/bundle.json", (c) => {
    const run = engine.store.getRun(c.req.param("id"));
    if (!run) return c.json({ error: "run not found" }, 404);
    const rev = c.req.query("rev");
    const f = engine.articleFiles(run, rev ? Number(rev) : undefined);
    if (f.source === "none") return c.json({ error: "the run has no article yet" }, 404);
    return download(f.bundle, "application/json", `${articleName(run, f.bundle)}.json`, c.req.query("inline") === "1");
  });

  api.get("/runs/:id/images.md", (c) => {
    const run = engine.store.getRun(c.req.param("id"));
    if (!run) return c.json({ error: "run not found" }, 404);
    const rev = c.req.query("rev");
    const f = engine.articleFiles(run, rev ? Number(rev) : undefined);
    return download(f.images ? f.images + "\n" : "", "text/markdown", `${articleName(run, f.bundle)}.md`, c.req.query("inline") === "1");
  });

  // The conversation as markdown. ?bundle=1 appends the article; ?inline=1 shows instead of downloading.
  api.get("/runs/:id/export.md", async (c) => {
    const d = engine.detail(c.req.param("id"));
    if (!d) return c.json({ error: "run not found" }, 404);
    const stages = (loadPipeline(d.run.pipelineYaml).doc.toJS()?.stages ?? {}) as Record<string, { title?: string }>;
    const titles = Object.fromEntries(Object.entries(stages).map(([id, s]) => [id, s?.title ?? id]));
    const f = c.req.query("bundle") === "1" ? engine.articleFiles(d.run) : null;
    const md = exportMarkdown(d, { titles, bundle: f?.bundle || null, images: f?.images || null });
    return download(md, "text/markdown", exportFilename(d.run.title, d.run.id), c.req.query("inline") === "1");
  });

  api.get("/runs/:id/activity", (c) => {
    const q = c.req.query();
    return c.json(
      engine.store.activity(c.req.param("id"), {
        stage: q.stage,
        sessionId: q.session,
        before: q.before ? Number(q.before) : undefined,
        limit: q.limit ? Math.min(Number(q.limit), 2000) : undefined,
      }),
    );
  });

  api.post("/runs/:id/pause", async (c) => {
    const { hard } = await c.req.json<{ hard?: boolean }>().catch(() => ({ hard: false }));
    return c.json(engine.pause(c.req.param("id"), !!hard));
  });
  api.post("/runs/:id/resume", (c) => c.json(engine.resume(c.req.param("id"))));
  // Start a queued run; ?now=1 ignores the limit on runs at once.
  api.post("/runs/:id/start", async (c) => c.json(await engine.startRun(c.req.param("id"), { force: c.req.query("now") === "1" })));
  api.post("/runs/:id/cancel", async (c) => c.json(await engine.cancel(c.req.param("id"))));
  type ModelChoice = { model?: string | null; variant?: string | null; allStages?: boolean };
  // A failed or cancelled run picks up where it stopped (fromStart: from the first stage); model: on another one; now: ignore the limit on runs at once.
  api.post("/runs/:id/retry", async (c) => {
    const b = await c.req.json<ModelChoice & { fromStart?: boolean; now?: boolean }>().catch(() => ({}) as ModelChoice & { fromStart?: boolean; now?: boolean });
    return c.json(await engine.retry(c.req.param("id"), { ...b, fromStart: !!b.fromStart, now: !!b.now }));
  });
  // A fresh run of the same article (start: false leaves it queued).
  api.post("/runs/:id/rerun", async (c) => {
    const b = await c.req.json<ModelChoice & { start?: boolean }>().catch(() => ({}) as ModelChoice & { start?: boolean });
    return c.json(await engine.rerun(c.req.param("id"), b), 201);
  });
  // Switch a run's model (model: null goes back to the pipeline's).
  api.post("/runs/:id/model", async (c) => c.json(await engine.switchModel(c.req.param("id"), await c.req.json<ModelChoice>())));
  api.post("/runs/:id/comment", async (c) => {
    const { body } = await c.req.json<{ body: string }>();
    if (!body?.trim()) throw new Error("comment is empty");
    return c.json(engine.comment(c.req.param("id"), body.trim()));
  });
  api.post("/runs/:id/force", async (c) => {
    const { outcome, comment } = await c.req.json<{ outcome: string; comment?: string }>();
    engine.force(c.req.param("id"), outcome, comment ?? "");
    return c.json({ ok: true });
  });

  api.post("/asks/:id/gate", async (c) => {
    const { approve, comment, response } = await c.req.json<{ approve: boolean; comment?: string; response?: AskResponse }>();
    return c.json(engine.decideGate(c.req.param("id"), !!approve, comment ?? "", response));
  });
  api.post("/asks/:id/answer", async (c) => {
    const { answer } = await c.req.json<{ answer: string }>();
    return c.json(engine.answerQuestion(c.req.param("id"), String(answer ?? "")));
  });
  api.post("/asks/:id/permission", async (c) => {
    const { allow } = await c.req.json<{ allow: boolean }>();
    return c.json(await engine.answerPermission(c.req.param("id"), !!allow));
  });

  // batches: many articles at once ------------------------------------------
  const batchRuns = (id: string) => engine.store.runsInBatch(id).map(listItem).map(light);
  api.get("/batches", (c) =>
    c.json(
      engine.store.listBatches().map((b) => {
        const runs = engine.store.runsInBatch(b.id);
        const counts: Record<string, number> = {};
        for (const r of runs) counts[r.status] = (counts[r.status] ?? 0) + 1;
        return { ...b, total: runs.length, counts, costUsd: runs.reduce((n, r) => n + r.costUsd, 0) };
      }),
    ),
  );
  // What a batch would be made of: subjects (one a line) or the pages of a bundle.
  const draftItems = async (b: { subjects?: string; bundle?: unknown; instructions?: string }) => {
    if (b.bundle !== undefined && b.bundle !== null && b.bundle !== "") {
      const input = typeof b.bundle === "string" ? parseBundleText(b.bundle) : { bundle: b.bundle, error: null };
      if (!input.bundle) throw new Error(`the bundle is ${input.error}`);
      return itemsFromBundle(input.bundle, { instructions: b.instructions });
    }
    const vocab = await engine.vocabulary();
    return subjectsFromText(b.subjects ?? "", vocab.kinds.map((k) => k.id));
  };
  // What a batch would be: its articles, and (?groupSize=N, or "groupSize" in the body) how they'd be grouped.
  api.post("/batches/preview", async (c) => {
    const b = await c.req.json<{ subjects?: string; bundle?: unknown; instructions?: string; groupSize?: number }>();
    const items = await draftItems(b);
    const groups = b.groupSize ? groupItems(items, { maxSize: Number(b.groupSize) }) : undefined;
    return c.json({ items: items.map((i) => ({ title: i.title, brief: i.issue, subject: i.subject, seeded: !!i.seed })), groups });
  });
  api.post("/batches", async (c) => {
    const b = await c.req.json<{
      name?: string;
      pipelineId: string;
      style?: "parallel" | "grouped" | "together";
      groupSize?: number;
      groups?: { name?: string; items: number[] }[];
      notes?: string;
      model?: string;
      variant?: string;
      subjects?: string;
      bundle?: unknown;
      instructions?: string;
      start?: boolean;
      sources?: string[];
    }>();
    if (!b.pipelineId) throw new Error("pipelineId is required");
    if (b.style && !["parallel", "grouped", "together"].includes(b.style)) throw new Error("style is parallel, grouped or together");
    const items: BatchItem[] = (await draftItems(b)).map((i) => ({ title: i.title, issue: i.issue, seed: i.seed, subject: i.subject }));
    const res = await engine.createBatch({ name: b.name ?? "", pipelineId: b.pipelineId, style: b.style, notes: b.notes, model: b.model || undefined, variant: b.variant || undefined, items, groupSize: b.groupSize, groups: b.groups, start: b.start !== false, sources: Array.isArray(b.sources) ? b.sources.map(String) : undefined });
    return c.json({ batch: res.batch, runs: res.runs.map(listItem).map(light), errors: res.errors }, 201);
  });
  api.get("/batches/:id", (c) => {
    const batch = engine.store.getBatch(c.req.param("id"));
    if (!batch) return c.json({ error: "batch not found" }, 404);
    const runs = batchRuns(batch.id);
    return c.json({ batch, runs, usage: engine.store.usageOf(runs.map((r) => r.id)) });
  });
  api.patch("/batches/:id", async (c) => {
    const b = await c.req.json<{ name?: string; notes?: string }>();
    const batch = engine.store.updateBatch(c.req.param("id"), { name: b.name?.trim() || undefined, notes: b.notes });
    if (!batch) return c.json({ error: "batch not found" }, 404);
    engine.bus.emit({ type: "batch", batch });
    return c.json(batch);
  });
  // The runs stay (they leave the batch); ?runs=1 deletes every one of them too, stopping those still going
  // (&files=1: their article folders as well).
  api.delete("/batches/:id", async (c) => {
    const id = c.req.param("id");
    if (!engine.store.getBatch(id)) return c.json({ error: "batch not found" }, 404);
    if (c.req.query("runs") === "1") {
      await engine.deleteRuns(engine.store.runsInBatch(id).map((r) => r.id), { stop: true, files: c.req.query("files") === "1" });
    }
    engine.store.deleteBatch(id);
    engine.bus.emit({ type: "batch-deleted", id });
    return c.json({ ok: true });
  });
  api.post("/batches/:id/start", async (c) => c.json({ queued: await engine.startBatch(c.req.param("id")) }));
  api.post("/batches/:id/cancel", async (c) => c.json({ cancelled: await engine.cancelBatch(c.req.param("id")) }));
  api.post("/batches/:id/rerun", async (c) => {
    const b = await c.req.json<{ model?: string | null; variant?: string | null; allStages?: boolean }>().catch(() => ({}));
    return c.json((await engine.rerunFailed(c.req.param("id"), true, b)).map(listItem).map(light));
  });
  // Retry every failed or cancelled run in place.
  api.post("/batches/:id/retry", async (c) => {
    const b = await c.req.json<{ model?: string | null; variant?: string | null; allStages?: boolean; fromStart?: boolean }>().catch(() => ({}));
    const res = await engine.retryBatch(c.req.param("id"), b);
    return c.json({ retried: res.retried.map(listItem).map(light), errors: res.errors });
  });
  // Delete every failed or cancelled run (files: also their folders).
  api.post("/batches/:id/delete-stopped", async (c) => {
    const id = c.req.param("id");
    if (!engine.store.getBatch(id)) return c.json({ error: "batch not found" }, 404);
    const b = await c.req.json<{ files?: boolean }>().catch(() => ({}) as { files?: boolean });
    return c.json(await engine.deleteRuns(engine.store.runsInBatch(id).filter((r) => STOPPED.includes(r.status)).map((r) => r.id), { files: !!b.files }));
  });

  // exports: finished articles as one Decaynet import file --------------------
  /** ?runs=a,b,c, or every run of ?batch=… that succeeded (?all=1: every run that has an article). */
  const exportIds = (q: Record<string, string>): string[] => {
    if (q.runs) return q.runs.split(",").map((x) => x.trim()).filter(Boolean);
    if (q.batch) return engine.store.runsInBatch(q.batch).filter((r) => q.all === "1" ? !!r.workspace : r.status === "succeeded").map((r) => r.id);
    throw new Error("say which runs: ?runs=a,b or ?batch=<id>");
  };
  const exportName = (q: Record<string, string>) => (q.batch ? slugify(engine.store.getBatch(q.batch)?.name ?? "batch", 50) : "decayharness-export");
  api.get("/export/bundle.json", (c) => {
    const q = c.req.query();
    const { bundle, notes, skipped } = engine.exportBundle(exportIds(q));
    if (q.report === "1") return c.json({ pages: bundle.pages.length, sources: bundle.sources?.length ?? 0, notes, skipped });
    return download(JSON.stringify(bundle, null, 2) + "\n", "application/json", `${exportName(q)}.json`, q.inline === "1");
  });
  api.get("/export/images.md", (c) => {
    const q = c.req.query();
    return download(engine.exportImages(exportIds(q)), "text/markdown", `${exportName(q)}-images.md`, q.inline === "1");
  });

  // live events -----------------------------------------------------------
  api.get("/events", (c) =>
    streamSSE(c, async (stream) => {
      const queue: string[] = [];
      let wake: (() => void) | null = null;
      const off = engine.bus.subscribe((e) => {
        queue.push(JSON.stringify(e));
        wake?.();
      });
      stream.onAbort(() => {
        off();
        wake?.();
      });
      await stream.writeSSE({ event: "hello", data: JSON.stringify({ version: opts.version }) });
      while (!stream.aborted) {
        if (!queue.length) {
          await Promise.race([new Promise<void>((r) => (wake = r)), Bun.sleep(20_000)]);
          wake = null;
          if (!queue.length && !stream.aborted) await stream.write(": keepalive\n\n");
          continue;
        }
        const batch = queue.splice(0, queue.length);
        for (const data of batch) await stream.writeSSE({ data });
      }
      off();
    }),
  );

  // Your maps: Workbench books and aerials, cropped by the map lookups at every place ------------
  api.get("/maps", (c) => c.json({ maps: engine.maps.list(), imports: [...engine.mapImports.values()] }));
  // The zip is the body; what it is comes in the query (title, year, kind, description, citation, license, name).
  api.post("/maps", async (c) => {
    const q = c.req.query();
    if (!q.title?.trim()) return c.json({ error: "give the map a title" }, 400);
    const bytes = new Uint8Array(await c.req.arrayBuffer());
    if (!bytes.length) return c.json({ error: "send the zip as the request body" }, 400);
    const id = engine.importMap(bytes, q.name || "map.zip", { title: q.title, year: q.year, kind: (q.kind as never) ?? "map", description: q.description, citation: q.citation, license: q.license });
    return c.json({ import: id });
  });
  // A link to the zip: this machine downloads it (no upload through the browser).
  api.post("/maps/link", async (c) => {
    const b = await c.req.json<{ url?: string; title?: string; year?: string; kind?: string; description?: string; citation?: string; license?: string }>();
    if (!b.url?.trim()) return c.json({ error: "give the link to the zip" }, 400);
    if (!b.title?.trim()) return c.json({ error: "give the map a title" }, 400);
    try {
      const id = engine.importMapFromLink(b.url, { title: b.title, year: b.year, kind: (b.kind as never) ?? "map", description: b.description, citation: b.citation, license: b.license });
      return c.json({ import: id });
    } catch (err) {
      return c.json({ error: (err as Error).message }, 400);
    }
  });
  // Download again: the map's link, as its new sheets (after a re-export).
  api.post("/maps/:id/refresh", (c) => {
    const m = engine.maps.get(c.req.param("id"));
    if (!m) return c.json({ error: "no such map" }, 404);
    if (!m.url) return c.json({ error: "this map wasn't added from a link" }, 400);
    try {
      return c.json({ import: engine.importMapFromLink(m.url, null, m.id) });
    } catch (err) {
      return c.json({ error: (err as Error).message }, 400);
    }
  });
  api.patch("/maps/:id", async (c) => {
    try {
      return c.json(engine.maps.update(c.req.param("id"), await c.req.json()));
    } catch (err) {
      return c.json({ error: (err as Error).message }, 400);
    }
  });
  api.delete("/maps/:id", (c) => c.json({ removed: engine.maps.remove(c.req.param("id")) }));
  api.get("/maps/crops/:file", (c) => {
    const p = engine.maps.cropPath(c.req.param("file"));
    if (!p) return c.json({ error: "no such crop" }, 404);
    return new Response(Bun.file(p), { headers: { "content-type": "image/jpeg", "cache-control": "private, max-age=31536000, immutable" } });
  });

  // the source library ------------------------------------------------------
  // Your own files (CSV and text) for the corpus source.
  api.get("/corpus", (c) => c.json({ files: engine.corpus.list(), stats: engine.corpus.stats() }));
  api.post("/corpus", async (c) => {
    const b = await c.req.json<{ collection?: string; name?: string; content?: string; meta?: Record<string, unknown> }>();
    if (!b.name || typeof b.content !== "string") return c.json({ error: "give name and content" }, 400);
    return c.json(engine.corpus.add({ collection: b.collection, name: b.name, content: b.content, meta: b.meta as never }));
  });
  // Folders searched where they are (PolkaDot output folders: a scanned directory each).
  api.get("/corpus/links", (c) => c.json({ links: engine.corpus.links() }));
  api.post("/corpus/links", async (c) => {
    const b = await c.req.json<{ path?: string; collection?: string }>();
    if (!b.path) return c.json({ error: "give the folder's path on this computer" }, 400);
    try {
      return c.json(engine.corpus.link(b.path, b.collection));
    } catch (err) {
      return c.json({ error: (err as Error).message }, 400);
    }
  });
  api.delete("/corpus/links", async (c) => c.json({ removed: engine.corpus.unlink(String((await c.req.json<{ path?: string }>()).path ?? "")) }));
  // Books from the Internet Archive: give a link or an identifier; it's downloaded and read in the background.
  api.get("/corpus/archive", (c) => c.json({ jobs: [...engine.archive.jobs.values()] }));
  api.post("/corpus/archive", async (c) => {
    const b = await c.req.json<{ link?: string; collection?: string; title?: string; published?: string; kind?: string; notes?: string }>();
    if (!b.link) return c.json({ error: "give the book's Internet Archive link or identifier" }, 400);
    try {
      return c.json(engine.archive.start(b.link, b));
    } catch (err) {
      return c.json({ error: (err as Error).message }, 400);
    }
  });
  // A listing cut from its scan, the words matching ?mark= (names and addresses, | between) highlighted.
  api.get("/corpus/:id/listing/:unit", async (c) => {
    const unit = Number(c.req.param("unit").replace(/\.jpe?g$/i, ""));
    const marks = (c.req.query("mark") ?? "").split("|").map((m) => m.trim()).filter(Boolean);
    try {
      const buf = await engine.listingCrop(c.req.param("id"), unit, marks);
      if (!buf) return c.json({ error: "no scan for this listing" }, 404);
      return new Response(new Uint8Array(buf), { headers: { "content-type": "image/jpeg", "cache-control": "private, max-age=86400" } });
    } catch (err) {
      return c.json({ error: (err as Error).message }, 502);
    }
  });
  // A file's pictures (PolkaDot's crop of a listing).
  api.get("/corpus/:id/asset", (c) => {
    const p = engine.corpus.asset(c.req.param("id"), c.req.query("path") ?? "");
    if (!p) return c.json({ error: "no such picture" }, 404);
    return new Response(Bun.file(p), { headers: { "cache-control": "private, max-age=86400" } });
  });
  api.put("/corpus/:id", async (c) => c.json(engine.corpus.describe(c.req.param("id"), await c.req.json())));
  api.delete("/corpus/:id", (c) => {
    try {
      return c.json({ removed: engine.corpus.remove(c.req.param("id")) });
    } catch (err) {
      return c.json({ error: (err as Error).message }, 400);
    }
  });
  api.get("/corpus/search", (c) => {
    const q = c.req.query();
    const num = (v?: string) => (v && Number.isFinite(Number(v)) ? Number(v) : undefined);
    return c.json({
      hits: engine.corpus.search({ q: q.q ?? "", collection: q.collection, file: q.file, match: (q.match as "auto") || undefined, from: num(q.from), to: num(q.to), limit: num(q.limit), minScore: num(q.min_score) }),
    });
  });

  api.get("/library", (c) => {
    const q = c.req.query();
    return c.json({ hits: engine.library.search(q.q ?? "", { limit: Number(q.limit) || undefined, kind: q.kind || undefined, origin: (q.origin || undefined) as SourceOrigin | undefined }), stats: engine.library.stats() });
  });
  api.get("/library/:id", (c) => {
    const s = engine.library.get(c.req.param("id"));
    if (!s) return c.json({ error: "source not found" }, 404);
    const t = engine.library.text(s.id, Number(c.req.query("offset") ?? 0), Number(c.req.query("length") ?? 50_000));
    return c.json({ source: s, text: t?.text ?? "", total: t?.total ?? 0, usedBy: engine.library.usedBy(s.id, 50), asSource: engine.library.asBundleSource(s) });
  });
  // Preload: { urls: [...], sources: [{ title, url, text, … }], bundle: <json text>, tags: [...] }
  api.post("/library", async (c) => {
    const b = await c.req.json<{ urls?: string[] | string; sources?: Record<string, unknown>[]; bundle?: string; tags?: string[] }>();
    const urls = Array.isArray(b.urls) ? b.urls : typeof b.urls === "string" ? b.urls.split(/\s+/).filter(Boolean) : [];
    const added = await engine.preload([...urls, ...((b.sources ?? []) as never[])], Array.isArray(b.tags) ? b.tags : []);
    let fromBundle = 0;
    if (b.bundle) {
      const p = typeof b.bundle === "string" ? parseBundleText(b.bundle) : { bundle: b.bundle, error: null };
      if (!p.bundle) throw new Error(`the bundle is ${p.error}`);
      fromBundle = engine.library.harvest(p.bundle, null, "preload");
    }
    return c.json({ added, fromBundle, stats: engine.library.stats() }, 201);
  });
  api.delete("/library/:id", (c) => c.json({ ok: engine.library.remove(c.req.param("id")) }));
  api.post("/library/clear", async (c) => {
    const b = await c.req.json<{ origin?: SourceOrigin }>().catch(() => ({}) as { origin?: SourceOrigin });
    return c.json({ removed: engine.library.clear({ origin: b.origin }) });
  });

  // the cache ----------------------------------------------------------------
  api.get("/cache", (c) => {
    const q = c.req.query();
    return c.json({ stats: engine.cache.stats(), entries: engine.cache.list({ kind: (q.kind || undefined) as CacheKind | undefined, q: q.q || undefined, limit: Number(q.limit) || 100 }) });
  });
  api.post("/cache/clear", async (c) => {
    const b = await c.req.json<{ kind?: string; olderThanHours?: number; url?: string; expired?: boolean }>();
    if (b.kind && !CACHE_KINDS.includes(b.kind as CacheKind)) throw new Error("kind is site or web");
    return c.json({ removed: engine.cache.clear({ kind: (b.kind || undefined) as CacheKind | undefined, olderThanHours: b.olderThanHours, url: b.url || undefined, expired: !!b.expired }) });
  });

  app.route("/api", api);

  // DecayHarness itself, for other agents and apps (MCP, streamable HTTP; same policy and token as the UI).
  const control = controlCall(engine);
  app.post("/mcp", async (c) => {
    let body: unknown;
    try {
      body = await c.req.json();
    } catch {
      return c.json({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "parse error" } }, 400);
    }
    const res = await handleMcp(body, control, opts.version, CONTROL_SERVER);
    if (res.status === 202) return c.body(null, 202);
    return c.json(res.body as object, 200);
  });
  app.get("/mcp", (c) => c.body(null, 405));
  app.delete("/mcp", (c) => c.body(null, 204));

  // web UI ----------------------------------------------------------------
  const webDir = opts.webDir;
  if (webDir && existsSync(join(webDir, "index.html"))) {
    const index = join(webDir, "index.html");
    // Built files have hashed names: cache them for good, and gzip them for
    // phones on mobile data. Gzip is done here with Bun.gzipSync (every Bun has
    // it) and cached; anything going wrong just sends the file uncompressed.
    const assetsDir = resolve(webDir, "assets");
    const gzipped = new Map<string, Uint8Array<ArrayBuffer>>();
    app.get("/assets/*", async (c) => {
      let path: string;
      try {
        path = resolve(assetsDir, decodeURIComponent(c.req.path.slice("/assets/".length)));
      } catch {
        return c.text("not found", 404);
      }
      if (!path.startsWith(assetsDir + sep)) return c.text("not found", 404);
      const file = Bun.file(path);
      if (!(await file.exists())) return c.text("not found", 404);
      const headers: Record<string, string> = {
        "content-type": file.type,
        "cache-control": "public, max-age=31536000, immutable",
        vary: "Accept-Encoding",
      };
      if (/\bgzip\b/i.test(c.req.header("accept-encoding") ?? "") && /javascript|css|json|svg|text\//.test(file.type) && file.size > 1024) {
        try {
          let gz = gzipped.get(path);
          if (!gz) {
            gz = new Uint8Array(Bun.gzipSync(new Uint8Array(await file.arrayBuffer())));
            gzipped.set(path, gz);
          }
          return new Response(gz, { headers: { ...headers, "content-encoding": "gzip" } });
        } catch (err) {
          console.error(`could not gzip ${path}; sending it uncompressed`, err);
        }
      }
      return new Response(file, { headers });
    });
    // The shell itself must never be cached, or phones keep running an old build.
    app.use("/*", async (c, next) => {
      await next();
      if (c.res.headers.get("content-type")?.startsWith("text/html")) c.header("cache-control", "no-cache");
    });
    app.use("/*", serveStatic({ root: webDir }));
    // Client-side routes (/runs/:id, /pipelines/:id …) all load the app shell.
    app.get("*", async (c) => {
      if (c.req.path.startsWith("/api/") || c.req.path.startsWith("/mcp")) return c.json({ error: "not found" }, 404);
      // A missing built file (an old cached page asking for a previous build's
      // script) must be a 404: answering with the HTML shell makes the browser
      // refuse it as a script and leaves a blank page.
      if (c.req.path.startsWith("/assets/") || /\.[a-z0-9]{1,8}$/i.test(c.req.path)) return c.text("not found", 404);
      c.header("cache-control", "no-cache");
      return c.html(await Bun.file(index).text());
    });
  } else {
    app.get("/", (c) => c.text("DecayHarness API is running. Build the web UI with `bun run build`."));
  }

  return app;

  function engineRunPipeline(run: { pipelineYaml: string }) {
    const { pipeline } = loadPipeline(run.pipelineYaml);
    if (!pipeline) throw new Error("the run's pipeline snapshot is invalid");
    return pipeline;
  }
}

function timingSafe(a: string, b: string): boolean {
  const x = new TextEncoder().encode(a);
  const y = new TextEncoder().encode(b);
  if (x.length !== y.length) return false;
  let diff = 0;
  for (let i = 0; i < x.length; i++) diff |= x[i]! ^ y[i]!;
  return diff === 0;
}
