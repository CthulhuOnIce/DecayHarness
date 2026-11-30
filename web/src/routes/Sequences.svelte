<script lang="ts">
  import type { MergeCandidates, PipelineSummary, Sequence } from "$core/types";
  import { onMount } from "svelte";
  import Icon from "../components/Icon.svelte";
  import { api } from "../lib/api";
  import { ago } from "../lib/format";
  import { live } from "../lib/live.svelte";
  import { router } from "../lib/router.svelte";
  import { toasts } from "../lib/toast.svelte";

  let list = $state<Sequence[] | null>(null);
  let creating = $state(false);
  let cand = $state<MergeCandidates | null>(null);
  let pipelines = $state<PipelineSummary[]>([]);
  let name = $state("");
  let repo = $state("");
  let target = $state("");
  let phases = $state("Phase 1, Phase 2");
  let mergePipelineId = $state("merge");
  let push = $state(false);
  let busy = $state(false);

  onMount(() => {
    api.sequences().then(
      (l) => (list = l),
      (e) => ((list = []), toasts.error(e)),
    );
    return live.subscribe((e) => {
      if (e.type !== "sequence" || !list) return;
      const i = list.findIndex((s) => s.id === e.sequence.id);
      if (i >= 0) list[i] = e.sequence;
      else list = [e.sequence, ...list];
    });
  });

  async function openCreate() {
    creating = !creating;
    if (!creating || cand) return;
    try {
      [cand, pipelines] = await Promise.all([api.mergeCandidates(), api.pipelines()]);
      repo = cand.repo;
      target = cand.current ?? cand.branches[0] ?? "main";
      if (!pipelines.some((p) => p.id === "merge")) mergePipelineId = pipelines[0]?.id ?? "";
    } catch (err) {
      toasts.error(err);
    }
  }

  async function changeRepo(r: string) {
    cand = await api.mergeCandidates(r);
    repo = cand.repo;
    target = cand.current ?? cand.branches[0] ?? "main";
  }

  async function create(e: SubmitEvent) {
    e.preventDefault();
    busy = true;
    try {
      const s = await api.createSequence({
        name,
        repo,
        target,
        phases: phases.split(",").map((p) => p.trim()).filter(Boolean),
        mergePipelineId,
        push: push ? "upstream" : "off",
      });
      router.go(`/sequences/${s.id}`);
    } catch (err) {
      toasts.error(err);
    } finally {
      busy = false;
    }
  }

  const merged = (s: Sequence) => s.phases.filter((p) => p.status === "merged").length;
</script>

<div class="page">
  <div class="row head wrap">
    <h1 class="grow">Sequences</h1>
    <button class="btn primary sm" onclick={openCreate}><Icon name="plus" size={14} /> New sequence</button>
  </div>
  <p class="muted small lead">
    Group runs into phases that land one at a time. A phase's runs start together; when they all succeed, a merge run merges them into the
    target in your repository, and the next phase starts from that result, so later work never builds on stale code.
  </p>

  {#if creating}
    <form class="card card-pad create" onsubmit={create}>
      <label class="field">Name<input type="text" bind:value={name} placeholder="Webhooks v2" required /></label>
      {#if cand}
        {#if cand.repos.length > 1}
          <label class="field">
            Repository
            <select value={repo} onchange={(e) => changeRepo(e.currentTarget.value)}>
              {#each cand.repos as r}<option value={r}>{r}</option>{/each}
            </select>
          </label>
        {:else}
          <div class="small muted">Repository: <code>{repo}</code></div>
        {/if}
        <div class="grid2">
          <label class="field">
            Target branch
            <select bind:value={target}>
              {#each cand.branches.filter((b) => !b.startsWith("gauntlet/")) as b}<option value={b}>{b}</option>{/each}
            </select>
          </label>
          <label class="field">
            Merge pipeline
            <select bind:value={mergePipelineId}>
              {#each pipelines as p}<option value={p.id}>{p.name} ({p.id})</option>{/each}
            </select>
          </label>
        </div>
      {/if}
      <label class="field">Phases <span class="hint">comma-separated, in order; you can add more later</span><input type="text" bind:value={phases} /></label>
      <label class="check"><input type="checkbox" bind:checked={push} /> Push each merged phase upstream (a new branch if the target is protected)</label>
      <div class="row">
        <div class="grow"></div>
        <button class="btn primary" type="submit" disabled={busy || !name.trim() || !target}>Create</button>
      </div>
    </form>
  {/if}

  {#if list === null}
    <div class="empty"><div class="spinner" style="margin:auto"></div></div>
  {:else if !list.length && !creating}
    <div class="card empty"><p>No sequences yet.</p></div>
  {:else}
    <ul class="list card">
      {#each list as s (s.id)}
        <li>
          <a class="item" href="/sequences/{s.id}">
            <span class="dot {s.status === 'running' ? 'running' : s.status}"></span>
            <div class="grow main">
              <div class="title ellipsis">{s.name}</div>
              <div class="meta small muted">
                <span>→ <code>{s.target}</code></span>
                <span>· {merged(s)}/{s.phases.length} phases merged</span>
                {#if s.status === "running" || s.status === "blocked"}<span>· now: {s.phases[s.current]?.name}</span>{/if}
                <span>· {ago(s.updated)}</span>
              </div>
            </div>
            <span class="badge {s.status}">{s.status}</span>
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
    max-width: 780px;
  }
  .create {
    display: grid;
    gap: 12px;
    margin-bottom: 14px;
    max-width: 760px;
  }
  .grid2 {
    display: grid;
    grid-template-columns: 1fr 1fr;
    gap: 10px;
  }
  @media (max-width: 520px) {
    .grid2 {
      grid-template-columns: 1fr;
    }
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
