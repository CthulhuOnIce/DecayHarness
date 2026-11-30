<script lang="ts">
  import type { MergeCandidates, PipelineSummary } from "$core/types";
  import { onMount } from "svelte";
  import Icon from "../components/Icon.svelte";
  import ModelPicker from "../components/ModelPicker.svelte";
  import { api } from "../lib/api";
  import { ago } from "../lib/format";
  import { models } from "../lib/models.svelte";
  import { router } from "../lib/router.svelte";
  import { toasts } from "../lib/toast.svelte";

  let { preselect = [] }: { preselect?: string[] } = $props();

  let cand = $state<MergeCandidates | null>(null);
  let repo = $state("");
  let target = $state("");
  /** Branches in the order they will be merged. */
  let chosen = $state<string[]>([]);
  let pipelines = $state<PipelineSummary[]>([]);
  let pipelineId = $state("merge");
  let push = $state(false);
  let model = $state<string | undefined>();
  let variant = $state<string | undefined>();
  let showOther = $state(false);
  let busy = $state(false);

  async function load(r?: string) {
    try {
      // Opened from a run's Merge button: start in that run's repository.
      cand = await api.mergeCandidates(r, r ? undefined : preselect[0]);
      repo = cand.repo;
      target = cand.current && cand.branches.includes(cand.current) ? cand.current : (cand.branches[0] ?? "");
      const pre = cand.runs.filter((x) => preselect.includes(x.id)).map((x) => x.branch);
      chosen = pre;
    } catch (err) {
      toasts.error(err);
    }
  }
  onMount(() => {
    models.ensure();
    void load();
    api.pipelines().then((p) => {
      pipelines = p;
      if (!p.some((x) => x.id === "merge")) pipelineId = p[0]?.id ?? "";
    }, () => {});
  });

  const runBranches = $derived(new Set(cand?.runs.map((r) => r.branch) ?? []));
  const others = $derived((cand?.branches ?? []).filter((b) => !runBranches.has(b) && b !== target && !b.startsWith("gauntlet/merge-")));

  function toggle(branch: string, on: boolean) {
    chosen = on ? [...chosen.filter((b) => b !== branch), branch] : chosen.filter((b) => b !== branch);
  }
  function move(branch: string, dir: -1 | 1) {
    const i = chosen.indexOf(branch);
    const j = i + dir;
    if (i < 0 || j < 0 || j >= chosen.length) return;
    const next = [...chosen];
    [next[i], next[j]] = [next[j]!, next[i]!];
    chosen = next;
  }

  async function start(e: SubmitEvent) {
    e.preventDefault();
    busy = true;
    try {
      const runOf = new Map(cand?.runs.map((r) => [r.branch, r.id]));
      const run = await api.createMergeRun({
        repo,
        target,
        branches: chosen.filter((b) => b !== target).map((b) => ({ branch: b, runId: runOf.get(b) ?? null })),
        pipelineId,
        push: push ? "upstream" : "off",
        model,
        variant,
      });
      router.go(`/runs/${run.id}`);
    } catch (err) {
      toasts.error(err);
    } finally {
      busy = false;
    }
  }
  const titleOf = (b: string) => cand?.runs.find((r) => r.branch === b)?.title ?? b;
</script>

