<script lang="ts">
  import { contextLabel, priceLabel, searchModels } from "$core/models";
  import type { ModelOption } from "$core/types";
  import { onMount } from "svelte";
  import Icon from "../components/Icon.svelte";
  import ModelPicker from "../components/ModelPicker.svelte";
  import SourcesSettings from "../components/SourcesSettings.svelte";
  import ProvidersSettings from "../components/ProvidersSettings.svelte";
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

  let siteDraft = $state("");
  let siteNameDraft = $state("");
  let concDraft = $state<number | null>(3);
  let vocabOrigin = $state("");
  let testing = $state(false);
  $effect(() => {
    siteDraft = models.settings.decaynetUrl ?? "";
    siteNameDraft = models.settings.siteName ?? "";
    concDraft = models.settings.maxConcurrent ?? 3;
  });
  onMount(() => {
    api.vocabulary().then((v) => (vocabOrigin = v.origin), () => {});
  });
  async function saveSite(e: SubmitEvent) {
    e.preventDefault();
    await save({ decaynetUrl: siteDraft.trim() || null, siteName: siteNameDraft.trim() || null });
    await testSite();
  }
  async function testSite() {
    testing = true;
    try {
      const v = await api.vocabulary(true);
      vocabOrigin = v.origin;
      if (siteDraft.trim() && !v.origin.startsWith("http")) toasts.show("Couldn't read the site's vocabulary; using the built-in one.");
      else if (siteDraft.trim()) toasts.show(`Read the vocabulary of ${v.origin}: ${v.kinds.length} kinds, ${v.facts.length} facts, ${v.tags.length} tags.`);
    } catch (err) {
      toasts.error(err);
    }
    testing = false;
  }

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
    <h2>Decaynet site</h2>
    <p class="muted small">
      A live Decaynet site, used <b>read-only</b>: its vocabulary replaces the built-in one, agents can search its pages, read them and see what its map shows
      around a footprint (streets, neighbours, the district), link targets are checked against it, and runs can start from one of its pages. Nothing is ever written to it:
      finished articles are exported as a bundle for its Import › Pages.
    </p>
    <form class="grid" onsubmit={saveSite}>
      <label class="field">Address<input type="url" bind:value={siteDraft} placeholder="https://history.example.org" /></label>
      <label class="field">Site name in exported bundles<input type="text" bind:value={siteNameDraft} placeholder="Decaynet NWI" /></label>
      <div class="row">
        <span class="muted small grow">Vocabulary now: {vocabOrigin || "…"}</span>
        <button class="btn sm" type="button" disabled={testing} onclick={testSite}>Reload vocabulary</button>
        <button class="btn primary sm" type="submit">Save</button>
      </div>
    </form>
  </section>

  <SourcesSettings settings={models.settings} onsave={(patch) => save(patch)} />

  <section class="card card-pad block">
    <h2>Runs at once</h2>
    <p class="muted small">How many articles may be working at the same time. More wait, queued, and start on their own as slots free up. A run waiting on you (a question, an approval) doesn't hold a slot.</p>
    <form
      class="row"
      onsubmit={(e) => {
        e.preventDefault();
        void save({ maxConcurrent: concDraft });
      }}
    >
      <input type="number" min="1" max="50" step="1" bind:value={concDraft} style="max-width:100px" />
      <span class="muted small grow">runs</span>
      <button class="btn primary sm" type="submit">Save</button>
    </form>
  </section>

  <ProvidersSettings
    settings={models.settings}
    onsave={async (providers) => {
      await save({ providers });
      await models.load(true);
    }}
  />

  <section class="card card-pad block">
    <h2>Default model</h2>
    <p class="muted small">
      Used by every agent stage whose stage and pipeline don't name a model.{#if opencodeDefault}
        Without one, OpenCode picks its own default, currently <b>{opencodeDefault.name}</b> at {priceLabel(opencodeDefault)} per 1M tokens.{/if}
    </p>
    {#if !models.settings.defaultModel && opencodeDefault && (opencodeDefault.costOut ?? 0) >= 5}
      <div class="warnbox small"><Icon name="warn" size={14} /> OpenCode's default is a premium model. Pick a cheaper default unless you mean to use it for every agent.</div>
    {/if}
    <ModelPicker
      label="DecayHarness default"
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
      <h2>Models</h2>
      <p class="muted small">Everything the providers above and OpenCode can run, with prices per 1M tokens. Copy a model's id into YAML, or pick it in the editor.</p>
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
              {#if m.ref === models.settings.defaultModel}<span class="badge pass">default</span>{/if}
              {#if m.backend}<span class="badge">{m.backend === "native" ? "DecayHarness" : "OpenCode"}</span>{/if}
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
  .grid {
    display: grid;
    gap: 10px;
  }
  .field {
    display: grid;
    gap: 4px;
    font-size: 0.82rem;
    font-weight: 600;
    color: var(--text-2);
  }
  .field input {
    min-height: 40px;
    padding: 6px 10px;
    border: 1px solid var(--border-strong);
    border-radius: var(--radius-sm);
    background: var(--surface);
    color: var(--text);
    font-size: 16px;
  }
</style>
