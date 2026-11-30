<script lang="ts">
  import type { MergeJob, RunListItem } from "$core/types";
  import { onMount } from "svelte";
  import Icon from "../components/Icon.svelte";
  import { api } from "../lib/api";
  import { ago, usd } from "../lib/format";
  import { live } from "../lib/live.svelte";
  import { toasts } from "../lib/toast.svelte";

  let list = $state<MergeJob[] | null>(null);
  let runs = $state<RunListItem[] | null>(null);

  onMount(() => {
    api.merges().then(
      (l) => (list = l),
      (e) => ((list = []), toasts.error(e)),
    );
    api.runs().then(
      (r) => (runs = r.filter((x) => x.kind === "merge")),
      () => (runs = []),
    );
    return live.subscribe((e) => {
      if (e.type === "run" && e.run.kind === "merge" && runs) {
        const i = runs.findIndex((r) => r.id === e.run.id);
        if (i >= 0) runs[i] = e.run;
        else runs = [e.run, ...runs];
      }
      if (e.type !== "merge" || !list) return;
      const i = list.findIndex((m) => m.id === e.merge.id);
      if (i >= 0) list[i] = e.merge;
      else list = [e.merge, ...list];
    });
  });
  const runBadge = (r: RunListItem) => (r.status === "running" ? "running" : r.status);

  const counts = (m: MergeJob) => {
    const merged = m.items.filter((i) => i.status === "merged" || i.status === "up-to-date").length;
    return `${merged}/${m.items.length} merged`;
  };
  const badge = (s: MergeJob["status"]) =>
    s === "applied" || s === "done" ? "succeeded" : s === "conflict" ? "waiting" : s === "resolving" || s === "running" ? "running" : s;
</script>

<div class="page">
  <div class="row head wrap">
    <h1 class="grow">Merges</h1>
    <a class="btn primary sm" href="/merges/new"><Icon name="branch" size={14} /> New merge</a>
  </div>
  <p class="muted small lead">
    Combine the branches of runs that worked in parallel. A merge is a run of your merge pipeline in the repository itself: its agents merge
    the branches into the target, resolve conflicts and check the result, and Gauntlet verifies every branch made it (and pushes, if you ask).
  </p>

  {#if runs === null}
    <div class="empty"><div class="spinner" style="margin:auto"></div></div>
  {:else if !runs.length}
    <div class="card empty">
      <p>No merges yet.</p>
      <a class="btn primary" href="/merges/new"><Icon name="branch" size={16} /> Merge some runs</a>
    </div>
  {:else}
    <ul class="list card">
      {#each runs as r (r.id)}
        <li>
          <a class="item" href="/runs/{r.id}">
            <span class="dot {runBadge(r)}"></span>
            <div class="grow main">
              <div class="title ellipsis">{r.title}</div>
              <div class="meta small muted">
                <span>{r.meta?.merge?.branches.map((b) => b.title).join(", ")}</span>
                {#if r.meta?.merge?.pushed}<span>· {r.meta.merge.pushed.ok ? `pushed ${r.meta.merge.pushed.branch}` : "push failed"}</span>{/if}
                {#if r.costUsd}<span>· {usd(r.costUsd)}</span>{/if}
                <span>· {ago(r.updated)}</span>
              </div>
            </div>
            <span class="badge {runBadge(r)}">{r.status}</span>
            <Icon name="chevron" size={16} />
          </a>
        </li>
      {/each}
    </ul>
  {/if}

  {#if list?.length}<h2 class="earlier">Earlier merges</h2>{/if}
  {#if list === null}
    <div class="empty"><div class="spinner" style="margin:auto"></div></div>
  {:else if !list.length}
    <!-- none -->
  {:else}
    <ul class="list card">
      {#each list as m (m.id)}
        <li>
          <a class="item" href="/merges/{m.id}">
            <span class="dot {badge(m.status)}"></span>
            <div class="grow main">
              <div class="title ellipsis">Into <code>{m.target}</code> · {m.items.map((i) => i.title).join(", ")}</div>
              <div class="meta small muted">
                <span>{counts(m)}</span>
                {#if m.costUsd}<span>· {usd(m.costUsd)}</span>{/if}
                <span>· {ago(m.updated)}</span>
              </div>
            </div>
            <span class="badge {badge(m.status)}">{m.status}</span>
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
  }
  .lead {
    margin: 0 0 14px;
    max-width: 760px;
  }
  .earlier {
    margin: 22px 0 8px;
    font-size: 0.85rem;
    text-transform: uppercase;
    letter-spacing: 0.05em;
    color: var(--text-3);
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
  .main {
    display: grid;
    gap: 2px;
    min-width: 0;
  }
  .meta {
    display: flex;
    flex-wrap: wrap;
    gap: 0 4px;
  }
  @media (max-width: 560px) {
    .title.ellipsis {
      white-space: normal;
      display: -webkit-box;
      -webkit-line-clamp: 2;
      line-clamp: 2;
      -webkit-box-orient: vertical;
    }
  }
</style>