<div class="page narrow">
  <a class="back small" href="/merges"><Icon name="back" size={14} /> Merges</a>
  <h1>New merge</h1>
  <p class="muted lead">Pick the runs to combine. Gauntlet starts a merge run: your merge pipeline works in the repository itself, merging the branches into the target in the order shown.</p>

  {#if !cand}
    <div class="empty"><div class="spinner" style="margin:auto"></div></div>
  {:else}
    <form class="card card-pad form" onsubmit={start}>
      {#if cand.repos.length > 1}
        <label class="field">
          Repository
          <select value={repo} onchange={(e) => load(e.currentTarget.value)}>
            {#each cand.repos as r}<option value={r}>{r}</option>{/each}
          </select>
        </label>
      {:else}
        <div class="small muted">Repository: <code>{repo}</code></div>
      {/if}

      <label class="field">
        Merge into
        <select bind:value={target}>
          {#each cand.branches.filter((b) => !b.startsWith("gauntlet/merge-")) as b}<option value={b}>{b}{b === cand.current ? " (checked out)" : ""}</option>{/each}
        </select>
      </label>

      <fieldset class="pick">
        <legend>Runs</legend>
        {#if !cand.runs.length}<p class="small muted">No runs with branches in this repository yet.</p>{/if}
        {#each cand.runs as r (r.id)}
          <label class="opt" class:on={chosen.includes(r.branch)}>
            <input type="checkbox" checked={chosen.includes(r.branch)} onchange={(e) => toggle(r.branch, e.currentTarget.checked)} disabled={r.branch === target} />
            <span class="grow names">
              <b class="ellipsis">{r.title}</b>
              <span class="mono small muted ellipsis">{r.branch}</span>
            </span>
            <span class="badge {r.status}">{r.status}</span>
            <span class="small muted when">{ago(r.updated)}</span>
          </label>
        {/each}
        {#if others.length}
          <button type="button" class="btn ghost sm" onclick={() => (showOther = !showOther)}>{showOther ? "Hide" : "Show"} other branches ({others.length})</button>
          {#if showOther}
            {#each others as b}
              <label class="opt" class:on={chosen.includes(b)}>
                <input type="checkbox" checked={chosen.includes(b)} onchange={(e) => toggle(b, e.currentTarget.checked)} />
                <span class="grow mono small ellipsis">{b}</span>
              </label>
            {/each}
          {/if}
        {/if}
      </fieldset>

      {#if chosen.length}
        <div class="order">
          <div class="small muted">Merge order</div>
          <ol>
            {#each chosen as b, i (b)}
              <li>
                <span class="grow ellipsis"><b>{titleOf(b)}</b> <span class="mono small muted">{b}</span></span>
                <button type="button" class="btn ghost sm" onclick={() => move(b, -1)} disabled={i === 0} aria-label="Earlier">↑</button>
                <button type="button" class="btn ghost sm" onclick={() => move(b, 1)} disabled={i === chosen.length - 1} aria-label="Later">↓</button>
              </li>
            {/each}
          </ol>
        </div>
      {/if}

      <div class="agent">
        <label class="field">
          Merge pipeline
          <select bind:value={pipelineId}>
            {#each pipelines as p}<option value={p.id} disabled={!p.valid}>{p.name} ({p.id})</option>{/each}
          </select>
          <span class="hint">Runs in your repository on <code>{target}</code>: its agents merge the branches, resolve conflicts and check the result. Gauntlet verifies every branch got merged.</span>
        </label>
        <label class="check"><input type="checkbox" bind:checked={push} /> Push <code>{target}</code> upstream when the merge succeeds (pushes a new branch instead if the remote rejects it, e.g. protected)</label>
        <ModelPicker
          label="Model for the merge agents"
          value={model}
          {variant}
          inheritLabel={models.settings.defaultModel ? "Gauntlet default" : "OpenCode's default"}
          inheritRef={models.fallback().ref}
          onchange={(m, v) => ((model = m), (variant = v))}
        />
      </div>

      <div class="row actions">
        <a class="btn ghost" href="/merges">Cancel</a>
        <div class="grow"></div>
        <button class="btn primary" type="submit" disabled={busy || !target || !chosen.filter((b) => b !== target).length}>
          {#if busy}<span class="spinner"></span>{:else}<Icon name="branch" size={16} />{/if}
          Merge {chosen.length || ""} branch{chosen.length === 1 ? "" : "es"}
        </button>
      </div>
    </form>
  {/if}
</div>

<style>
  .narrow {
    max-width: 760px;
  }
  .back {
    display: inline-flex;
    align-items: center;
    gap: 4px;
    margin-bottom: 8px;
  }
  .lead {
    margin: 6px 0 16px;
  }
  .form {
    display: grid;
    gap: 16px;
  }
  .pick {
    border: 0;
    padding: 0;
    margin: 0;
    display: grid;
    gap: 6px;
  }
  .pick legend {
    font-size: 0.82rem;
    font-weight: 600;
    color: var(--text-2);
    margin-bottom: 6px;
  }
  .opt {
    display: flex;
    align-items: center;
    gap: 10px;
    padding: 8px 10px;
    border: 1px solid var(--border);
    border-radius: var(--radius-sm);
    cursor: pointer;
    min-height: 48px;
  }
  .opt.on {
    border-color: var(--accent);
    background: var(--accent-soft);
  }
  .names {
    display: grid;
    min-width: 0;
  }
  .when {
    white-space: nowrap;
  }
  .order ol {
    margin: 6px 0 0;
    padding-left: 1.4em;
    display: grid;
    gap: 2px;
  }
  .order li > span {
    display: inline-block;
    max-width: calc(100% - 80px);
    vertical-align: middle;
  }
  .agent {
    display: grid;
    gap: 6px;
    padding-top: 12px;
    border-top: 1px solid var(--border);
  }
  @media (max-width: 560px) {
    .when {
      display: none;
    }
  }
</style>
