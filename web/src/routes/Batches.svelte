<script lang="ts">
  import { onMount } from "svelte";
  import Icon from "../components/Icon.svelte";
  import { type BatchSummary, api } from "../lib/api";
  import { ago, usd } from "../lib/format";
  import { live } from "../lib/live.svelte";
  import { toasts } from "../lib/toast.svelte";

  let batches = $state<BatchSummary[] | null>(null);
  let timer: ReturnType<typeof setTimeout> | null = null;

  async function load() {
    try {
      batches = await api.batches();
    } catch (err) {
      toasts.error(err);
      batches = [];
    }
  }
  onMount(() => {
    void load();
    const off = live.subscribe((e) => {
      if (e.type === "batch" || e.type === "batch-deleted" || (e.type === "run" && e.run.batchId)) {
        if (timer) clearTimeout(timer);
        timer = setTimeout(load, 400);
      }
    });
    const offRe = live.onReconnect(load);
    return () => (off(), offRe());
  });

  const STYLE: Record<string, string> = { parallel: "a run per article", grouped: "a writer per group", together: "one writer, every article" };
  const done = (b: BatchSummary) => (b.counts.succeeded ?? 0) + (b.counts.failed ?? 0) + (b.counts.cancelled ?? 0);
</script>

<div class="page">
  <div class="head row wrap">
    <h1 class="grow">Batches</h1>
    <a class="btn primary sm" href="/batches/new"><Icon name="plus" size={16} /> New batch</a>
  </div>
  <p class="muted lead">Many articles at once: from a list of subjects, or one rewrite per page of a Decaynet export. Finished articles download as one bundle for Decaynet's Import › Pages.</p>

  {#if batches === null}
    <div class="empty"><div class="spinner" style="margin:auto"></div></div>
  {:else if !batches.length}
    <div class="card empty">
      <p>No batches yet.</p>
      <a class="btn primary" href="/batches/new"><Icon name="plus" size={16} /> New batch</a>
    </div>
  {:else}
    <ul class="list card">
      {#each batches as b (b.id)}
        <li>
          <a href="/batches/{b.id}" class="item">
            <div class="grow main">
              <div class="title ellipsis">{b.name}</div>
              <div class="meta small muted">
                {STYLE[b.style] ?? b.style} · {b.total} run{b.total === 1 ? "" : "s"} · {done(b)} finished{b.costUsd ? ` · ${usd(b.costUsd)}` : ""} · {ago(b.created)}
              </div>
              {#if b.total}
                <div class="bar" aria-hidden="true">
                  {#each ["succeeded", "running", "waiting", "paused", "queued", "failed", "cancelled"] as st (st)}
                    {#if b.counts[st]}<span class="seg {st}" style="flex:{b.counts[st]}"></span>{/if}
                  {/each}
                </div>
              {/if}
            </div>
            {#if b.counts.waiting}<span class="badge waiting">{b.counts.waiting} waiting</span>{/if}
            {#if b.counts.running}<span class="badge running">{b.counts.running} running</span>{/if}
            <Icon name="chevron" size={16} />
          </a>
        </li>
      {/each}
    </ul>
  {/if}
</div>

<style>
  .head {
    margin-bottom: 6px;
    gap: 12px;
  }
  .lead {
    margin: 0 0 14px;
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
    padding: 12px 14px;
    color: var(--text);
  }
  .item:hover {
    text-decoration: none;
    background: var(--surface-2);
  }
  .main {
    min-width: 0;
    display: grid;
    gap: 4px;
  }
  .title {
    font-weight: 600;
  }
  .bar {
    display: flex;
    height: 6px;
    border-radius: 3px;
    overflow: hidden;
    gap: 1px;
    max-width: 420px;
  }
  .seg.succeeded {
    background: var(--pass);
  }
  .seg.running {
    background: var(--info);
  }
  .seg.waiting,
  .seg.paused {
    background: var(--wait);
  }
  .seg.queued {
    background: var(--border-strong);
  }
  .seg.failed,
  .seg.cancelled {
    background: var(--fail);
  }
</style>
