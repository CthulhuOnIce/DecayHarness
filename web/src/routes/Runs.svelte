<script lang="ts">
  import type { RunListItem } from "$core/types";
  import { onMount } from "svelte";
  import { SvelteSet } from "svelte/reactivity";
  import Icon from "../components/Icon.svelte";
  import RecoverPanel, { type RecoverMode } from "../components/RecoverPanel.svelte";
  import { type BulkAction, type BulkResult, type RecoverOptions, api } from "../lib/api";
  import { ago, usd } from "../lib/format";
  import { live } from "../lib/live.svelte";
  import { router } from "../lib/router.svelte";
  import { toasts } from "../lib/toast.svelte";

  let runs = $state<RunListItem[] | null>(null);
  let filter = $state<"all" | "active" | "queued" | "done" | "failed">("all");
  let now = $state(Date.now());

  async function load() {
    try {
      runs = await api.runs();
    } catch (err) {
      toasts.error(err);
      runs = [];
    }
  }

  onMount(() => {
    void load();
    const offLive = live.subscribe((e) => {
      if (e.type === "run-deleted" && runs) {
        runs = runs.filter((r) => r.id !== e.id);
        selected.delete(e.id);
        return;
      }
      if (e.type !== "run" || !runs) return;
      const i = runs.findIndex((r) => r.id === e.run.id);
      const light = e.run.meta?.seed ? { ...e.run, meta: { ...e.run.meta, seed: undefined } } : e.run;
      if (i >= 0) runs[i] = light;
      else runs = [light, ...runs];
    });
    const offRe = live.onReconnect(load);
    const t = setInterval(() => (now = Date.now()), 30_000);
    return () => {
      offLive();
      offRe();
      clearInterval(t);
    };
  });

  const active = (r: RunListItem) => r.status === "running" || r.status === "waiting" || r.status === "paused";
  const bad = (r: RunListItem) => r.status === "failed" || r.status === "cancelled";
  const shown = $derived(
    (runs ?? []).filter((r) =>
      filter === "all"
        ? true
        : filter === "active"
          ? active(r)
          : filter === "queued"
            ? r.status === "queued"
            : filter === "failed"
              ? bad(r)
              : r.status === "succeeded",
    ),
  );
  // Pick any runs (or all shown) to delete together, stopping those still going; failed and cancelled ones
  // can also be retried, re-run, moved to another model or collected.
  const selected = new SvelteSet<string>();
  const selecting = true;
  /** Delete their article folders (and research) too. */
  let withFolders = $state(true);
  const picked = $derived(shown.filter((r) => selected.has(r.id)));
  const allPicked = $derived(shown.length > 0 && picked.length === shown.length);
  /** Retry, re-run, model and collect: only when every one picked has stopped. */
  const recoverable = $derived(picked.length > 0 && picked.every(bad));
  let recover = $state<RecoverMode | null>(null);
  let busy = $state(false);

  function toggleAll() {
    if (allPicked) selected.clear();
    else for (const r of shown) selected.add(r.id);
  }

  function report(res: BulkResult, verb: string) {
    const n = res.done.length + res.deleted.length;
    const errs = res.errors.map((e) => `${e.title}: ${e.error}`);
    if (errs.length) toasts.error(new Error(`${n ? `${verb} ${n}. ` : ""}${errs.length} couldn't be: ${errs.slice(0, 3).join("; ")}${errs.length > 3 ? "…" : ""}`));
    else toasts.show(`${verb} ${n} run${n === 1 ? "" : "s"}.`);
  }

  async function bulk(action: BulkAction, opts: Parameters<typeof api.bulk>[2], verb: string): Promise<BulkResult | null> {
    const ids = picked.map((r) => r.id);
    if (!ids.length) return null;
    busy = true;
    try {
      const res = await api.bulk(ids, action, opts);
      report(res, verb);
      for (const r of res.done) selected.delete(r.id);
      for (const id of res.deleted) selected.delete(id);
      return res;
    } catch (err) {
      toasts.error(err);
      return null;
    } finally {
      busy = false;
    }
  }

  async function recoverPicked(action: "retry" | "rerun" | "model", opts: RecoverOptions) {
    const ids = picked.map((r) => r.id);
    const res = await bulk(action, opts, action === "rerun" ? "Re-running" : action === "model" ? "Switched the model of" : "Retrying");
    if (res) {
      recover = null;
      // A re-run's runs are new ones; the old ones stay failed: leave them unselected.
      if (action === "rerun") for (const id of ids) selected.delete(id);
    }
  }

  async function deletePicked() {
    const n = picked.length;
    const going = picked.filter((r) => active(r)).length;
    const what = `${n === 1 ? "its" : "their"} conversation${n === 1 ? "" : "s"}, revisions${withFolders ? ", article folder" + (n === 1 ? "" : "s") + " and research" : " (the article folders stay)"}`;
    if (!n || !confirm(`Delete ${n} run${n === 1 ? "" : "s"}: ${what}?${going ? `\n\n${going} ${going === 1 ? "is" : "are"} still going and will be stopped first.` : ""}`)) return;
    await bulk("delete", { files: withFolders, stop: true }, "Deleted");
  }

  async function collectPicked() {
    const n = picked.length;
    if (!n) return;
    const name = prompt(`Collect ${n} run${n === 1 ? "" : "s"} into a new batch, to retry, re-run or export together. They leave the batches they're in.\n\nBatch name:`, `Failed runs · ${new Date().toLocaleDateString(undefined, { month: "short", day: "numeric" })}`);
    if (name === null) return;
    const res = await bulk("collect", { name }, "Collected");
    if (res?.batch) router.go(`/batches/${res.batch.id}`);
  }

  const counts = $derived({
    active: (runs ?? []).filter(active).length,
    waiting: (runs ?? []).filter((r) => r.status === "waiting").length,
    failed: (runs ?? []).filter(bad).length,
    queued: (runs ?? []).filter((r) => r.status === "queued").length,
  });
