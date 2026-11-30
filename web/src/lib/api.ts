import type { CheckReport } from "$core/checks";
import type { Diagnostic } from "$core/graph";
import type {
  Activity,
  Ask,
  Batch,
  BatchDetail,
  BatchStyle,
  ModelCatalog,
  PipelineSummary,
  Run,
  RunDetail,
  RunListItem,
  Settings,
  Subject,
} from "$core/types";
import type { Vocabulary } from "$core/vocabulary";
import type { Place } from "$core/place";

import { auth } from "./auth.svelte";

export type BatchSummary = Batch & { total: number; counts: Record<string, number>; costUsd: number };

export interface ArticleFiles {
  bundle: string;
  images: string;
  revision: number | null;
  source: "folder" | "revision" | "seed" | "none";
  report: Omit<CheckReport, "bundle"> | null;
}

export interface BatchDraft {
  title: string;
  issue: string;
  subject?: Subject;
  seeded: boolean;
}

async function call<T>(path: string, init?: RequestInit & { json?: unknown }): Promise<T> {
  const res = await fetch(`/api${path}`, {
    ...init,
    headers: { "content-type": "application/json", ...(init?.headers ?? {}) },
    body: init?.json !== undefined ? JSON.stringify(init.json) : init?.body,
  });
  const text = await res.text();
  let body: any = null;
  try {
    body = text ? JSON.parse(text) : null;
  } catch {
    body = { error: text.slice(0, 200) };
  }
  if (res.status === 401) auth.needed = true;
  if (!res.ok) throw new Error(body?.error ?? `${res.status} ${res.statusText}`);
  return body as T;
}

export const api = {
  info: () => call<{ version: string; backend: string; pipelinesDir: string; maxConcurrent: number; running: number }>("/info"),
  pipelines: () => call<PipelineSummary[]>("/pipelines"),
  pipeline: (id: string) => call<{ id: string; yaml: string; diagnostics: Diagnostic[] }>(`/pipelines/${encodeURIComponent(id)}`),
  savePipeline: (id: string, yaml: string, create = false) =>
    call<{ id: string; diagnostics: Diagnostic[] }>(`/pipelines/${encodeURIComponent(id)}`, { method: "PUT", json: { yaml, create } }),
  deletePipeline: (id: string) => call(`/pipelines/${encodeURIComponent(id)}`, { method: "DELETE" }),
  runs: () => call<RunListItem[]>("/runs"),
  run: (id: string) => call<RunDetail>(`/runs/${id}`),
  createRun: (b: { pipelineId: string; title: string; issue: string; model?: string; variant?: string; deferred?: boolean; seed?: string; subject?: Subject; batchId?: string }) =>
    call<Run>("/runs", { method: "POST", json: b }),
  startRun: (id: string, now = false) => call<Run>(`/runs/${id}/start${now ? "?now=1" : ""}`, { method: "POST", json: {} }),
  /** Change a queued run: refresh ({}), switch pipeline, edit title/brief/model. */
  updateRun: (id: string, patch: { pipelineId?: string; title?: string; issue?: string; model?: string | null; variant?: string | null }) =>
    call<Run>(`/runs/${id}`, { method: "PATCH", json: patch }),
  article: (id: string, rev?: number) => call<ArticleFiles>(`/runs/${id}/article${rev !== undefined ? `?rev=${rev}` : ""}`),
  saveArticle: (id: string, b: { bundle?: string; images?: string; note?: string }) => call<Run>(`/runs/${id}/article`, { method: "PUT", json: b }),
  place: (id: string, refresh = false) => call<Place | null>(`/runs/${id}/place${refresh ? "?refresh=1" : ""}`),
  placeFor: (bundle: unknown) => call<Place>("/place", { method: "POST", json: { bundle } }),
  check: (bundle: unknown, images?: string) => call<Omit<CheckReport, "bundle">>("/check", { method: "POST", json: { bundle, images } }),
  siteBundle: (slug: string) => call<unknown>(`/site/bundle?slug=${encodeURIComponent(slug)}`),
  vocabulary: (refresh = false) => call<Vocabulary>(`/vocabulary${refresh ? "?refresh=1" : ""}`),
  batches: () => call<BatchSummary[]>("/batches"),
  batch: (id: string) => call<BatchDetail>(`/batches/${id}`),
  previewBatch: (b: { subjects?: string; bundle?: string; instructions?: string }) => call<BatchDraft[]>("/batches/preview", { method: "POST", json: b }),
  createBatch: (b: { name: string; pipelineId: string; style: BatchStyle; notes?: string; model?: string; variant?: string; subjects?: string; bundle?: string; instructions?: string; start: boolean }) =>
    call<{ batch: Batch; runs: RunListItem[]; errors: string[] }>("/batches", { method: "POST", json: b }),
  updateBatch: (id: string, b: { name?: string; notes?: string }) => call<Batch>(`/batches/${id}`, { method: "PATCH", json: b }),
  deleteBatch: (id: string, runs = false) => call(`/batches/${id}${runs ? "?runs=1" : ""}`, { method: "DELETE" }),
  batchAction: (id: string, action: "start" | "cancel" | "rerun") => call<unknown>(`/batches/${id}/${action}`, { method: "POST", json: {} }),
  exportReport: (q: string) => call<{ pages: number; sources: number; notes: string[]; skipped: { runId: string; title: string; why: string }[] }>(`/export/bundle.json?${q}&report=1`),
  models: (refresh = false) => call<ModelCatalog>(`/models${refresh ? "?refresh=1" : ""}`),
  settings: () => call<Settings>("/settings"),
  updateSettings: (s: Record<string, unknown>) => call<Settings>("/settings", { method: "PUT", json: s }),
  deleteRun: (id: string, files = false) => call<{ ok: boolean; folderKept: string | null }>(`/runs/${id}${files ? "?files=1" : ""}`, { method: "DELETE" }),
  activity: (id: string, q: { stage?: string; session?: string; before?: number; limit?: number }) => {
    const p = new URLSearchParams(Object.entries(q).filter(([, v]) => v !== undefined).map(([k, v]) => [k, String(v)]));
    return call<Activity[]>(`/runs/${id}/activity?${p}`);
  },
  pause: (id: string, hard = false) => call<Run>(`/runs/${id}/pause`, { method: "POST", json: { hard } }),
  resume: (id: string) => call<Run>(`/runs/${id}/resume`, { method: "POST", json: {} }),
  cancel: (id: string) => call<Run>(`/runs/${id}/cancel`, { method: "POST", json: {} }),
  comment: (id: string, body: string) => call(`/runs/${id}/comment`, { method: "POST", json: { body } }),
  force: (id: string, outcome: string, comment: string) => call(`/runs/${id}/force`, { method: "POST", json: { outcome, comment } }),
  gate: (askId: string, approve: boolean, comment: string) => call<Ask>(`/asks/${askId}/gate`, { method: "POST", json: { approve, comment } }),
  answer: (askId: string, answer: string) => call<Ask>(`/asks/${askId}/answer`, { method: "POST", json: { answer } }),
  permission: (askId: string, allow: boolean) => call<Ask>(`/asks/${askId}/permission`, { method: "POST", json: { allow } }),
};
