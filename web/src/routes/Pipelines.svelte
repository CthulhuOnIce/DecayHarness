<script lang="ts">
  import type { PipelineSummary } from "$core/types";
  import { onMount } from "svelte";
  import Icon from "../components/Icon.svelte";
  import { api } from "../lib/api";
  import { ago } from "../lib/format";
  import { live } from "../lib/live.svelte";
  import { router } from "../lib/router.svelte";
  import { duplicatePipeline } from "../lib/pipelines";
  import { toasts } from "../lib/toast.svelte";

  async function duplicate(id: string) {
    try {
      const copy = await duplicatePipeline(id);
      if (copy) {
        toasts.show(`Duplicated as ${copy}.yaml`);
        router.go(`/pipelines/${encodeURIComponent(copy)}`);
      }
    } catch (err) {
      toasts.error(err);
    }
  }

  let list = $state<PipelineSummary[] | null>(null);
  let newId = $state("");
  let creating = $state(false);

  async function load() {
    try {
      list = await api.pipelines();
    } catch (err) {
      toasts.error(err);
      list = [];
    }
  }
  onMount(() => {
    void load();
    return live.subscribe((e) => {
      if (e.type === "pipelines") void load();
    });
  });

  const idOk = $derived(/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(newId) && !list?.some((p) => p.id === newId));

  function create(e: SubmitEvent) {
    e.preventDefault();
    if (idOk) router.go(`/pipelines/${encodeURIComponent(newId)}?new`);
  }
</script>

<div class="page">
  <div class="row head wrap">
    <h1 class="grow">Pipelines</h1>
    <button class="btn primary sm" onclick={() => (creating = !creating)}><Icon name="plus" size={14} /> New pipeline</button>
  </div>

  {#if creating}
    <form class="card card-pad create row wrap" onsubmit={create}>
      <label class="field grow">
        File name <span class="hint">saved as &lt;name&gt;.yaml</span>
        <input type="text" class="code" bind:value={newId} placeholder="security-review" />
      </label>
      <button class="btn primary" type="submit" disabled={!idOk}>Create</button>
    </form>
  {/if}

  {#if list === null}
    <div class="empty"><div class="spinner" style="margin:auto"></div></div>
  {:else if !list.length}
    <div class="card empty">No pipelines yet.</div>
  {:else}
    <div class="grid">
      {#each list as p (p.id)}
        <div class="card tile">
          <div class="row">
            <span class="ico"><Icon name="graph" size={18} /></span>
            <div class="grow">
              <a class="name stretch" href="/pipelines/{encodeURIComponent(p.id)}">{p.name}</a>
              <div class="small muted mono">{p.id}.yaml</div>
            </div>
            {#if p.valid}<span class="badge pass">valid</span>{:else}<span class="badge fail">{p.errors} errors</span>{/if}
          </div>
          {#if p.description}<p class="desc small">{p.description}</p>{/if}
          <div class="row small muted foot">
            <span class="when">{p.stages} stages · {p.bundled === "same" ? "built in" : p.bundled === "changed" ? "built in, changed here" : `edited ${ago(p.updated)}`}</span>
            <div class="grow"></div>
            <button class="btn sm ghost above" onclick={() => duplicate(p.id)} title="Duplicate this pipeline"><Icon name="copy" size={14} /> Duplicate</button>
            {#if p.valid}
              <a class="btn sm above" href="/new?pipeline={encodeURIComponent(p.id)}"><Icon name="play" size={14} /> Run</a>
            {/if}
          </div>
        </div>
      {/each}
    </div>
  {/if}
</div>

<style>
  .head {
    margin-bottom: 14px;
  }
  .create {
    margin-bottom: 14px;
    align-items: flex-end;
  }
  .grid {
    display: grid;
    grid-template-columns: repeat(auto-fill, minmax(min(100%, 340px), 1fr));
    gap: 12px;
  }
  .tile {
    display: grid;
    gap: 8px;
    padding: 14px 16px;
    color: var(--text);
  }
  .tile {
    position: relative;
  }
  .tile:hover {
    border-color: var(--border-strong);
  }
  .stretch {
    color: var(--text);
  }
  .stretch::after {
    content: "";
    position: absolute;
    inset: 0;
  }
  .above {
    position: relative;
    z-index: 1;
  }
  .ico {
    display: grid;
    place-items: center;
    width: 34px;
    height: 34px;
    border-radius: 9px;
    background: var(--accent-soft);
    color: var(--accent-text);
  }
  .name {
    font-weight: 700;
    display: block;
  }
  .desc {
    margin: 0;
    color: var(--text-2);
  }
  .foot {
    min-height: 28px;
    flex-wrap: wrap;
    gap: 6px;
  }
  .when {
    white-space: nowrap;
  }
</style>