</script>

<div class="page">
  <div class="head row wrap">
    <h1 class="grow">Articles</h1>
    <div class="seg" role="tablist" aria-label="Filter articles">
      {#each ["all", "active", "queued", "done", "failed"] as f}
        <button role="tab" aria-selected={filter === f} onclick={() => (filter = f as typeof filter)}>
          {f === "all"
            ? "All"
            : f === "active"
              ? `Active${counts.active ? ` · ${counts.active}` : ""}`
              : f === "failed"
                ? `Failed${counts.failed ? ` · ${counts.failed}` : ""}`
                : f === "queued"
                  ? `Queued${counts.queued ? ` · ${counts.queued}` : ""}`
                  : "Done"}
        </button>
      {/each}
    </div>
  </div>

  {#if counts.waiting}
    <div class="notice">
      <Icon name="gate" size={16} />
      <span>{counts.waiting} article{counts.waiting > 1 ? "s are" : " is"} waiting for you: a question to answer or a draft to approve.</span>
    </div>
  {/if}

  {#if selecting && shown.length}
    <div class="bulk card">
      <div class="row wrap bulk-row">
        <label class="check pick-all"><input type="checkbox" checked={allPicked} indeterminate={picked.length > 0 && !allPicked} onchange={toggleAll} /> {picked.length ? `${picked.length} selected` : "Select all"}</label>
        <div class="grow"></div>
        {#if recoverable}
          <button class="btn sm primary" disabled={busy} onclick={() => bulk("retry", {}, "Retrying")} title="Pick each up where it stopped"><Icon name="play" size={14} /> Retry</button>
          <button class="btn sm" disabled={busy} onclick={() => (recover = recover ? null : "retry")} title="Retry on another model, from the start, as fresh runs, or only switch the model"><Icon name="bot" size={14} /><span class="hide-sm">Model & more…</span></button>
          <button class="btn sm" disabled={busy} onclick={collectPicked} title="Gather them into a new batch"><Icon name="layout" size={14} /><span class="hide-sm">Collect</span></button>
        {/if}
        <label class="check small" title="Also delete their article folders, with the research and revisions in them"><input type="checkbox" bind:checked={withFolders} /> with folders</label>
        <button class="btn sm ghost danger" disabled={!picked.length || busy} onclick={deletePicked} title="Delete them, stopping any still going"><Icon name="trash" size={14} /><span class="hide-sm">Delete{picked.length ? ` ${picked.length}` : ""}</span></button>
      </div>
      {#if recover && recoverable}
        <RecoverPanel count={picked.length} initial={recover} {busy} onsubmit={recoverPicked} oncancel={() => (recover = null)} />
      {/if}
    </div>
  {/if}

  {#if runs === null}
    <div class="empty"><div class="spinner" style="margin:auto"></div></div>
  {:else if !shown.length}
    <div class="card empty">
      <p>{filter === "all" ? "No articles yet." : "No articles here."}</p>
      <div class="row" style="justify-content:center;gap:8px">
        <a class="btn primary" href="/new"><Icon name="plus" size={16} /> New article</a>
        <a class="btn" href="/batches/new"><Icon name="layout" size={16} /> New batch</a>
      </div>
    </div>
  {:else}
    <ul class="list card">
      {#each shown as r (r.id)}
        <li class:picking={selecting}>
          {#if selecting}
            <label class="pick" title="Select"><input type="checkbox" checked={selected.has(r.id)} onchange={(e) => (e.currentTarget.checked ? selected.add(r.id) : selected.delete(r.id))} aria-label="Select {r.title}" /></label>
          {/if}
          <a href="/runs/{r.id}" class="item">
            <span class="dot {r.status === 'running' ? 'running' : r.status}" aria-hidden="true"></span>
            <div class="grow main">
              <div class="title ellipsis">{r.title}</div>
              <div class="meta small muted">
                <span>{r.pipelineName}</span>
                {#if r.meta?.lastCheck}<span>· {r.meta.lastCheck.words} words, {r.meta.lastCheck.sources} sources</span>{/if}
                {#if r.stage && active(r)}<span>· at <b>{r.stage}</b></span>{/if}
                <span>· {r.steps} steps</span>
                {#if r.costUsd}<span>· {usd(r.costUsd)}</span>{/if}
                <span>· {ago(r.updated, now)}</span>
              </div>
              {#if r.error && bad(r)}<div class="small err-text ellipsis" title={r.error}>{r.error}</div>{/if}
            </div>
            {#if r.status === "queued" && r.pipelineStatus === "changed"}
              <span class="badge changed" title="The pipeline changed since this run was queued; open it to update">pipeline changed</span>
            {/if}
            {#if r.meta?.lastCheck}
              <span class="badge {r.meta.lastCheck.ok ? 'succeeded' : 'failed'}" title="The latest check of its bundle">{r.meta.lastCheck.ok ? "check ✓" : "check ✗"}</span>
            {/if}
            <span class="badge {r.status}">{r.status === "queued" && r.meta?.autoStart ? "waiting for a slot" : r.status}</span>
            <Icon name="chevron" size={16} />
          </a>
        </li>
      {/each}
    </ul>
  {/if}
</div>

<style>
  .head {
    margin-bottom: 14px;
    gap: 12px;
  }
  .seg {
    display: inline-flex;
    background: var(--bg-sunk);
    border-radius: var(--radius-sm);
    padding: 2px;
  }
  .seg button {
    border: 0;
    background: none;
    padding: 6px 12px;
    border-radius: 5px;
    font: 600 0.84rem var(--sans);
    color: var(--text-3);
    cursor: pointer;
    min-height: 32px;
  }
  .badge.changed {
    background: var(--wait-soft);
    color: var(--wait);
  }
  .seg {
    overflow-x: auto;
    max-width: 100%;
  }
  .seg button[aria-selected="true"] {
    background: var(--surface);
    color: var(--text);
    box-shadow: var(--shadow);
  }
  .notice {
    display: flex;
    align-items: center;
    gap: 8px;
    padding: 10px 14px;
    margin-bottom: 12px;
    border-radius: var(--radius);
    background: var(--wait-soft);
    color: var(--wait);
    font-weight: 600;
    font-size: 0.9rem;
  }
  .list {
    list-style: none;
    margin: 0;
    padding: 0;
    overflow: hidden;
  }
  .list li + li {
    border-top: 1px solid var(--border);
  }
  .bulk {
    padding: 8px 12px;
    margin-bottom: 12px;
  }
  .bulk-row {
    gap: 8px;
    align-items: center;
  }
  .pick-all {
    font-weight: 600;
    font-size: 0.9rem;
  }
  li.picking {
    display: flex;
    align-items: center;
  }
  li.picking .item {
    flex: 1;
    min-width: 0;
    padding-left: 4px;
  }
  .pick {
    display: flex;
    align-items: center;
    justify-content: center;
    align-self: stretch;
    padding: 0 4px 0 14px;
    cursor: pointer;
  }
  .err-text {
    color: var(--fail);
  }
  .item {
    display: flex;
    align-items: center;
    gap: 12px;
    padding: 12px 14px;
    color: var(--text);
    min-height: 60px;
  }
  .item:hover {
    background: var(--surface-2);
    text-decoration: none;
  }
  .title {
    font-weight: 600;
  }
  .meta {
    display: flex;
    flex-wrap: wrap;
    gap: 0 4px;
  }
  .main {
    display: grid;
    gap: 2px;
    min-width: 0;
  }
  .seg button {
    white-space: nowrap;
  }
  @media (max-width: 560px) {
    /* Two lines of title on phones instead of a hard cut. */
    .title.ellipsis {
      white-space: normal;
      display: -webkit-box;
      -webkit-line-clamp: 2;
      line-clamp: 2;
      -webkit-box-orient: vertical;
    }
    .item {
      gap: 10px;
      padding: 12px;
    }
  }
</style>
