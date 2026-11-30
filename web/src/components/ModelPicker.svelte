<script lang="ts">
  /** Searchable model picker fed by OpenCode's catalog, with prices inline. */
  import { contextLabel, priceLabel, searchModels } from "$core/models";
  import type { ModelOption } from "$core/types";
  import { onDestroy, onMount, tick } from "svelte";
  import { models } from "../lib/models.svelte";
  import Icon from "./Icon.svelte";

  let {
    value,
    variant,
    onchange,
    inheritLabel = "OpenCode default",
    inheritRef = null,
    allowClear = true,
    label = "Model",
  }: {
    value: string | undefined;
    variant?: string;
    onchange: (model: string | undefined, variant: string | undefined) => void;
    /** What "default" means here, e.g. "Pipeline default". */
    inheritLabel?: string;
    /** The model the default resolves to, shown with its price. */
    inheritRef?: string | null;
    allowClear?: boolean;
    label?: string;
  } = $props();

  let open = $state(false);
  let query = $state("");
  let active = $state(0);
  let root: HTMLDivElement;
  let input: HTMLInputElement | undefined = $state();
  let listEl: HTMLUListElement | undefined = $state();

  onMount(() => models.ensure());

  const selected = $derived(models.find(value));
  const inherited = $derived(models.find(inheritRef));
  const results = $derived(searchModels(models.list, query).slice(0, 200));
  type Row = { kind: "clear" } | { kind: "model"; m: ModelOption };
  const rows = $derived<Row[]>([...(allowClear && !query ? [{ kind: "clear" as const }] : []), ...results.map((m) => ({ kind: "model" as const, m }))]);

  async function show() {
    open = true;
    query = "";
    active = Math.max(0, rows.findIndex((r) => r.kind === "model" && r.m.ref === value));
    await tick();
    input?.focus();
    listEl?.querySelector('[aria-selected="true"]')?.scrollIntoView({ block: "nearest" });
  }

  function pick(r: Row) {
    open = false;
    if (r.kind === "clear") onchange(undefined, undefined);
    else onchange(r.m.ref, r.m.variants.includes(variant ?? "") ? variant : undefined);
  }

  function key(e: KeyboardEvent) {
    if (e.key === "ArrowDown") (e.preventDefault(), (active = Math.min(active + 1, rows.length - 1)));
    else if (e.key === "ArrowUp") (e.preventDefault(), (active = Math.max(active - 1, 0)));
    else if (e.key === "Enter") {
      e.preventDefault();
      if (rows[active]) pick(rows[active]);
    } else if (e.key === "Escape") open = false;
    else return;
    void tick().then(() => listEl?.querySelector('[aria-selected="true"]')?.scrollIntoView({ block: "nearest" }));
  }

  const outside = (e: PointerEvent) => {
    if (open && root && !root.contains(e.target as Node)) open = false;
  };
  onMount(() => document.addEventListener("pointerdown", outside));
  onDestroy(() => document.removeEventListener("pointerdown", outside));

  $effect(() => {
    query;
    active = 0;
  });
</script>

