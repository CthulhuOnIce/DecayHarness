<script lang="ts">
  import type { PipelineSummary, Run, SequenceDetail } from "$core/types";
  import { onDestroy, onMount } from "svelte";
  import Icon from "../components/Icon.svelte";
  import { api } from "../lib/api";
  import { ago, usd } from "../lib/format";
  import { live } from "../lib/live.svelte";
  import { router } from "../lib/router.svelte";
  import { attempt, toasts } from "../lib/toast.svelte";

  let { id }: { id: string } = $props();
  let d = $state<SequenceDetail | null>(null);
  let notFound = $state(false);
  let busy = $state(false);
  let pipelines = $state<PipelineSummary[]>([]);
  let reloadTimer: ReturnType<typeof setTimeout> | null = null;

  async function load() {
    try {
      d = await api.sequence(id);
    } catch (err) {
      if (/not found/i.test(String(err))) notFound = true;
      else toasts.error(err);
    }
  }
  onMount(() => {
    void load();
    api.pipelines().then((p) => (pipelines = p), () => {});
  });
  const off = live.subscribe((e) => {
    if (!d) return;
    if (e.type === "sequence" && e.sequence.id === id) d.sequence = e.sequence;
    else if (e.type === "run" && e.run.sequenceId === id) {
      const i = d.runs.findIndex((r) => r.id === e.run.id);
      if (i >= 0) d.runs[i] = e.run;
      else {
        if (reloadTimer) clearTimeout(reloadTimer);
        reloadTimer = setTimeout(load, 200);
      }
    }
  });
  const offRe = live.onReconnect(load);
  onDestroy(() => {
    off();
    offRe();
  });

  const s = $derived(d?.sequence);
  const workRuns = (phase: number) => (d?.runs ?? []).filter((r) => r.kind === "run" && r.phase === phase).sort((a, b) => a.created - b.created);
  const mergeRuns = (phase: number) => (d?.runs ?? []).filter((r) => r.kind === "merge" && r.phase === phase).sort((a, b) => b.created - a.created);
  const cost = $derived((d?.runs ?? []).reduce((n, r) => n + r.costUsd, 0));
  const finished = $derived(s?.status === "done" || s?.status === "cancelled");

  async function act(fn: () => Promise<unknown>, ok?: string) {
    busy = true;
    const r = await attempt(fn, ok);
    busy = false;
    if (r !== undefined) await load();
    return r;
  }

  const stale = $derived(Object.entries(d?.pipelineStatus ?? {}).filter(([, v]) => v === "changed").map(([k]) => k));
  async function refreshAll() {
    const r = await act(() => api.refreshSequence(id));
    if (r && (r as Awaited<ReturnType<typeof api.refreshSequence>>).failed.length) {
      const f = (r as Awaited<ReturnType<typeof api.refreshSequence>>).failed;
      toasts.error(`${f.length} couldn't be updated: ${f.map((x) => `${x.title} (${x.error})`).join("; ")}`);
    }
  }

  async function rename(i: number, current: string) {
    const name = prompt("Phase name:", current);
    if (name && name !== current) await act(() => api.renamePhase(id, i, name));
  }
  async function addPhase() {
    const name = prompt("Name for the new phase:", `Phase ${(s?.phases.length ?? 0) + 1}`);
    if (name) await act(() => api.addPhase(id, name));
  }
  async function remove() {
    if (!confirm("Delete this sequence? Its runs are kept (they just leave the sequence).")) return;
    if (await act(() => api.deleteSequence(id), "Sequence deleted.")) router.go("/sequences");
  }
  const canEditPhase = (status: string) => status === "pending";
  const badgeOf = (r: Run) => (r.status === "running" ? "running" : r.status);
</script>

