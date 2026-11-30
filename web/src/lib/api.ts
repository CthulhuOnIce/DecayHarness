import type { Diagnostic } from "$core/graph";
import type {
  Activity,
  Ask,
  MergeCandidates,
  MergeEvent,
  MergeJob,
  ModelCatalog,
  PipelineSummary,
  PushMode,
  Run,
  RunDetail,
  RunListItem,
  Sequence,
  SequenceDetail,
  Settings,
} from "$core/types";

import { auth } from "./auth.svelte";

export interface DiffSummary {
  files: { file: string; additions: number; deletions: number; status: string }[];
  additions: number;
  deletions: number;
  patch: string;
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
  info: () => call<{ version: string; backend: string; pipelinesDir: string }>("/info"),
  pipelines: () => call<PipelineSummary[]>("/pipelines"),
  pipeline: (id: string) => call<{ id: string; yaml: string; diagnostics: Diagnostic[] }>(`/pipelines/${encodeURIComponent(id)}`),
  savePipeline: (id: string, yaml: string, create = false) =>
    call<{ id: string; diagnostics: Diagnostic[] }>(`/pipelines/${encodeURIComponent(id)}`, { method: "PUT", json: { yaml, create } }),
  deletePipeline: (id: string) => call(`/pipelines/${encodeURIComponent(id)}`, { method: "DELETE" }),
  runs: () => call<RunListItem[]>("/runs"),
  run: (id: string) => call<RunDetail>(`/runs/${id}`),
  createRun: (b: { pipelineId: string; title: string; issue: string; repo?: string; model?: string; variant?: string; deferred?: boolean }) =>
    call<Run>("/runs", { method: "POST", json: b }),
  startRun: (id: string) => call<Run>(`/runs/${id}/start`, { method: "POST", json: {} }),
  /** Change a queued run: refresh ({}), switch pipeline, edit title/issue/model. */
  updateRun: (id: string, patch: { pipelineId?: string; title?: string; issue?: string; model?: string | null; variant?: string | null }) =>
    call<Run>(`/runs/${id}`, { method: "PATCH", json: patch }),
  refreshSequence: (id: string) => call<{ updated: string[]; failed: { runId: string; title: string; error: string }[] }>(`/sequences/${id}/refresh`, { method: "POST", json: {} }),
  createMergeRun: (b: {
    repo?: string;
    target: string;
    branches: { branch: string; runId?: string | null }[];
    pipelineId?: string;
    push?: PushMode;
    model?: string;
    variant?: string;
  }) => call<Run>("/merge-runs", { method: "POST", json: b }),
  answerWorkspace: (askId: string, choice: "switch" | "stash" | "recheck" | "cancel") =>
    call<Ask>(`/asks/${askId}/workspace`, { method: "POST", json: { choice } }),
  sequences: () => call<Sequence[]>("/sequences"),
  sequence: (id: string) => call<SequenceDetail>(`/sequences/${id}`),
  createSequence: (b: { name: string; repo?: string; target: string; phases: string[]; mergePipelineId?: string; push?: PushMode; model?: string; variant?: string }) =>
    call<Sequence>("/sequences", { method: "POST", json: b }),
  updateSequence: (id: string, b: Partial<Pick<Sequence, "name" | "target" | "mergePipelineId" | "push" | "model" | "variant">>) =>
    call<Sequence>(`/sequences/${id}`, { method: "PATCH", json: b }),
  deleteSequence: (id: string) => call(`/sequences/${id}`, { method: "DELETE" }),
  addPhase: (id: string, name: string) => call<Sequence>(`/sequences/${id}/phases`, { method: "POST", json: { name } }),
  renamePhase: (id: string, i: number, name: string) => call<Sequence>(`/sequences/${id}/phases/${i}`, { method: "PATCH", json: { name } }),
  removePhase: (id: string, i: number) => call<Sequence>(`/sequences/${id}/phases/${i}`, { method: "DELETE" }),
  addSequenceRun: (id: string, b: { phase: number; pipelineId: string; title: string; issue: string; model?: string; variant?: string }) =>
    call<Run>(`/sequences/${id}/runs`, { method: "POST", json: b }),
  moveSequenceRun: (id: string, runId: string, phase: number) => call<Run>(`/sequences/${id}/runs/${runId}/move`, { method: "POST", json: { phase } }),
  skipSequenceRun: (id: string, runId: string) => call<SequenceDetail>(`/sequences/${id}/runs/${runId}/skip`, { method: "POST", json: {} }),
  rerunSequenceRun: (id: string, runId: string) => call<Run>(`/sequences/${id}/runs/${runId}/rerun`, { method: "POST", json: {} }),
  sequenceAction: (id: string, action: "start" | "pause" | "cancel" | "retry-merge" | "mark-merged") =>
    call<unknown>(`/sequences/${id}/${action}`, { method: "POST", json: {} }),
  merges: () => call<MergeJob[]>("/merges"),
  merge: (id: string) => call<{ merge: MergeJob; events: MergeEvent[] }>(`/merges/${id}`),
  mergeCandidates: (repo?: string, run?: string) => {
    const q = new URLSearchParams();
    if (repo) q.set("repo", repo);
    if (run) q.set("run", run);
    const qs = q.toString();
    return call<MergeCandidates>(`/merges/candidates${qs ? `?${qs}` : ""}`);
  },
  createMerge: (b: {
    repo?: string;
    target: string;
    branches: { branch: string; runId?: string | null }[];
    autoResolve: boolean;
    model?: string;
    variant?: string;
  }) => call<MergeJob>("/merges", { method: "POST", json: b }),
  mergeAgent: (id: string, model?: string, variant?: string) => call<MergeJob>(`/merges/${id}/agent`, { method: "POST", json: { model, variant } }),
  mergeContinue: (id: string) => call<MergeJob>(`/merges/${id}/continue`, { method: "POST", json: {} }),
  mergeSkip: (id: string) => call<MergeJob>(`/merges/${id}/skip`, { method: "POST", json: {} }),
  mergeCancel: (id: string) => call<MergeJob>(`/merges/${id}/cancel`, { method: "POST", json: {} }),
  mergeApply: (id: string) => call<MergeJob>(`/merges/${id}/apply`, { method: "POST", json: {} }),
  deleteMerge: (id: string, branch = false) => call(`/merges/${id}${branch ? "?branch=1" : ""}`, { method: "DELETE" }),
  models: (refresh = false) => call<ModelCatalog>(`/models${refresh ? "?refresh=1" : ""}`),
  settings: () => call<Settings>("/settings"),
  updateSettings: (s: Record<string, unknown>) => call<Settings>("/settings", { method: "PUT", json: s }),
  deleteRun: (id: string) => call(`/runs/${id}`, { method: "DELETE" }),
  activity: (id: string, q: { stage?: string; session?: string; before?: number; limit?: number }) => {
    const p = new URLSearchParams(Object.entries(q).filter(([, v]) => v !== undefined).map(([k, v]) => [k, String(v)]));
    return call<Activity[]>(`/runs/${id}/activity?${p}`);
  },
  diff: (id: string) => call<DiffSummary>(`/runs/${id}/diff`),
  pause: (id: string, hard = false) => call<Run>(`/runs/${id}/pause`, { method: "POST", json: { hard } }),
  resume: (id: string) => call<Run>(`/runs/${id}/resume`, { method: "POST", json: {} }),
  cancel: (id: string) => call<Run>(`/runs/${id}/cancel`, { method: "POST", json: {} }),
  comment: (id: string, body: string) => call(`/runs/${id}/comment`, { method: "POST", json: { body } }),
  force: (id: string, outcome: string, comment: string) => call(`/runs/${id}/force`, { method: "POST", json: { outcome, comment } }),
  gate: (askId: string, approve: boolean, comment: string) => call<Ask>(`/asks/${askId}/gate`, { method: "POST", json: { approve, comment } }),
  answer: (askId: string, answer: string) => call<Ask>(`/asks/${askId}/answer`, { method: "POST", json: { answer } }),
  permission: (askId: string, allow: boolean) => call<Ask>(`/asks/${askId}/permission`, { method: "POST", json: { allow } }),
};