<div class="picker" bind:this={root}>
  <span class="lbl">{label}</span>
  <button type="button" class="field-btn" class:unknown={value && !selected && models.list.length} onclick={() => (open ? (open = false) : show())} aria-haspopup="listbox" aria-expanded={open}>
    {#if value}
      <span class="grow names">
        <span class="name ellipsis">{selected?.name ?? value}</span>
        <span class="sub mono ellipsis">{value}{variant ? ` · ${variant}` : ""}</span>
      </span>
      {#if selected}<span class="price">{priceLabel(selected)}</span>{:else if models.list.length}<span class="warn"><Icon name="warn" size={14} /> not in OpenCode</span>{/if}
    {:else}
      <span class="grow names">
        <span class="name ellipsis muted">{inheritLabel}</span>
        <span class="sub ellipsis">{inherited ? `${inherited.name}` : inheritRef ?? "OpenCode decides"}</span>
      </span>
      {#if inherited}<span class="price">{priceLabel(inherited)}</span>{/if}
    {/if}
    <Icon name="down" size={14} />
  </button>

  {#if selected?.variants.length}
    <label class="variant">
      <span>Variant</span>
      <select value={variant ?? ""} onchange={(e) => onchange(value, e.currentTarget.value || undefined)}>
        <option value="">default</option>
        {#each selected.variants as v}<option value={v}>{v}</option>{/each}
      </select>
    </label>
  {/if}

  {#if open}
    <div class="pop card" role="dialog" aria-label="Choose a model">
      <div class="search row">
        <Icon name="search" size={14} />
        <input bind:this={input} type="search" bind:value={query} onkeydown={key} placeholder="Search: e.g. flash 1017, sonnet, deepseek" aria-label="Search models" />
        <button type="button" class="btn ghost sm" title="Reload from OpenCode" onclick={() => models.load(true)} disabled={models.loading}>{models.loading ? "…" : "↻"}</button>
      </div>
      {#if models.catalog?.error}<div class="err small">Couldn't load models: {models.catalog.error}</div>{/if}
      <ul role="listbox" bind:this={listEl}>
        {#each rows as r, i (r.kind === "clear" ? "__clear" : r.m.ref)}
          <li>
            <button type="button" role="option" aria-selected={i === active} class:current={r.kind === "model" ? r.m.ref === value : !value} onpointerenter={() => (active = i)} onclick={() => pick(r)}>
              {#if r.kind === "clear"}
                <span class="grow names">
                  <span class="name">{inheritLabel}</span>
                  <span class="sub">{inherited ? inherited.name : inheritRef ?? "Let OpenCode decide"}</span>
                </span>
                {#if inherited}<span class="price">{priceLabel(inherited)}</span>{/if}
              {:else}
                <span class="grow names">
                  <span class="name">
                    {r.m.name}
                    {#if r.m.ref === models.catalog?.opencodeDefault}<span class="tag">OpenCode default</span>{/if}
                    {#if !r.m.enabled}<span class="tag off">{r.m.status === "deprecated" ? "deprecated" : "disabled"}</span>{/if}
                    {#if !r.m.tools}<span class="tag off">no tools</span>{/if}
                  </span>
                  <span class="sub mono">{r.m.ref}</span>
                </span>
                <span class="meta">
                  <span class="price">{priceLabel(r.m)}</span>
                  <span class="ctx">{contextLabel(r.m)}{r.m.variants.length ? ` · ${r.m.variants.length} variants` : ""}</span>
                </span>
              {/if}
            </button>
          </li>
        {:else}
          <li class="none small muted">{models.list.length ? `No model matches "${query}".` : models.loading ? "Loading models…" : "OpenCode returned no models."}</li>
        {/each}
      </ul>
      <div class="foot small muted">Prices per 1M tokens, from OpenCode · {results.length} of {models.list.length}</div>
    </div>
  {/if}
</div>

<style>
  .picker {
    position: relative;
    display: grid;
    gap: 4px;
  }
  .lbl {
    font-size: 0.82rem;
    font-weight: 600;
    color: var(--text-2);
  }
  .field-btn {
    display: flex;
    align-items: center;
    gap: 8px;
    width: 100%;
    min-height: 44px;
    padding: 6px 10px;
    border: 1px solid var(--border-strong);
    border-radius: var(--radius-sm);
    background: var(--surface);
    color: var(--text);
    text-align: left;
    cursor: pointer;
    font: inherit;
  }
  .field-btn.unknown {
    border-color: var(--warn);
  }
  .names {
    display: grid;
    min-width: 0;
    line-height: 1.25;
  }
  .name {
    font-weight: 600;
    font-size: 0.9rem;
  }
  .sub {
    font-size: 0.74rem;
    color: var(--text-3);
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .price {
    font: 600 0.74rem var(--mono);
    color: var(--text-2);
    white-space: nowrap;
  }
  .warn {
    display: inline-flex;
    gap: 4px;
    align-items: center;
    color: var(--warn);
    font-size: 0.76rem;
    white-space: nowrap;
  }
  .variant {
    display: flex;
    align-items: center;
    gap: 8px;
    font-size: 0.8rem;
    color: var(--text-2);
  }
  .variant select {
    width: auto;
    min-height: 30px;
    padding: 2px 8px;
  }
  .pop {
    position: absolute;
    z-index: 30;
    top: calc(100% + 4px);
    left: 0;
    width: max(100%, 440px);
    max-width: min(560px, calc(100vw - 32px));
    box-shadow: var(--shadow-lg);
    display: flex;
    flex-direction: column;
    max-height: min(60vh, 520px);
  }
  .search {
    padding: 8px 10px;
    border-bottom: 1px solid var(--border);
    color: var(--text-3);
  }
  .search input {
    border: 0;
    padding: 4px;
    min-height: 32px;
  }
  .search input:focus {
    outline: none;
  }
  ul {
    list-style: none;
    margin: 0;
    padding: 4px;
    overflow-y: auto;
    flex: 1;
  }
  li button {
    display: flex;
    align-items: center;
    gap: 10px;
    width: 100%;
    padding: 8px 10px;
    border: 0;
    border-radius: var(--radius-sm);
    background: none;
    color: var(--text);
    text-align: left;
    cursor: pointer;
    font: inherit;
    min-height: 48px;
  }
  li button[aria-selected="true"] {
    background: var(--surface-2);
  }
  li button.current {
    box-shadow: inset 3px 0 0 var(--accent);
  }
  .meta {
    display: grid;
    justify-items: end;
    gap: 2px;
  }
  .ctx {
    font-size: 0.72rem;
    color: var(--text-3);
    white-space: nowrap;
  }
  .tag {
    margin-left: 6px;
    font-size: 0.66rem;
    font-weight: 700;
    padding: 0 6px;
    border-radius: 999px;
    background: var(--accent-soft);
    color: var(--accent-text);
    vertical-align: 1px;
  }
  .tag.off {
    background: var(--bg-sunk);
    color: var(--text-3);
  }
  .none {
    padding: 14px;
  }
  .err {
    padding: 8px 12px;
    color: var(--fail);
  }
  .foot {
    padding: 6px 12px;
    border-top: 1px solid var(--border);
  }
  @media (max-width: 640px) {
    .pop {
      position: fixed;
      left: 8px;
      right: 8px;
      top: auto;
      bottom: calc(8px + env(safe-area-inset-bottom));
      width: auto;
      max-width: none;
      max-height: 75vh;
    }
    .search input {
      font-size: 16px; /* no iOS zoom */
    }
  }
</style>
