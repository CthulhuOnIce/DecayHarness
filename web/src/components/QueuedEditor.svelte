<script lang="ts">
  import type { PipelineStatus, PipelineSummary, Run } from "$core/types";
  import { onMount } from "svelte";
  import { api } from "../lib/api";
  import { models } from "../lib/models.svelte";
  import { attempt } from "../lib/toast.svelte";
  import Icon from "./Icon.svelte";
  import ModelPicker from "./ModelPicker.svelte";

  /** A queued run hasn't done anything yet: its pipeline, title, brief and model can still change. */
  let { run, status, onsaved }: { run: Run; status?: PipelineStatus; onsaved: () => void } = $props();

  let pipelines = $state<PipelineSummary[]>([]);
  let editing = $state(false);
  let busy = $state(false);
  let title = $state("");
  let issue = $state("");
  let model = $state<string | undefined>();
  let variant = $state<string | undefined>();

  onMount(() => {
    models.ensure();
    api.pipelines().then((p) => (pipelines = p), () => {});
  });

  function openEdit() {
    title = run.title;
    issue = run.issue;
    model = run.meta?.overrides?.model;
    variant = run.meta?.overrides?.variant;
    editing = true;
  }

  async function apply(patch: Parameters<typeof api.updateRun>[1], ok: string) {
    busy = true;
    const res = await attempt(() => api.updateRun(run.id, patch), ok);
    busy = false;
    if (res) {
      editing = false;
      onsaved();
    }
  }
  const name = $derived(pipelines.find((p) => p.id === run.pipelineId)?.name ?? run.pipelineName);
</script>

<div class="qe">
  <div class="row wrap line">
    <label class="pick">
      <span class="muted">Pipeline</span>
      <select value={run.pipelineId} disabled={busy} onchange={(e) => apply({ pipelineId: e.currentTarget.value }, "Switched pipeline.")}>
        {#if !pipelines.some((p) => p.id === run.pipelineId)}<option value={run.pipelineId}>{run.pipelineName} (deleted)</option>{/if}
        {#each pipelines as p}<option value={p.id} disabled={!p.valid}>{p.name}{p.valid ? "" : " (has errors)"}</option>{/each}
      </select>
    </label>
    {#if !editing}<button class="btn sm ghost" onclick={openEdit}><Icon name="edit" size={14} /> Edit title, brief, model</button>{/if}
  </div>

  {#if status === "changed"}
    <div class="note warn row wrap">
      <span class="grow"><b>{name}</b> has changed since this run was queued. It will run the version it was queued with unless you update it.</span>
      <button class="btn sm primary" disabled={busy} onclick={() => apply({}, "Updated to the current pipeline.")}>Use the current version</button>
    </div>
  {:else if status === "missing"}
    <div class="note warn">The <b>{run.pipelineName}</b> pipeline no longer exists. It will run the copy it was queued with; pick another pipeline to switch.</div>
  {:else if status === "invalid"}
    <div class="note warn">The <b>{name}</b> pipeline has errors now, so the run keeps the version it was queued with. Fix the pipeline, or pick another.</div>
  {/if}

  {#if editing}
    <div class="form">
      <label class="field">Title <input type="text" bind:value={title} maxlength="200" /></label>
      <label class="field">Brief <textarea rows="6" bind:value={issue}></textarea></label>
      <ModelPicker
        label="Model for this run"
        value={model}
        {variant}
        inheritLabel="Pipeline's models"
        inheritRef={null}
        onchange={(m, v) => ((model = m), (variant = v))}
      />
      <div class="row actions">
        <button class="btn ghost" onclick={() => (editing = false)}>Cancel</button>
        <div class="grow"></div>
        <button class="btn primary" disabled={busy || !title.trim()} onclick={() => apply({ title, brief: issue, model: model ?? null, variant: variant ?? null }, "Saved.")}>Save</button>
      </div>
    </div>
  {/if}
</div>

<style>
  .qe {
    display: grid;
    gap: 8px;
    margin-top: 8px;
  }
  .line {
    gap: 8px;
    align-items: center;
  }
  .pick {
    display: inline-flex;
    align-items: center;
    gap: 8px;
    flex: 1 1 260px;
    min-width: 0;
  }
  .pick select {
    width: auto;
    flex: 1;
    min-width: 0;
  }
  .note {
    padding: 8px 10px;
    border-radius: var(--radius-sm);
    background: var(--bg-sunk);
    gap: 8px;
    align-items: center;
  }
  .note.warn {
    background: var(--wait-soft);
    color: var(--wait);
  }
  .form {
    display: grid;
    gap: 10px;
    padding: 10px 12px;
    border: 1px solid var(--border);
    border-radius: var(--radius-sm);
    background: var(--surface);
  }
  .field {
    display: grid;
    gap: 4px;
    font-size: 0.82rem;
    font-weight: 600;
    color: var(--text-2);
  }
  .actions {
    gap: 8px;
  }
</style>
