<script lang="ts">
  /** Settings › Sources: where the subjects are, the keys some sources need, which sources are on, and a test of each. */
  import { SOURCE_KEYS, type SourceKey } from "$core/lookups";
  import type { Settings } from "$core/types";
  import { onMount } from "svelte";
  import { type LookupResult, type SourceStatus, api } from "../lib/api";
  import Icon from "./Icon.svelte";

  let { settings, onsave }: { settings: Settings; onsave: (patch: Record<string, unknown>) => Promise<void> } = $props();

  let sources = $state<SourceStatus[]>([]);
  let region = $state("");
  let keyDraft = $state<Record<SourceKey, string>>({ google: "", flickr: "", google_search: "", google_cx: "" });
  let testAt = $state("791 Broadway");
  let testWords = $state("Palace Theater");
  let results = $state<Record<string, LookupResult | "running">>({});

  $effect(() => {
    region = settings.region ?? "";
  });
  const load = async () => (sources = await api.sources().catch(() => sources));
  onMount(load);

  const keySet = (k: SourceKey) => settings.sourceKeys?.[k] === true || typeof settings.sourceKeys?.[k] === "string";

  async function saveKey(k: SourceKey, value: string) {
    await onsave({ sourceKeys: { ...Object.fromEntries((Object.keys(SOURCE_KEYS) as SourceKey[]).map((x) => [x, true])), [k]: value } });
    keyDraft[k] = "";
    await load();
  }
  async function toggle(id: string, on: boolean) {
    const off = new Set(settings.disabledSources ?? []);
    if (on) off.delete(id);
    else off.add(id);
    await onsave({ disabledSources: [...off] });
    await load();
  }
  async function test(s: SourceStatus) {
    results[s.id] = "running";
    const place = s.needs.includes("place");
    const body = place ? { source: s.id, address: testAt } : { source: s.id, q: testWords };
    try {
      results[s.id] = await api.lookup({ ...body, limit: 4 });
    } catch (err) {
      results[s.id] = { source: s.id, title: s.title, query: "", items: [], notes: [], error: err instanceof Error ? err.message : String(err), markdown: "", ms: 0 };
    }
  }
</script>

