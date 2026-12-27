<script lang="ts">
  import type { BatchDetail, RunListItem } from "$core/types";
  import { onMount } from "svelte";
  import Icon from "../components/Icon.svelte";
  import RecoverPanel from "../components/RecoverPanel.svelte";
  import { type RecoverOptions, api } from "../lib/api";
  import { ago, tokens, usd } from "../lib/format";
  import { live } from "../lib/live.svelte";
  import { router } from "../lib/router.svelte";
  import { attempt, toasts } from "../lib/toast.svelte";

  let { id }: { id: string } = $props();
  let d = $state<BatchDetail | null>(null);
  let notFound = $state(false);
  let exportInfo = $state<{ pages: number; sources: number; notes: string[]; skipped: { runId: string; title: string; why: string }[] } | null>(null);
  let timer: ReturnType<typeof setTimeout> | null = null;

  async function load() {
    try {
      d = await api.batch(id);
      exportInfo = await api.exportReport(`batch=${id}`).catch(() => null);
    } catch (err) {
      if (/not found/i.test(String(err))) notFound = true;
      else toasts.error(err);
    }
  }
  onMount(() => {
    void load();
    const off = live.subscribe((e) => {
      if (!d) return;
      if ((e.type === "run" && e.run.batchId !== id) || e.type === "run-deleted") {
        // It left the batch (re-run, collected elsewhere) or was deleted.
        const gone = e.type === "run" ? e.run.id : e.id;
        if (d.runs.some((r) => r.id === gone)) d.runs = d.runs.filter((r) => r.id !== gone);
      } else if (e.type === "run" && e.run.batchId === id) {
        const i = d.runs.findIndex((r) => r.id === e.run.id);
        const light = { ...e.run, meta: e.run.meta ? { ...e.run.meta, seed: undefined } : null } as RunListItem;
        if (i >= 0) d.runs[i] = light;
        else d.runs.push(light);
        if (timer) clearTimeout(timer);
        timer = setTimeout(async () => (exportInfo = await api.exportReport(`batch=${id}`).catch(() => null)), 800);
      } else if (e.type === "batch" && e.batch.id === id) d.batch = e.batch;
      else if (e.type === "batch-deleted" && e.id === id) router.go("/batches");
    });
    const offRe = live.onReconnect(load);
    return () => (off(), offRe());
  });

  const runs = $derived(d?.runs ?? []);
  const count = (...s: string[]) => runs.filter((r) => s.includes(r.status)).length;
  const queuedIdle = $derived(runs.filter((r) => r.status === "queued" && !r.meta?.autoStart).length);
  const unfinished = $derived(runs.filter((r) => !["succeeded", "failed", "cancelled"].includes(r.status)).length);
  const failed = $derived(count("failed", "cancelled"));
  const words = $derived(runs.reduce((n, r) => n + (r.status === "succeeded" ? (r.meta?.lastCheck?.words ?? 0) : 0), 0));
  const cost = $derived(runs.reduce((n, r) => n + r.costUsd, 0));
  const STYLE: Record<string, string> = { parallel: "A run per article", grouped: "A writer per group", together: "One writer, every article" };
  const articles = $derived(runs.reduce((n, r) => n + Math.max(1, r.meta?.subjects?.length ?? 1), 0));

  async function rename() {
    const name = prompt("Batch name", d?.batch.name);
    if (name?.trim()) await attempt(() => api.updateBatch(id, { name: name.trim() }));
  }
  let recover = $state(false);
  let busy = $state(false);
  const stoppedIds = $derived(runs.filter((r) => r.status === "failed" || r.status === "cancelled").map((r) => r.id));
  async function recoverFailed(action: "retry" | "rerun" | "model", opts: RecoverOptions) {
    busy = true;
    const ok =
      action === "model"
        ? await attempt(async () => {
            const res = await api.bulk(stoppedIds, "model", opts);
            if (res.errors.length) throw new Error(res.errors.map((e) => `${e.title}: ${e.error}`).join("; "));
            return res;
          }, "Model switched.")
        : await attempt(() => api.batchAction(id, action, opts), action === "rerun" ? "Re-running." : "Retrying.");
    busy = false;
    if (ok) recover = false;
  }
  async function deleteFailed() {
    const n = stoppedIds.length;
    if (!confirm(`Delete the ${n} failed or cancelled run${n === 1 ? "" : "s"} of this batch?`)) return;
    const files = confirm("Also delete their article folders?\n\nOK deletes the folders too; Cancel keeps them.");
    await attempt(() => api.deleteStopped(id, files), "Deleted.");
  }

  let removing = $state(false);
  let removeFolders = $state(true);
  /** Delete the batch only (its runs stay, outside any batch), or with every run in it, stopping those still going. */
  async function remove(withRuns: boolean) {
    const n = runs.length;
    const going = runs.filter((r) => r.status === "running" || r.status === "waiting" || r.status === "paused").length;
    const ask = withRuns
      ? `Delete this batch and its ${n} run${n === 1 ? "" : "s"}${removeFolders ? ", with their article folders and research" : " (their article folders stay)"}?${going ? `\n\n${going} ${going === 1 ? "is" : "are"} still going and will be stopped first.` : ""}`
      : "Delete this batch? Its runs stay, outside any batch.";
    if (!confirm(ask)) return;
    if (await attempt(() => api.deleteBatch(id, withRuns, withRuns && removeFolders), withRuns ? `Deleted the batch and ${n} run${n === 1 ? "" : "s"}.` : "Batch deleted.")) router.go("/batches");
  }
