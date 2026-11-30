<script lang="ts">
  import { contextLabel, priceLabel, searchModels } from "$core/models";
  import type { ModelOption } from "$core/types";
  import { onMount } from "svelte";
  import Icon from "../components/Icon.svelte";
  import ModelPicker from "../components/ModelPicker.svelte";
  import { api } from "../lib/api";
  import { models } from "../lib/models.svelte";
  import { copyText } from "../lib/clipboard";
  import { attempt, toasts } from "../lib/toast.svelte";

  onMount(() => models.ensure());

  let query = $state("");
  let sort = $state<"provider" | "price">("price");
  let showDisabled = $state(false);
  // bind:value on a number input yields a number (or null when empty).
  let capDraft = $state<number | null>(null);
  $effect(() => {
    capDraft = models.settings.maxCostUsd ?? null;
  });

  const opencodeDefault = $derived(models.find(models.catalog?.opencodeDefault));
  const shown = $derived.by(() => {
    let list = searchModels(models.list, query).filter((m) => showDisabled || m.enabled);
    if (sort === "price") list = [...list].sort((a, b) => cost(a) - cost(b) || a.name.localeCompare(b.name));
    return list;
  });
  // Rough "typical agent turn" weighting: agents read far more than they write.
  const cost = (m: ModelOption) => (m.costIn ?? 1e9) * 0.8 + (m.costOut ?? 1e9) * 0.2;

  async function save(patch: Record<string, unknown>) {
    const next = await attempt(() => api.updateSettings({ ...models.settings, ...patch }), "Saved.");
    if (next) models.settings = next;
  }
</script>

<div class="page narrow">
  <h1>Settings</h1>

  <section class="card card-pad block">
    <h2>Default model</h2>
    <p class="muted small">
      Used by every agent stage whose stage and pipeline don't name a model. Without one, OpenCode picks
      {#if opencodeDefault}its own default, currently <b>{opencodeDefault.name}</b> at {priceLabel(opencodeDefault)} per 1M tokens{:else}its own default{/if}.
    </p>
    {#if !models.settings.defaultModel && opencodeDefault && (opencodeDefault.costOut ?? 0) >= 5}
      <div class="warnbox small"><Icon name="warn" size={14} /> OpenCode's default is a premium model. Pick a cheaper default unless you mean to use it for every agent.</div>
    {/if}
    <ModelPicker
      label="Gauntlet default"
      value={models.settings.defaultModel}
      variant={models.settings.defaultVariant}
      inheritLabel="None: use OpenCode's default"
      inheritRef={models.catalog?.opencodeDefault}
      onchange={(m, v) => save({ defaultModel: m ?? null, defaultVariant: v ?? null })}
    />
  </section>

  <section class="card card-pad block">
    <h2>Cost cap</h2>
    <p class="muted small">Stops a run the moment its spend reaches this amount, even mid-stage. Pipelines can set their own <code>limits.max_cost_usd</code>, which takes precedence.</p>
    <form
      class="row"
      onsubmit={(e) => {
        e.preventDefault();
        void save({ maxCostUsd: capDraft === null || Number.isNaN(Number(capDraft)) ? null : Number(capDraft) });
      }}
    >
      <span class="dollar">$</span>
      <input type="number" min="0" step="0.5" bind:value={capDraft} placeholder="no cap" style="max-width:140px" />
      <span class="muted small grow">per run</span>
      <button class="btn primary sm" type="submit">Save</button>
    </form>
  </section>

  <section class="card block">
    <div class="card-pad head">
      <h2>Models in OpenCode</h2>
      <p class="muted small">Everything OpenCode can run, with prices per 1M tokens. Copy a model's id into YAML, or pick it in the editor.</p>
      <div class="row wrap tools">
        <input type="search" bind:value={query} placeholder="Search, e.g. flash 1017" class="grow" />
        <select bind:value={sort} style="width:auto"><option value="price">Cheapest first</option><option value="provider">By provider</option></select>
        <label class="check small"><input type="checkbox" bind:checked={showDisabled} /> disabled</label>
        <button class="btn sm" onclick={() => models.load(true)} disabled={models.loading}>{models.loading ? "Loading…" : "Reload"}</button>
      </div>
      {#if models.catalog?.error}<div class="warnbox small"><Icon name="warn" size={14} /> {models.catalog.error}</div>{/if}
    </div>
    <ul class="mlist">
      {#each shown as m (m.ref)}
        <li class:off={!m.enabled}>
          <div class="grow mn">
            <div class="row wrap gap4">
              <b>{m.name}</b>
              {#if m.ref === models.catalog?.opencodeDefault}<span class="badge running">OpenCode default</span>{/if}
              {#if m.ref === models.settings.defaultModel}<span class="badge pass">Gauntlet default</span>{/if}
            </div>
            <button class="ref mono small" title="Copy" onclick={async () => toasts.show((await copyText(m.ref)) ? `Copied ${m.ref}` : "Couldn't copy")}>{m.ref}</button>
          </div>
          <div class="nums">
            <span class="mono small">{priceLabel(m)}</span>
            <span class="muted small">{m.providerName} · {contextLabel(m)}{m.variants.length ? ` · ${m.variants.join("/")}` : ""}</span>
          </div>
        </li>
      {:else}
        <li class="muted small">{models.loading ? "Loading…" : "No models match."}</li>
      {/each}
    </ul>
  </section>
</div>

<style>
  .narrow {
    max-width: 820px;
  }
  h1 {
    margin-bottom: 14px;
  }
  .block {
    margin-bottom: 14px;
    display: grid;
    gap: 10px;
  }
  .block p {
    margin: 0;
  }
  .head {
    display: grid;
    gap: 10px;
  }
  .tools {
    gap: 8px;
  }
  .warnbox {
    display: flex;
    gap: 6px;
    align-items: flex-start;
    padding: 8px 10px;
    border-radius: var(--radius-sm);
    background: var(--warn-soft);
    color: var(--warn);
  }
  .dollar {
    font-weight: 700;
    color: var(--text-2);
  }
  .mlist {
    list-style: none;
    margin: 0;
    padding: 0;
    border-top: 1px solid var(--border);
    max-height: 60vh;
    overflow-y: auto;
  }
  .mlist li {
    display: flex;
    gap: 12px;
    align-items: center;
    padding: 10px 16px;
    border-bottom: 1px solid var(--border);
  }
  .mlist li.off {
    opacity: 0.55;
  }
  .mn {
    min-width: 0;
  }
  .gap4 {
    gap: 6px;
  }
  .ref {
    border: 0;
    background: none;
    padding: 0;
    color: var(--text-3);
    cursor: copy;
    overflow-wrap: anywhere;
    text-align: left;
  }
  .nums {
    display: grid;
    justify-items: end;
    text-align: right;
  }
  @media (max-width: 560px) {
    .mlist li {
      flex-direction: column;
      align-items: flex-start;
      gap: 4px;
    }
    .nums {
      justify-items: start;
      text-align: left;
    }
  }
</style>
