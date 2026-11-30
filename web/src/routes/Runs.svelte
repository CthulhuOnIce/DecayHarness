<script lang="ts">
  import type { RunListItem } from "$core/types";
  import { onMount } from "svelte";
  import Icon from "../components/Icon.svelte";
  import { api } from "../lib/api";
  import { ago, usd } from "../lib/format";
  import { live } from "../lib/live.svelte";
  import { toasts } from "../lib/toast.svelte";

  let runs = $state<RunListItem[] | null>(null);
  let filter = $state<"all" | "active" | "queued" | "done" | "merged">("all");
  let reloadTimer: ReturnType<typeof setTimeout> | null = null;
  let now = $state(Date.now());

  async function load() {
    try {
      runs = (await api.runs()).filter((r) => r.kind !== "merge");
    } catch (err) {
      toasts.error(err);
      runs = [];
    }
  }

  onMount(() => {
    void load();
    const offLive = live.subscribe((e) => {
      // A merge being applied moves runs into the Merged section.
      if (e.type === "merge") {
        if (reloadTimer) clearTimeout(reloadTimer);
        reloadTimer = setTimeout(load, 300);
        return;
      }
      if (e.type !== "run" || !runs || e.run.kind === "merge") return;
      const i = runs.findIndex((r) => r.id === e.run.id);
      if (i >= 0) runs[i] = { ...e.run, merge: runs[i]!.merge };
      else runs = [e.run, ...runs];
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
  const merged = (r: RunListItem) => !!r.merge?.applied;
  const shown = $derived(
    (runs ?? []).filter((r) =>
      filter === "all"
        ? true
        : filter === "active"
          ? active(r)
          : filter === "queued"
            ? r.status === "queued"
            : filter === "merged"
              ? merged(r)
              : !active(r) && !merged(r) && r.status !== "queued",
    ),
  );
  const counts = $derived({
    active: (runs ?? []).filter(active).length,
    waiting: (runs ?? []).filter((r) => r.status === "waiting").length,
    merged: (runs ?? []).filter(merged).length,
    queued: (runs ?? []).filter((r) => r.status === "queued").length,
  });
</script>

<div class="page">
  <div class="head row wrap">
    <h1 class="grow">Runs</h1>
    <div class="seg" role="tablist" aria-label="Filter runs">
      {#each ["all", "active", "queued", "done", "merged"] as f}
        <button role="tab" aria-selected={filter === f} onclick={() => (filter = f as typeof filter)}>
          {f === "all"
            ? "All"
            : f === "active"
              ? `Active${counts.active ? ` · ${counts.active}` : ""}`
              : f === "merged"
                ? `Merged${counts.merged ? ` · ${counts.merged}` : ""}`
                : f === "queued"
                  ? `Queued${counts.queued ? ` · ${counts.queued}` : ""}`
                  : "Finished"}
        </button>
      {/each}
    </div>
  </div>

  {#if counts.waiting}
    <div class="notice">
      <Icon name="gate" size={16} />
      <span>{counts.waiting} run{counts.waiting > 1 ? "s are" : " is"} waiting for you.</span>
    </div>
  {/if}

  {#if runs === null}
    <div class="empty"><div class="spinner" style="margin:auto"></div></div>
  {:else if !shown.length}
    <div class="card empty">
      <p>{filter === "merged" ? "No merged runs yet. Runs show up here once a merge that includes them is applied." : filter === "all" ? "No runs yet." : "No runs here."}</p>
      <a class="btn primary" href="/new"><Icon name="plus" size={16} /> Start a run</a>
    </div>
  {:else}
    <ul class="list card">
      {#each shown as r (r.id)}
        <li>
          <a href="/runs/{r.id}" class="item">
            <span class="dot {r.status === 'running' ? 'running' : r.status}" aria-hidden="true"></span>
            <div class="grow main">
              <div class="title ellipsis">{r.title}</div>
              <div class="meta small muted">
                <span>{r.pipelineName}</span>
                {#if r.stage && active(r)}<span>· at <b>{r.stage}</b></span>{/if}
                <span>· {r.steps} steps</span>
                {#if r.costUsd}<span>· {usd(r.costUsd)}</span>{/if}
                <span>· {ago(r.updated, now)}</span>
              </div>
            </div>
            {#if r.status === "queued" && r.pipelineStatus === "changed"}
              <span class="badge pending-merge" title="The pipeline changed since this run was queued; open it to update">pipeline changed</span>
            {/if}
            {#if r.merge}
              <span class="badge {r.merge.applied ? 'merged' : 'pending-merge'}" title={r.merge.applied ? `Merged into ${r.merge.target}` : `In a merge into ${r.merge.target} that isn't applied yet`}>
                <Icon name="branch" size={12} />{r.merge.applied ? `merged → ${r.merge.target}` : `in merge → ${r.merge.target}`}
              </span>
            {:else}
              <span class="badge {r.status}">{r.status}</span>
            {/if}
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
  .badge.merged {
    background: var(--accent-soft);
    color: var(--accent-text);
  }
  .badge.pending-merge {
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