</script>

{#if notFound}
  <div class="page empty"><h1>Batch not found</h1><p><a href="/batches">Back to batches</a></p></div>
{:else if !d}
  <div class="page empty"><div class="spinner" style="margin:auto"></div></div>
{:else}
  <div class="page">
    <a class="back small" href="/batches"><Icon name="back" size={14} /> Batches</a>
    <div class="head row wrap">
      <h1 class="grow">{d.batch.name}</h1>
      <button class="btn sm ghost" onclick={rename} title="Rename"><Icon name="edit" size={14} /></button>
      <button class="btn sm ghost danger" onclick={() => (removing = !removing)} title="Delete the batch, with or without its runs"><Icon name="trash" size={14} /></button>
    </div>
    {#if removing}
      <div class="card card-pad row wrap remove">
        <button class="btn sm danger" onclick={() => remove(true)}><Icon name="trash" size={14} /> Delete the batch and all its runs</button>
        <label class="check small"><input type="checkbox" bind:checked={removeFolders} /> with their article folders and research</label>
        <div class="grow"></div>
        <button class="btn sm ghost" onclick={() => remove(false)}>Batch only, keep its runs</button>
        <button class="btn sm ghost" onclick={() => (removing = false)}>Cancel</button>
      </div>
    {/if}
    <p class="small muted meta">
      {STYLE[d.batch.style] ?? d.batch.style} · {d.batch.pipelineId}{#if articles !== runs.length} · {articles} articles{/if} · {runs.length} {d.batch.style === "parallel" ? "run" : "writer"}{runs.length === 1 ? "" : "s"} · {count("succeeded")} done · {count("running")} running
      {#if count("waiting")}· {count("waiting")} waiting{/if}{#if failed} · {failed} failed{/if}{#if cost} · {usd(cost)}{/if}{#if d.usage?.requests} · {tokens(d.usage.input + d.usage.cacheWrite + d.usage.cacheRead)} tokens in ({Math.round((d.usage.cacheRead / Math.max(1, d.usage.input + d.usage.cacheWrite + d.usage.cacheRead)) * 100)}% cached), {tokens(d.usage.output)} out{/if} · {ago(d.batch.created)}
    </p>
    {#if d.batch.notes}<p class="notes card card-pad small">{d.batch.notes}</p>{/if}

    <div class="actions row wrap">
      {#if queuedIdle}
        <button class="btn primary sm" onclick={() => attempt(() => api.batchAction(id, "start"), "Queued for free slots.")}><Icon name="play" size={14} /> Start {queuedIdle} queued</button>
      {/if}
      {#if failed}
        <button class="btn sm" disabled={busy} onclick={() => attempt(() => api.batchAction(id, "retry"), "Retrying.")} title="Pick each failed or cancelled run up where it stopped, keeping its article">
          <Icon name="play" size={14} /> Retry {failed} failed
        </button>
        <button class="btn sm" disabled={busy} onclick={() => (recover = !recover)} title="On another model, from the start, or as fresh runs"><Icon name="bot" size={14} /> Model & more…</button>
        <button class="btn sm ghost danger" disabled={busy} onclick={deleteFailed} title="Delete the failed and cancelled runs"><Icon name="trash" size={14} /> Delete failed</button>
      {/if}
      {#if unfinished}
        <button class="btn sm ghost danger" onclick={() => confirm(`Cancel the ${unfinished} unfinished run${unfinished === 1 ? "" : "s"}?`) && attempt(() => api.batchAction(id, "cancel"), "Cancelled.")}>
          <Icon name="stop" size={14} /> Cancel the rest
        </button>
      {/if}
      {#if d.batch.style === "parallel"}<a class="btn sm" href="/new?batch={id}&pipeline={d.batch.pipelineId}"><Icon name="plus" size={14} /> Add an article</a>{/if}
    </div>

    {#if recover && failed}
      <div class="recover-wrap">
        <RecoverPanel count={failed} {busy} onsubmit={recoverFailed} oncancel={() => (recover = false)} />
      </div>
    {/if}

    <section class="card card-pad export">
      <div class="row wrap">
        <div class="grow">
          <h2>Export for Decaynet</h2>
          <p class="small muted">
            {#if exportInfo?.pages}
              The {exportInfo.pages} page{exportInfo.pages === 1 ? "" : "s"} of the finished articles ({words.toLocaleString("en-US")} words) and {exportInfo.sources} sources, as one bundle for Import › Pages: the same source once, clashing keys told apart.
            {:else}
              Nothing has finished yet.
            {/if}
          </p>
        </div>
        <a class="btn primary sm" class:disabled={!exportInfo?.pages} href="/api/export/bundle.json?batch={id}" download><Icon name="file" size={14} /> bundle.json</a>
        <a class="btn sm" class:disabled={!exportInfo?.pages} href="/api/export/images.md?batch={id}" download><Icon name="file" size={14} /> images.md</a>
        <a class="btn sm ghost" href="/api/export/bundle.json?batch={id}&all=1" download title="Every run that has an article, finished or not">Everything so far</a>
      </div>
      {#each exportInfo?.notes ?? [] as n (n)}<p class="small muted">{n}</p>{/each}
    </section>

    <ul class="list card">
      {#each runs as r (r.id)}
        {@const c = r.meta?.lastCheck}
        <li>
          <a href="/runs/{r.id}" class="item">
            <span class="dot {r.status === 'running' ? 'running' : r.status}" aria-hidden="true"></span>
            <div class="grow main">
              <div class="title ellipsis">{r.title}</div>
              {#if (r.meta?.subjects?.length ?? 0) > 1}<div class="small muted ellipsis">{r.meta?.subjects?.map((s) => s.name).join(" · ")}</div>{/if}
              <div class="small muted">
                {#if r.status === "running" || r.status === "waiting"}at <b>{r.stage}</b> · {/if}
                {#if c}{c.words} words · {c.sources} sources · {c.images} image{c.images === 1 ? "" : "s"}{:else}no check yet{/if}
                {#if r.costUsd} · {usd(r.costUsd)}{/if}
                {#if r.error} · <span class="err-text">{r.error}</span>{/if}
              </div>
            </div>
            {#if c}<span class="badge {c.ok ? 'succeeded' : 'failed'}">{c.ok ? "check ✓" : `${c.counts.blocker + c.counts.major} serious`}</span>{/if}
            <span class="badge {r.status}">{r.status === "queued" && r.meta?.autoStart ? "waiting for a slot" : r.status}</span>
          </a>
        </li>
      {:else}
        <li class="item muted">No runs.</li>
      {/each}
    </ul>
  </div>
{/if}

<style>
  .back {
    display: inline-flex;
    align-items: center;
    gap: 4px;
    margin-bottom: 6px;
  }
  .head {
    gap: 6px;
  }
  .head h1 {
    overflow-wrap: anywhere;
  }
  .remove {
    gap: 0.5rem;
    align-items: center;
    margin-bottom: 0.75rem;
  }
  .meta {
    margin: 4px 0 10px;
  }
  .notes {
    margin: 0 0 10px;
    white-space: pre-wrap;
  }
  .actions {
    gap: 8px;
    margin-bottom: 12px;
  }
  .export {
    margin-bottom: 12px;
  }
  .recover-wrap {
    margin: -8px 0 12px;
  }
  .export .row {
    gap: 8px;
    align-items: center;
  }
  .export h2 {
    margin: 0;
    font-size: 1rem;
  }
  .export p {
    margin: 4px 0 0;
  }
  .disabled {
    pointer-events: none;
    opacity: 0.5;
  }
  .list {
    list-style: none;
    margin: 0;
    padding: 0;
  }
  .list li + li {
    border-top: 1px solid var(--border);
  }
  .item {
    display: flex;
    align-items: center;
    gap: 10px;
    padding: 10px 14px;
    color: var(--text);
  }
  a.item:hover {
    text-decoration: none;
    background: var(--surface-2);
  }
  .main {
    min-width: 0;
  }
  .title {
    font-weight: 600;
  }
  .err-text {
    color: var(--fail);
  }
</style>
