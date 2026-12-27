<script lang="ts">
  // The model providers DecayHarness calls itself: the Claude API or any OpenAI-style API.
  import type { ProviderConfig, Settings } from "$core/types";
  import Icon from "./Icon.svelte";

  let { settings, onsave }: { settings: Settings; onsave: (providers: ProviderConfig[]) => Promise<void> } = $props();

  const PRESETS: { label: string; p: Partial<ProviderConfig> }[] = [
    { label: "Claude API", p: { id: "claude", name: "Claude API", kind: "anthropic" } },
    { label: "DeepSeek", p: { id: "deepseek", name: "DeepSeek", kind: "openai", baseUrl: "https://api.deepseek.com" } },
    { label: "OpenAI", p: { id: "openai", name: "OpenAI", kind: "openai", baseUrl: "https://api.openai.com/v1" } },
    { label: "OpenRouter", p: { id: "openrouter", name: "OpenRouter", kind: "openai", baseUrl: "https://openrouter.ai/api/v1" } },
    { label: "Ollama", p: { id: "ollama", name: "Ollama", kind: "openai", baseUrl: "http://localhost:11434/v1" } },
    { label: "LM Studio", p: { id: "lmstudio", name: "LM Studio", kind: "openai", baseUrl: "http://localhost:1234/v1" } },
  ];

  interface Draft {
    id: string;
    name: string;
    kind: "anthropic" | "openai";
    baseUrl: string;
    /** "" keeps the saved key when there is one; a new value replaces it. */
    key: string;
    hasKey: boolean;
    clearKey: boolean;
    models: string;
    /** One per line: model input output [cached] (USD per million tokens). */
    prices: string;
    maxOutput: string;
    webSearch: boolean;
  }
  const toDraft = (p: Partial<ProviderConfig>): Draft => ({
    id: p.id ?? "",
    name: p.name ?? "",
    kind: p.kind ?? "openai",
    baseUrl: p.baseUrl ?? "",
    key: "",
    hasKey: !!p.key,
    clearKey: false,
    models: (p.models ?? []).join(", "),
    prices: Object.entries(p.prices ?? {})
      .map(([m, x]) => `${m} ${x.in} ${x.out}${x.cacheRead !== undefined ? ` ${x.cacheRead}` : ""}`)
      .join("\n"),
    maxOutput: p.maxOutput ? String(p.maxOutput) : "",
    webSearch: p.webSearch !== false,
  });
  const fromDraft = (d: Draft): Record<string, unknown> => {
    const prices: Record<string, { in: number; out: number; cacheRead?: number }> = {};
    for (const line of d.prices.split("\n")) {
      const [m, a, b, c] = line.trim().split(/\s+/);
      if (m && a !== undefined) prices[m] = { in: Number(a), out: Number(b ?? 0), ...(c !== undefined ? { cacheRead: Number(c) } : {}) };
    }
    return {
      id: d.id.trim(),
      name: d.name.trim() || d.id.trim(),
      kind: d.kind,
      baseUrl: d.baseUrl.trim() || undefined,
      // true keeps the saved key; a string replaces it; nothing removes it.
      key: d.key.trim() ? d.key.trim() : d.hasKey && !d.clearKey ? true : undefined,
      models: d.models.split(/[,\n]/).map((x) => x.trim()).filter(Boolean),
      prices,
      maxOutput: d.maxOutput ? Number(d.maxOutput) : undefined,
      webSearch: d.kind === "anthropic" ? d.webSearch : undefined,
    };
  };

  let editing = $state<{ index: number | null; d: Draft } | null>(null);
  let busy = $state(false);
  const list = $derived(settings.providers ?? []);

  async function saveDraft(e: SubmitEvent) {
    e.preventDefault();
    if (!editing) return;
    busy = true;
    const next = list.map((p) => ({ ...p })) as Record<string, unknown>[];
    const value = fromDraft(editing.d);
    if (editing.index === null) next.push(value);
    else next[editing.index] = value;
    try {
      await onsave(next as unknown as ProviderConfig[]);
      editing = null;
    } finally {
      busy = false;
    }
  }
  async function remove(i: number) {
    if (!confirm(`Remove ${list[i]!.name}? Runs on its models will stop working until it's added again.`)) return;
    await onsave(list.filter((_, j) => j !== i));
  }
</script>