{#if notFound}
  <div class="page empty"><h1>Sequence not found</h1><p><a href="/sequences">Back to sequences</a></p></div>
{:else if !d || !s}
  <div class="page empty"><div class="spinner" style="margin:auto"></div></div>
{:else}
  <div class="page wide-ish">
    <a class="back small" href="/sequences"><Icon name="back" size={14} /> Sequences</a>
    <header class="head">
      <div class="row wrap">
        <h1 class="grow">{s.name}</h1>
        {#if s.status === "draft" || s.status === "paused"}
          <button class="btn primary sm" disabled={busy} onclick={() => act(() => api.sequenceAction(id, "start"), s!.status === "draft" ? "Sequence started." : "Resumed.")}>
            <Icon name="play" size={14} /> {s.status === "draft" ? "Start" : "Resume"}
          </button>
        {/if}
        {#if s.status === "running" || s.status === "blocked"}
          <button class="btn sm" disabled={busy} onclick={() => act(() => api.sequenceAction(id, "pause"), "Paused: no further phases will start.")}><Icon name="pause" size={14} /> Pause</button>
        {/if}
        {#if s.status !== "done" && s.status !== "cancelled"}
          <button class="btn sm danger" disabled={busy} aria-label="Cancel sequence" title="Cancel sequence" onclick={() => confirm("Cancel the sequence and every unfinished run in it?") && act(() => api.sequenceAction(id, "cancel"), "Cancelled.")}><Icon name="stop" size={14} /></button>
        {/if}
        {#if s.status !== "running"}
          <button class="btn sm ghost danger" onclick={remove} title="Delete sequence" aria-label="Delete sequence"><Icon name="trash" size={14} /></button>
        {/if}
      </div>
      {#if stale.length}
        <div class="stale small row wrap">
          <Icon name="warn" size={14} />
          <span class="grow">
            {stale.length} queued run{stale.length === 1 ? "'s pipeline has" : "s' pipelines have"} changed since {stale.length === 1 ? "it was" : "they were"} queued. They'll run
            the version they were queued with unless you update them.
          </span>
          <button class="btn sm primary" disabled={busy} onclick={refreshAll}>Update {stale.length === 1 ? "it" : `all ${stale.length}`}</button>
        </div>
      {/if}
      <div class="meta row wrap small">
        <span class="badge {s.status}"><span class="dot {s.status === 'running' ? 'running' : s.status}"></span>{s.status}</span>
        <span class="muted">into <code>{s.target}</code></span>
        <span class="muted mono ellipsis repo" title={s.repo}>{s.repo}</span>
        <label class="inline">
          merge with
          <select value={s.mergePipelineId} disabled={finished} onchange={(e) => act(() => api.updateSequence(id, { mergePipelineId: e.currentTarget.value }))}>
            {#each pipelines as p}<option value={p.id}>{p.name}</option>{/each}
          </select>
        </label>
        <label class="check small"><input type="checkbox" checked={s.push === "upstream"} disabled={finished} onchange={(e) => act(() => api.updateSequence(id, { push: e.currentTarget.checked ? "upstream" : "off" }))} /> push upstream</label>
        {#if cost}<span class="muted">{usd(cost)}</span>{/if}
      </div>
      {#if s.status === "draft"}
        <p class="small muted hint">Add runs to the phases, then Start. Runs stay queued (no worktree) until their phase starts.</p>
      {/if}
    </header>

    <div class="board">
      {#each s.phases as p, i (i)}
        {@const runs = workRuns(i)}
        {@const merges = mergeRuns(i)}
        <section class="phase card {p.status}" class:current={i === s.current && (s.status === "running" || s.status === "blocked")}>
          <header class="ph">
            <span class="num">{i + 1}</span>
            <button class="name" onclick={() => rename(i, p.name)} title="Rename">{p.name}</button>
            <span class="grow"></span>
            <span class="badge {p.status}">{p.status}</span>
          </header>

          {#if p.note}
            <div class="note small" class:bad={p.status === "blocked" || s.status === "blocked"}><Icon name={s.status === "blocked" && i === s.current ? "warn" : "info"} size={14} /> {p.note}</div>
          {/if}

          <ul class="runs">
            {#each runs as r (r.id)}
              {@const excluded = p.excluded.includes(r.id)}
              <li class:excluded>
                <span class="dot {badgeOf(r)}"></span>
                <div class="grow rn">
                  <a href="/runs/{r.id}" class="ellipsis">{r.title}</a>
                  <span class="small muted">{r.pipelineName}{excluded ? " · left out" : ""}{r.costUsd ? ` · ${usd(r.costUsd)}` : ""}</span>
                </div>
                {#if d?.pipelineStatus?.[r.id] === "changed"}<span class="badge pending" title="Its pipeline changed since it was queued">pipeline changed</span>{/if}
                <span class="badge {badgeOf(r)}">{r.status}</span>
                {#if r.status === "queued" && canEditPhase(p.status) && s.phases.length > 1}
                  <select class="move" aria-label="Move to phase" value={i} onchange={(e) => act(() => api.moveSequenceRun(id, r.id, Number(e.currentTarget.value)))}>
                    {#each s.phases as q, j}{#if q.status === "pending"}<option value={j}>→ {q.name}</option>{/if}{/each}
                  </select>
                {/if}
                {#if (r.status === "failed" || r.status === "cancelled") && !excluded && i === s.current}
                  <div class="fix row">
                    <button class="btn sm" disabled={busy} onclick={() => act(() => api.rerunSequenceRun(id, r.id), "Re-running.")}>Re-run</button>
                    <button class="btn sm ghost" disabled={busy} onclick={() => act(() => api.skipSequenceRun(id, r.id), "Left out of this phase.")}>Skip</button>
                  </div>
                {/if}
              </li>
            {:else}
              <li class="small muted empty-ph">No runs yet.</li>
            {/each}
          </ul>

          {#if p.status === "pending" || p.status === "running"}
            <a class="btn sm ghost add" href="/new?sequence={id}&phase={i}"><Icon name="plus" size={14} /> Add run</a>
          {/if}

          {#if merges.length}
            <div class="merge">
              <div class="small muted label">Merge into {s.target}</div>
              {#each merges as m, k (m.id)}
                <a class="mrow" class:old={k > 0} href="/runs/{m.id}">
                  <Icon name="branch" size={14} />
                  <span class="grow ellipsis">{m.title}</span>
                  <span class="badge {badgeOf(m)}">{m.status}</span>
                </a>
              {/each}
            </div>
          {/if}
          {#if s.status === "blocked" && i === s.current && p.mergeRunId}
            <div class="row wrap fix">
              <button class="btn sm" disabled={busy} onclick={() => act(() => api.sequenceAction(id, "retry-merge"), "Retrying the merge.")}>Retry merge</button>
              <button class="btn sm ghost" disabled={busy} onclick={() => confirm(`Mark "${p.name}" as merged? Only do this if you merged it into ${s!.target} yourself.`) && act(() => api.sequenceAction(id, "mark-merged"), "Marked merged; next phase starting.")}>I merged it myself</button>
            </div>
          {/if}
          {#if canEditPhase(p.status) && !runs.length && s.phases.length > 1}
            <button class="btn sm ghost danger rm" onclick={() => act(() => api.removePhase(id, i))}>Remove phase</button>
          {/if}
        </section>
        {#if i < s.phases.length - 1}<div class="arrow" aria-hidden="true"><Icon name="chevron" size={18} /></div>{/if}
      {/each}
      {#if s.status !== "done" && s.status !== "cancelled"}
        <button class="addphase" onclick={addPhase}><Icon name="plus" size={16} /> Add phase</button>
      {/if}
    </div>
    <p class="small muted foot">Updated {ago(s.updated)}. Each phase's runs branch from <code>{s.target}</code> when the phase starts.</p>
  </div>
{/if}

<style>
  .wide-ish {
    max-width: 1400px;
  }
  .back {
    display: inline-flex;
    align-items: center;
    gap: 4px;
    margin-bottom: 6px;
  }
  .head {
    display: grid;
    gap: 8px;
    margin-bottom: 14px;
  }
  .meta {
    gap: 10px;
  }
  .repo {
    max-width: 320px;
  }
  .inline {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    color: var(--text-3);
  }
  .inline select {
    width: auto;
    min-height: 28px;
    padding: 2px 6px;
    font-size: 0.82rem;
  }
  .hint {
    margin: 0;
  }
  .board {
    display: flex;
    align-items: flex-start;
    gap: 6px;
    overflow-x: auto;
    padding-bottom: 12px;
  }
  .phase {
    flex: 0 0 300px;
    display: grid;
    grid-template-columns: minmax(0, 1fr);
    gap: 10px;
    padding: 12px;
  }
  .phase.current {
    border-color: var(--info);
    box-shadow: 0 0 0 3px color-mix(in srgb, var(--info) 15%, transparent);
  }
  .phase.blocked {
    border-color: var(--wait);
  }
  .phase.merged {
    background: color-mix(in srgb, var(--accent-soft) 40%, var(--surface));
  }
  .ph {
    display: flex;
    align-items: center;
    gap: 8px;
  }
  .num {
    display: grid;
    place-items: center;
    width: 24px;
    height: 24px;
    border-radius: 50%;
    background: var(--bg-sunk);
    font: 700 0.75rem var(--sans);
    color: var(--text-2);
    flex: none;
  }
  .name {
    border: 0;
    background: none;
    padding: 0;
    font: 700 0.95rem var(--sans);
    color: var(--text);
    cursor: text;
    text-align: left;
  }
  .note {
    display: flex;
    gap: 6px;
    align-items: flex-start;
    padding: 6px 8px;
    border-radius: var(--radius-sm);
    background: var(--bg-sunk);
    color: var(--text-2);
  }
  .note.bad {
    background: var(--wait-soft);
    color: var(--wait);
  }
  .runs {
    list-style: none;
    margin: 0;
    padding: 0;
    display: grid;
    gap: 6px;
  }
  .runs li {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 8px;
    padding: 8px;
    border: 1px solid var(--border);
    border-radius: var(--radius-sm);
    background: var(--surface);
  }
  .runs li.excluded {
    opacity: 0.55;
  }
  .rn {
    display: grid;
    min-width: 0;
  }
  .rn a {
    font-weight: 600;
    color: var(--text);
  }
  /* The whole row opens the run; controls in it sit above the link. */
  .runs li {
    position: relative;
  }
  .rn a::after {
    content: "";
    position: absolute;
    inset: 0;
  }
  .move,
  .fix {
    position: relative;
    z-index: 1;
  }
  .move {
    width: auto;
    min-height: 28px;
    padding: 2px 6px;
    font-size: 0.8rem;
  }
  .fix {
    width: 100%;
    gap: 6px;
  }
  .empty-ph {
    border-style: dashed !important;
    justify-content: center;
  }
  .add {
    justify-self: start;
  }
  .merge {
    display: grid;
    grid-template-columns: minmax(0, 1fr);
    gap: 4px;
    padding-top: 8px;
    border-top: 1px solid var(--border);
  }
  .label {
    text-transform: uppercase;
    letter-spacing: 0.05em;
    font-size: 0.7rem;
  }
  .mrow {
    min-width: 0;
    display: flex;
    align-items: center;
    gap: 6px;
    color: var(--text);
    font-size: 0.86rem;
    min-height: 32px;
  }
  .mrow.old {
    opacity: 0.6;
  }
  .rm {
    justify-self: start;
  }
  .arrow {
    align-self: center;
    color: var(--text-3);
    flex: none;
  }
  .addphase {
    flex: 0 0 140px;
    min-height: 120px;
    border: 2px dashed var(--border-strong);
    border-radius: var(--radius);
    background: none;
    color: var(--text-3);
    font: 600 0.9rem var(--sans);
    cursor: pointer;
    display: grid;
    place-items: center;
    gap: 4px;
  }
  .foot {
    margin-top: 6px;
  }
  @media (pointer: coarse) {
    .move,
    .inline select {
      min-height: 36px;
    }
    .name {
      padding: 6px 0;
    }
  }
  @media (max-width: 760px) {
    .board {
      flex-direction: column;
      align-items: stretch;
      overflow-x: visible;
    }
    .phase,
    .addphase {
      flex: none;
    }
    .arrow {
      transform: rotate(90deg);
    }
    .addphase {
      min-height: 56px;
    }
  }
  .stale {
    gap: 8px;
    align-items: center;
    padding: 8px 12px;
    border-radius: var(--radius-sm);
    background: var(--wait-soft);
    color: var(--wait);
  }
  .badge.pending {
    background: var(--wait-soft);
    color: var(--wait);
  }
</style>