<section class="card card-pad block">
  <h2>Sources</h2>
  <p class="muted small">
    What lookup stages and agents (<code>decay_lookup</code>) can look things up in directly, without searching the web: aerial photos by year, Street View dates, photographs, newspapers,
    Wikipedia, Wikidata, historic surveys and parcel records. Results go through the shared cache and, when citable, into the library.
  </p>

  <form
    class="row gap"
    onsubmit={(e) => {
      e.preventDefault();
      void onsave({ region: region.trim() || null });
    }}
  >
    <label class="field grow">Where the subjects are <span class="hint">added to addresses that don't say (791 Broadway → 791 Broadway, Gary, Indiana), and ${"{region}"} in lookups</span>
      <input type="text" bind:value={region} placeholder="Gary, Indiana" />
    </label>
    <button class="btn primary sm" type="submit">Save</button>
  </form>

  <div class="keys">
    {#each Object.entries(SOURCE_KEYS) as [k, info] (k)}
      {@const key = k as SourceKey}
      <form
        class="row gap"
        onsubmit={(e) => {
          e.preventDefault();
          if (keyDraft[key].trim()) void saveKey(key, keyDraft[key].trim());
        }}
      >
        <label class="field grow">
          {info.title}
          {#if keySet(key)}<span class="badge succeeded">set</span>{:else}<span class="badge">not set</span>{/if}
          <span class="hint">{info.help} Kept on this server; never shown again or sent to agents.</span>
          <input type="password" autocomplete="off" bind:value={keyDraft[key]} placeholder={keySet(key) ? "Enter a new key to replace it" : "Paste the key"} />
        </label>
        <button class="btn primary sm" type="submit" disabled={!keyDraft[key].trim()}>Save</button>
        {#if keySet(key)}<button class="btn ghost sm danger" type="button" onclick={() => saveKey(key, "")}>Remove</button>{/if}
      </form>
    {/each}
  </div>

  <div class="row gap wrap testbar">
    <label class="small">Test at <input type="text" bind:value={testAt} /></label>
    <label class="small">Test words <input type="text" bind:value={testWords} /></label>
  </div>

  <ul class="sources">
    {#each sources as s (s.id)}
      {@const r = results[s.id]}
      <li class:off={!s.enabled}>
        <div class="row gap">
          <label class="switch" title={s.enabled ? "On" : "Off"}><input type="checkbox" checked={s.enabled} onchange={(e) => toggle(s.id, e.currentTarget.checked)} /></label>
          <div class="grow">
            <b>{s.title}</b>
            <span class="small muted">· <code>{s.id}</code>{s.coverage ? ` · ${s.coverage}` : ""}</span>
            {#if s.key}<span class="badge {s.keySet ? 'succeeded' : 'paused'}">{s.keySet ? "key set" : `needs: ${[s.key, ...(s.alsoNeeds ?? [])].map((k) => SOURCE_KEYS[k].title).join(", ")}`}</span>{/if}
            <div class="small muted">{s.description}</div>
            <div class="small muted">{s.license}</div>
          </div>
          <button class="btn sm" disabled={r === "running" || !s.enabled} onclick={() => test(s)}>
            {#if r === "running"}<span class="spinner"></span>{:else}<Icon name="search" size={14} />{/if} Test
          </button>
        </div>
        {#if r && r !== "running"}
          <div class="result small">
            {#if r.error}
              <span class="err-text">{r.refused ? "Can't: " : "Failed: "}{r.error}</span>
            {:else}
              <span class="muted">{r.query} · {r.items.length} result{r.items.length === 1 ? "" : "s"} · {(r.ms / 1000).toFixed(1)} s</span>
              <ul>
                {#each r.items.slice(0, 4) as it, i (i)}
                  <li>
                    {#if it.image}<a href={it.image} target="_blank" rel="noopener"><img src={it.image} alt="" loading="lazy" /></a>{/if}
                    {#if it.url}<a href={it.url} target="_blank" rel="noopener">{it.title}</a>{:else}{it.title}{/if}
                    {#if it.date}<span class="muted"> · {it.date}</span>{/if}
                  </li>
                {/each}
              </ul>
              {#each r.notes as n (n)}<div class="muted">{n}</div>{/each}
            {/if}
          </div>
        {/if}
      </li>
    {/each}
  </ul>
</section>

<style>
  .gap {
    gap: 8px;
    align-items: flex-end;
  }
  .keys {
    display: grid;
    gap: 10px;
    margin: 12px 0;
  }
  .field {
    display: grid;
    gap: 4px;
    font-size: 0.82rem;
    font-weight: 600;
    color: var(--text-2);
  }
  .field :global(.badge) {
    justify-self: start;
  }
  .hint {
    font-weight: 400;
    color: var(--text-3);
  }
  .field input,
  .testbar input {
    min-height: 34px;
    padding: 4px 8px;
    border: 1px solid var(--border-strong);
    border-radius: var(--radius-sm);
    background: var(--surface);
    color: var(--text);
  }
  .testbar {
    margin: 4px 0 8px;
  }
  .testbar input {
    margin-left: 4px;
    width: 180px;
  }
  .sources {
    list-style: none;
    margin: 0;
    padding: 0;
  }
  .sources > li {
    padding: 10px 0;
    border-top: 1px solid var(--border);
  }
  .sources > li.off b {
    color: var(--text-3);
  }
  .sources .badge {
    margin-left: 6px;
  }
  .result {
    margin: 6px 0 0 34px;
  }
  .result ul {
    list-style: none;
    padding: 0;
    margin: 4px 0;
    display: grid;
    gap: 4px;
  }
  .result img {
    width: 56px;
    height: 56px;
    object-fit: cover;
    border-radius: 4px;
    vertical-align: middle;
    margin-right: 6px;
  }
  .switch input {
    width: 18px;
    height: 18px;
  }
  .err-text {
    color: var(--fail);
  }
</style>