<section class="card card-pad block">
  <h2>Model providers</h2>
  <p class="muted small">
    DecayHarness runs agents itself on these, with only its own tools: no OpenCode needed. Use the Claude API, or any OpenAI-style API (DeepSeek, OpenAI, OpenRouter, or a local
    model in Ollama or LM Studio). Their models show as <code>id/model</code>. Keys stay on this server. Models you sign in to through OpenCode still work when OpenCode is running.
  </p>
  {#if list.length}
    <ul class="plist">
      {#each list as p, i (p.id)}
        <li class="row wrap">
          <div class="grow">
            <b>{p.name}</b> <span class="muted small mono">{p.id}/…</span>
            <div class="muted small">{p.kind === "anthropic" ? "Claude API" : "OpenAI-style"}{p.baseUrl ? ` · ${p.baseUrl}` : ""}{p.key ? " · key set" : " · no key"}</div>
          </div>
          <button class="btn sm ghost" onclick={() => (editing = { index: i, d: toDraft(p) })}><Icon name="edit" size={14} /> Edit</button>
          <button class="btn sm ghost danger" onclick={() => remove(i)} title="Remove"><Icon name="trash" size={14} /></button>
        </li>
      {/each}
    </ul>
  {:else}
    <p class="small">No providers yet: add one to run agents without OpenCode.</p>
  {/if}
  {#if !editing}
    <div class="row wrap presets">
      <span class="small muted">Add:</span>
      {#each PRESETS.filter((x) => !list.some((p) => p.id === x.p.id)) as x (x.label)}
        <button class="btn sm" onclick={() => (editing = { index: null, d: toDraft(x.p) })}>{x.label}</button>
      {/each}
      <button class="btn sm ghost" onclick={() => (editing = { index: null, d: toDraft({}) })}>Other…</button>
    </div>
  {:else}
    <form class="pform" onsubmit={saveDraft}>
      <div class="grid">
        <label>Name<input bind:value={editing.d.name} placeholder="DeepSeek" /></label>
        <label>Id (first part of model refs)<input bind:value={editing.d.id} required pattern="[a-z0-9][a-z0-9_-]*" placeholder="deepseek" /></label>
        <label
          >Kind<select bind:value={editing.d.kind}><option value="anthropic">Claude API</option><option value="openai">OpenAI-style API</option></select></label
        >
        <label>Address{editing.d.kind === "anthropic" ? " (leave empty for Anthropic's)" : ""}<input bind:value={editing.d.baseUrl} placeholder={editing.d.kind === "anthropic" ? "https://api.anthropic.com" : "https://api.deepseek.com"} /></label>
        <label class="wide"
          >API key{editing.d.hasKey ? " (one is saved: leave empty to keep it)" : ""}<input type="password" autocomplete="off" bind:value={editing.d.key} placeholder={editing.d.hasKey ? "••••••••" : "Not needed for local models"} /></label
        >
        {#if editing.d.hasKey}<label class="check small wide"><input type="checkbox" bind:checked={editing.d.clearKey} /> Remove the saved key</label>{/if}
        <label class="wide">Extra models (if it can't list them), comma-separated<input bind:value={editing.d.models} placeholder="deepseek-chat, deepseek-reasoner" /></label>
        <label class="wide"
          >Prices, USD per million tokens: one model a line, <span class="mono">model input output [cached input]</span>{editing.d.kind === "anthropic" ? " (Claude models have built-in prices)" : ""}
          <textarea rows="3" bind:value={editing.d.prices} placeholder="deepseek-chat 0.27 1.10 0.07"></textarea></label
        >
        {#if editing.d.kind === "openai"}<label>Most output tokens a request<input type="number" min="256" bind:value={editing.d.maxOutput} placeholder="16384" /></label>{/if}
        {#if editing.d.kind === "anthropic"}<label class="check small wide"><input type="checkbox" bind:checked={editing.d.webSearch} /> Let agents use the Claude API's web search ($10 per 1,000 searches)</label>{/if}
      </div>
      <div class="row">
        <div class="grow"></div>
        <button class="btn sm ghost" type="button" onclick={() => (editing = null)}>Cancel</button>
        <button class="btn sm primary" type="submit" disabled={busy || !editing.d.id.trim()}>Save</button>
      </div>
    </form>
  {/if}
</section>

<style>
  .plist {
    list-style: none;
    padding: 0;
    margin: 0.5rem 0;
  }
  .plist li {
    gap: 0.5rem;
    padding: 0.5rem 0;
    border-top: 1px solid var(--border);
    align-items: center;
  }
  .presets {
    gap: 0.4rem;
    align-items: center;
    margin-top: 0.5rem;
  }
  .pform {
    margin-top: 0.75rem;
  }
  .grid {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(14rem, 1fr));
    gap: 0.6rem;
    margin-bottom: 0.6rem;
  }
  .grid label {
    display: flex;
    flex-direction: column;
    gap: 0.25rem;
    font-size: 0.85rem;
  }
  .grid label.check {
    flex-direction: row;
    align-items: center;
  }
  .wide {
    grid-column: 1 / -1;
  }
</style>
