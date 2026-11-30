/** HTTP API, live event stream, MCP endpoint and the web UI. */
import { existsSync } from "node:fs";
import { join, resolve, sep } from "node:path";
import { Hono } from "hono";
import { getCookie, setCookie } from "hono/cookie";
import { streamSSE } from "hono/streaming";
import { serveStatic } from "hono/bun";
import { TERMINAL } from "../core/types";
import { hasErrors, loadPipeline } from "../core/yamlio";
import type { Engine } from "../engine/engine";
import { exportFilename, exportMarkdown } from "../engine/export";
import { diff, removeWorktree } from "../engine/workspace";
import { isAllowedAddress } from "./access";
import { handleMcp } from "./mcp";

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
      if (!ip || !isAllowedAddress(ip, opts.allow)) return c.text("Gauntlet only answers on localhost and Tailscale.", 403);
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
      setCookie(c, "gauntlet_token", q, { httpOnly: true, sameSite: "Strict", path: "/", maxAge: 60 * 60 * 24 * 365 });
      const url = new URL(c.req.url);
      url.searchParams.delete("token");
      return c.redirect(url.pathname + url.search);
    }
    const bearer = c.req.header("authorization")?.replace(/^Bearer /i, "");
    const cookie = getCookie(c, "gauntlet_token");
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
    if (["POST", "PUT", "PATCH"].includes(c.req.method) && !c.req.header("content-type")?.includes("application/json")) {
      return c.json({ error: "expected application/json" }, 415);
    }
    await next();
  });

  app.onError((err, c) => {
    const msg = err instanceof Error ? err.message : String(err);
    // Outside the API an error is a bug, not a bad request: make it visible.
    if (!c.req.path.startsWith("/api/")) {
      console.error(`${c.req.method} ${c.req.path} failed:`, err);
      return c.text(`Gauntlet: ${msg}`, 500);
    }
    const status = /not found/i.test(msg) ? 404 : 400;
    if (status === 400 && !(err instanceof Error && err.message)) console.error(err);
    return c.json({ error: msg }, status);
  });

  const api = new Hono<Env>();

  api.get("/info", (c) =>
    c.json({ version: opts.version, backend: engine.backend.name, pipelinesDir: engine.pipelines.dir }),
  );

  // models & settings ---------------------------------------------------
  api.get("/models", async (c) => c.json(await engine.models(c.req.query("refresh") === "1")));
  api.get("/settings", (c) => c.json(engine.settings.get()));
  api.put("/settings", async (c) => c.json(engine.updateSettings(await c.req.json())));

  // sequences: phases of runs that merge one phase at a time ------------
  const seqs = engine.sequences;
  api.get("/sequences", (c) => c.json(seqs.list()));
  api.post("/sequences", async (c) => c.json(seqs.create(await c.req.json()), 201));
  api.get("/sequences/:id", (c) => {
    const d = seqs.get(c.req.param("id"));
    if (!d) return c.json({ error: "sequence not found" }, 404);
    const status = Object.fromEntries(d.runs.filter((r) => r.status === "queued").map((r) => [r.id, engine.pipelineStatus(r)]));
    return c.json({ ...d, pipelineStatus: status });
  });
  // Bring every queued run of a sequence up to date with its pipeline.
  api.post("/sequences/:id/refresh", async (c) => {
    const d = seqs.get(c.req.param("id"));
    if (!d) return c.json({ error: "sequence not found" }, 404);
    const updated: string[] = [];
    const failed: { runId: string; title: string; error: string }[] = [];
    for (const r of d.runs.filter((x) => x.status === "queued" && engine.pipelineStatus(x) === "changed")) {
      try {
        await engine.updateQueuedRun(r.id, {});
        updated.push(r.id);
      } catch (err) {
        failed.push({ runId: r.id, title: r.title, error: (err as Error).message });
      }
    }
    return c.json({ updated, failed });
  });
  api.patch("/sequences/:id", async (c) => c.json(seqs.update(c.req.param("id"), await c.req.json())));
  api.delete("/sequences/:id", (c) => (seqs.remove(c.req.param("id")), c.json({ ok: true })));
  api.post("/sequences/:id/phases", async (c) => c.json(seqs.addPhase(c.req.param("id"), String((await c.req.json<{ name?: string }>()).name ?? ""))));
  api.patch("/sequences/:id/phases/:i", async (c) => c.json(seqs.renamePhase(c.req.param("id"), Number(c.req.param("i")), String((await c.req.json<{ name?: string }>()).name ?? ""))));
  api.delete("/sequences/:id/phases/:i", (c) => c.json(seqs.removePhase(c.req.param("id"), Number(c.req.param("i")))));
  api.post("/sequences/:id/runs", async (c) => {
    const b = await c.req.json<{ phase: number; pipelineId: string; title: string; issue?: string; model?: string; variant?: string }>();
    if (!b.pipelineId || !b.title?.trim()) throw new Error("pipelineId and title are required");
    return c.json(await seqs.addRun(c.req.param("id"), Number(b.phase ?? 0), { pipelineId: b.pipelineId, title: b.title, issue: b.issue ?? "", model: b.model, variant: b.variant }), 201);
  });
  api.post("/sequences/:id/runs/:runId/move", async (c) => c.json(seqs.moveRun(c.req.param("id"), c.req.param("runId"), Number((await c.req.json<{ phase: number }>()).phase))));
  api.post("/sequences/:id/runs/:runId/skip", async (c) => (await seqs.skipRun(c.req.param("id"), c.req.param("runId")), c.json(seqs.get(c.req.param("id")))));
  api.post("/sequences/:id/runs/:runId/rerun", async (c) => c.json(await seqs.rerunRun(c.req.param("id"), c.req.param("runId"))));
  api.post("/sequences/:id/start", async (c) => (await seqs.start(c.req.param("id")), c.json(seqs.get(c.req.param("id")))));
  api.post("/sequences/:id/pause", (c) => c.json(seqs.pause(c.req.param("id"))));
  api.post("/sequences/:id/cancel", async (c) => c.json(await seqs.cancel(c.req.param("id"))));
  api.post("/sequences/:id/retry-merge", async (c) => (await seqs.retryMerge(c.req.param("id")), c.json(seqs.get(c.req.param("id")))));
  api.post("/sequences/:id/mark-merged", async (c) => (await seqs.markMerged(c.req.param("id")), c.json(seqs.get(c.req.param("id")))));

  // merge runs: merge tasks run by a merge pipeline in the repository -----
  api.post("/merge-runs", async (c) => c.json(await engine.createMergeRun(await c.req.json()), 201));

  // merges (legacy merge jobs) -------------------------------------------
  api.get("/merges", (c) => c.json(engine.merges.list()));
  api.get("/merges/candidates", async (c) => c.json(await engine.merges.candidates(c.req.query("repo") || undefined, c.req.query("run") || undefined)));
  api.post("/merges", async (c) => c.json(await engine.createMerge(await c.req.json()), 201));
  api.get("/merges/:id", (c) => {
    const m = engine.merges.get(c.req.param("id"));
    return m ? c.json(m) : c.json({ error: "merge not found" }, 404);
  });
  api.post("/merges/:id/agent", async (c) => {
    const b = await c.req.json<{ model?: string; variant?: string }>().catch(() => ({}) as { model?: string; variant?: string });
    return c.json(engine.merges.resolveWithAgent(c.req.param("id"), b));
  });
  api.post("/merges/:id/continue", async (c) => c.json(await engine.merges.continueManual(c.req.param("id"))));
  api.post("/merges/:id/skip", async (c) => c.json(await engine.merges.skip(c.req.param("id"))));
  api.post("/merges/:id/cancel", async (c) => c.json(await engine.merges.cancel(c.req.param("id"))));
  api.post("/merges/:id/apply", async (c) => c.json(await engine.merges.apply(c.req.param("id"))));
  api.delete("/merges/:id", async (c) => {
    await engine.merges.remove(c.req.param("id"), c.req.query("branch") === "1");
    return c.json({ ok: true });
  });

  // pipelines -----------------------------------------------------------
  api.get("/pipelines", (c) => c.json(engine.pipelines.list()));

  api.get("/pipelines/:id", (c) => {
    const id = c.req.param("id");
    const yaml = engine.pipelines.read(id);
    const { diagnostics } = loadPipeline(yaml);
    return c.json({ id, yaml, diagnostics });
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

  api.delete("/pipelines/:id", (c) => {
    engine.pipelines.remove(c.req.param("id"));
    engine.bus.emit({ type: "pipelines" });
    return c.json({ ok: true });
  });

  // runs ----------------------------------------------------------------
  api.get("/runs", (c) => {
    const merged = engine.mergedRuns();
    return c.json(
      engine.store
        .listRuns(Number(c.req.query("limit") ?? 100))
        .map((r) => ({ ...r, merge: merged.get(r.id), ...(r.status === "queued" ? { pipelineStatus: engine.pipelineStatus(r) } : {}) })),
    );
  });

  // Change a queued run before it starts: refresh or switch its pipeline, edit title, issue, model.
  api.patch("/runs/:id", async (c) => {
    const b = await c.req.json<{ pipelineId?: string; title?: string; issue?: string; model?: string | null; variant?: string | null }>();
    return c.json(await engine.updateQueuedRun(c.req.param("id"), b));
  });

  api.post("/runs", async (c) => {
    const b = await c.req.json<{ pipelineId: string; title: string; issue?: string; repo?: string; model?: string; variant?: string; deferred?: boolean }>();
    if (!b.pipelineId || !b.title?.trim()) throw new Error("pipelineId and title are required");
    const run = await engine.createRun({
      pipelineId: b.pipelineId,
      title: b.title,
      issue: b.issue ?? "",
      repo: b.repo || undefined,
      model: b.model || undefined,
      variant: b.variant || undefined,
      deferred: !!b.deferred,
    });
    return c.json(run, 201);
  });

  api.get("/runs/:id", (c) => {
    const d = engine.detail(c.req.param("id"));
    if (!d) return c.json({ error: "run not found" }, 404);
    return c.json({ ...d, merge: engine.mergedRuns().get(d.run.id) ?? null, ...(d.run.status === "queued" ? { pipelineStatus: engine.pipelineStatus(d.run) } : {}) });
  });

  api.delete("/runs/:id", async (c) => {
    const run = engine.store.getRun(c.req.param("id"));
    if (!run) return c.json({ error: "run not found" }, 404);
    if (!TERMINAL.includes(run.status)) throw new Error("cancel the run before deleting it");
    if (run.workspace !== run.repo && existsSync(run.workspace)) await removeWorktree(run.repo, run.workspace);
    engine.store.deleteRun(run.id);
    return c.json({ ok: true, branchKept: run.branch });
  });

  // The PR conversation as markdown. ?diff=1 appends the changes; ?inline=1 shows instead of downloading.
  api.get("/runs/:id/export.md", async (c) => {
    const d = engine.detail(c.req.param("id"));
    if (!d) return c.json({ error: "run not found" }, 404);
    const withDiff = c.req.query("diff") === "1" && existsSync(d.run.workspace);
    const stages = (loadPipeline(d.run.pipelineYaml).doc.toJS()?.stages ?? {}) as Record<string, { title?: string }>;
    const titles = Object.fromEntries(Object.entries(stages).map(([id, s]) => [id, s?.title ?? id]));
    const md = exportMarkdown(
      { ...d, merge: engine.mergedRuns().get(d.run.id) ?? null },
      { titles, diff: withDiff ? await diff(d.run.workspace, d.run.baseCommit) : null },
    );
    const name = exportFilename(d.run.title, d.run.id);
    return c.body(md, 200, {
      "content-type": "text/markdown; charset=utf-8",
      "content-disposition": `${c.req.query("inline") === "1" ? "inline" : "attachment"}; filename="${name}"`,
    });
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

  api.get("/runs/:id/diff", async (c) => {
    const run = engine.store.getRun(c.req.param("id"));
    if (!run) return c.json({ error: "run not found" }, 404);
    if (!existsSync(run.workspace)) return c.json({ files: [], additions: 0, deletions: 0, patch: "" });
    return c.json(await diff(run.workspace, run.baseCommit));
  });

  api.post("/runs/:id/pause", async (c) => {
    const { hard } = await c.req.json<{ hard?: boolean }>().catch(() => ({ hard: false }));
    return c.json(engine.pause(c.req.param("id"), !!hard));
  });
  api.post("/runs/:id/resume", (c) => c.json(engine.resume(c.req.param("id"))));
  api.post("/runs/:id/start", async (c) => c.json(await engine.startRun(c.req.param("id"))));
  api.post("/runs/:id/cancel", async (c) => c.json(await engine.cancel(c.req.param("id"))));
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
    const { approve, comment } = await c.req.json<{ approve: boolean; comment?: string }>();
    return c.json(engine.decideGate(c.req.param("id"), !!approve, comment ?? ""));
  });
  api.post("/asks/:id/answer", async (c) => {
    const { answer } = await c.req.json<{ answer: string }>();
    return c.json(engine.answerQuestion(c.req.param("id"), String(answer ?? "")));
  });
  api.post("/asks/:id/workspace", async (c) => {
    const { choice } = await c.req.json<{ choice: "switch" | "stash" | "recheck" | "cancel" }>();
    if (!["switch", "stash", "recheck", "cancel"].includes(choice)) throw new Error("choice must be switch, stash, recheck or cancel");
    return c.json(engine.answerWorkspace(c.req.param("id"), choice));
  });
  api.post("/asks/:id/permission", async (c) => {
    const { allow } = await c.req.json<{ allow: boolean }>();
    return c.json(await engine.answerPermission(c.req.param("id"), !!allow));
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

  app.route("/api", api);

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
      if (c.req.path.startsWith("/api/") || c.req.path.startsWith("/mcp/")) return c.json({ error: "not found" }, 404);
      // A missing built file (an old cached page asking for a previous build's
      // script) must be a 404: answering with the HTML shell makes the browser
      // refuse it as a script and leaves a blank page.
      if (c.req.path.startsWith("/assets/") || /\.[a-z0-9]{1,8}$/i.test(c.req.path)) return c.text("not found", 404);
      c.header("cache-control", "no-cache");
      return c.html(await Bun.file(index).text());
    });
  } else {
    app.get("/", (c) => c.text("Gauntlet API is running. Build the web UI with `bun run build`."));
  }

  return app;
}

function timingSafe(a: string, b: string): boolean {
  const x = new TextEncoder().encode(a);
  const y = new TextEncoder().encode(b);
  if (x.length !== y.length) return false;
  let diff = 0;
  for (let i = 0; i < x.length; i++) diff |= x[i]! ^ y[i]!;
  return diff === 0;
}
