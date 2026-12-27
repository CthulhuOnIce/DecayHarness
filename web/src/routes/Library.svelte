<script lang="ts">
  /** The source library (search, read, preload) and the cache (what's kept, for how long, clear it). */
  import { onMount, untrack } from "svelte";
  import CorpusPanel from "../components/CorpusPanel.svelte";
  import MapsPanel from "../components/MapsPanel.svelte";
  import Icon from "../components/Icon.svelte";
  import { type CacheEntry, type CacheStats, type LibraryHit, type LibraryStats, api } from "../lib/api";
  import { ago } from "../lib/format";
  import { models } from "../lib/models.svelte";
  import { attempt, toasts } from "../lib/toast.svelte";

  let { q: initialQ, initialTab }: { q?: string; initialTab?: string } = $props();
  let q = $state(untrack(() => initialQ ?? ""));
  let kind = $state("");
  let hits = $state<LibraryHit[] | null>(null);
  let stats = $state<LibraryStats | null>(null);
  let open = $state<{ id: string; text: string; total: number; asSource: Record<string, unknown>; usedBy: LibraryHit["usedBy"] } | null>(null);

  let urls = $state("");
  let entryTitle = $state("");
  let entryUrl = $state("");
  let entryKind = $state("");
  let entryText = $state("");
  let bundleText = $state("");
  let tags = $state("");
  let preloading = $state(false);

  let cacheStats = $state<CacheStats[]>([]);
  let entries = $state<CacheEntry[]>([]);
  let ttlSite = $state<number | null>(6);
  let ttlWeb = $state<number | null>(720);
  type LibTab = "library" | "files" | "maps" | "preload" | "cache";
  let tab = $state<LibTab>((["library", "files", "maps", "preload", "cache"] as const).find((t) => t === initialTab) ?? "library");

  async function search() {
    try {
      const r = await api.library({ q, kind, limit: 60 });
      hits = r.hits;
      stats = r.stats;
    } catch (err) {
      toasts.error(err);
    }
  }
  let timer: ReturnType<typeof setTimeout> | null = null;
  $effect(() => {
    void q;
    void kind;
    if (timer) clearTimeout(timer);
    timer = setTimeout(search, 250);
  });

  async function loadCache() {
    try {
      const r = await api.cache({ limit: 60 });
      cacheStats = r.stats;
      entries = r.entries;
      ttlSite = r.stats.find((s) => s.kind === "site")?.ttlHours ?? 6;
      ttlWeb = r.stats.find((s) => s.kind === "web")?.ttlHours ?? 720;
    } catch (err) {
      toasts.error(err);
    }
  }
  onMount(() => {
    models.ensure();
    void loadCache();
  });

  async function show(id: string) {
    if (open?.id === id) return void (open = null);
    const r = await api.librarySource(id).catch((err) => (toasts.error(err), null));
    if (r) open = { id, text: r.text, total: r.total, asSource: r.asSource, usedBy: r.usedBy };
  }

  async function preload(e: SubmitEvent) {
    e.preventDefault();
    preloading = true;
    const list = urls.split(/\s+/).map((x) => x.trim()).filter(Boolean);
    const sources = entryTitle.trim() ? [{ title: entryTitle.trim(), url: entryUrl.trim() || undefined, kind: entryKind || undefined, text: entryText.trim() || undefined }] : [];
    const r = await attempt(() => api.preload({ urls: list, sources, bundle: bundleText.trim() || undefined, tags: tags.split(",").map((x) => x.trim()).filter(Boolean) }));
    preloading = false;
    if (r) {
      toasts.show(`Added ${r.added.length + r.fromBundle} source${r.added.length + r.fromBundle === 1 ? "" : "s"}; the library has ${r.stats.sources}.`);
      urls = entryTitle = entryUrl = entryText = bundleText = "";
      tab = "library";
      void search();
      void loadCache();
    }
  }
  async function loadBundleFile(e: Event) {
    const f = (e.currentTarget as HTMLInputElement).files?.[0];
    if (f) bundleText = await f.text();
  }
  async function remove(id: string) {
    if (!confirm("Remove this source from the library? Articles that cite it keep their own copies.")) return;
    if (await attempt(() => api.removeSource(id), "Removed.")) {
      open = null;
      void search();
    }
  }
  async function clear(b: { kind?: string; olderThanHours?: number; expired?: boolean }, what: string) {
    if (!confirm(`Clear ${what}?`)) return;
    const r = await attempt(() => api.clearCache(b));
    if (r) toasts.show(`Removed ${r.removed} cached response${r.removed === 1 ? "" : "s"}.`);
    void loadCache();
  }
  async function saveTtl(e: SubmitEvent) {
    e.preventDefault();
    const next = await attempt(() => api.updateSettings({ ...models.settings, cacheTtlHours: { site: ttlSite ?? 6, web: ttlWeb ?? 720 } }), "Saved.");
    if (next) models.settings = next;
    void loadCache();
  }
  const kb = (n: number) => (n > 1_000_000 ? `${(n / 1_000_000).toFixed(1)} MB` : n >= 1000 ? `${Math.round(n / 1000)} kB` : `${n} chars`);
  async function copy(t: string) {
    try {
      await navigator.clipboard.writeText(t);
      toasts.show("Copied.");
    } catch {
      toasts.show("Couldn't copy.");
    }
  }
</script>

<div class="page">
  <div class="head row wrap">
    <h1 class="grow">Library</h1>
    {#if stats}<span class="small muted">{stats.sources} sources · {stats.withText} with saved text · {kb(stats.textBytes)}</span>{/if}
  </div>
  <p class="muted lead">
    Every source any article has cited, and every source preloaded or read through the cache, searchable by its words. Agents search it before the web
    (<code>decay_sources</code>) and read saved text from it, so nothing is researched twice. Hand sources to new articles or batches to start them off.
  </p>

  <div class="tabs" role="tablist">
    <button role="tab" aria-selected={tab === "library"} onclick={() => (tab = "library")}>Sources</button>
    <button role="tab" aria-selected={tab === "files"} onclick={() => (tab = "files")}>Your files</button>
    <button role="tab" aria-selected={tab === "maps"} onclick={() => (tab = "maps")}>Your maps</button>
    <button role="tab" aria-selected={tab === "preload"} onclick={() => (tab = "preload")}>Preload</button>
    <button role="tab" aria-selected={tab === "cache"} onclick={() => (tab = "cache")}>Cache</button>
  </div>

  {#if tab === "library"}
    <div class="row wrap gap search">
      <input type="search" bind:value={q} placeholder="Search titles, notes and saved text: Palace fire 1931" />
      <select bind:value={kind}>
        <option value="">Any kind</option>
        {#each ["newspaper", "directory", "map", "public_record", "website", "archive", "book", "periodical", "photograph", "oral_history", "film", "other"] as k (k)}<option value={k}>{k}</option>{/each}
      </select>
    </div>
    {#if hits === null}
      <div class="empty"><div class="spinner" style="margin:auto"></div></div>
    {:else if !hits.length}
      <div class="card empty"><p>{q ? "Nothing matches." : "The library is empty. Sources arrive as articles are written, or preload them."}</p></div>
    {:else}
      <ul class="list card">
        {#each hits as h (h.source.id)}
          {@const s = h.source}
          <li>
            <button class="item" onclick={() => show(s.id)} aria-expanded={open?.id === s.id}>
              <div class="grow main">
                <div class="title">{s.title}</div>
                <div class="small muted">
                  {[s.kind, s.publisher, s.published].filter(Boolean).join(" · ")}{s.url ? ` · ${s.url.replace(/^https?:\/\/(www\.)?/, "").slice(0, 60)}` : ""}
                </div>
                {#if h.snippet}<div class="small snip">…{h.snippet}…</div>{/if}
                {#if h.usedBy.length}<div class="small muted">Cited by {h.usedBy.slice(0, 4).map((u) => u.page ?? u.title).join(", ")}{h.usedBy.length > 4 ? "…" : ""}</div>{/if}
              </div>
              <span class="badge">{s.origin}</span>
              {#if s.textLength}<span class="badge succeeded" title="Saved text">{kb(s.textLength)}</span>{/if}
            </button>
            {#if open?.id === s.id}
              <div class="detail">
                <div class="row wrap gap">
                  <code class="small">{s.id}</code>
                  <button class="btn sm" onclick={() => copy(s.id)}><Icon name="copy" size={13} /> id</button>
                  <button class="btn sm" onclick={() => copy(JSON.stringify(open!.asSource, null, 2))}><Icon name="copy" size={13} /> As a bundle source</button>
                  {#if s.url}<a class="btn sm" href={s.url} target="_blank" rel="noopener">Open ↗</a>{/if}
                  <span class="grow"></span>
                  <button class="btn sm ghost danger" onclick={() => remove(s.id)}><Icon name="trash" size={13} /></button>
                </div>
                {#if s.notes}<p class="small">{s.notes}</p>{/if}
                {#if open.usedBy.length}
                  <p class="small">Cited by: {#each open.usedBy as u, i (u.runId)}{i ? ", " : ""}<a href="/runs/{u.runId}">{u.page ?? u.title}</a>{/each}</p>
                {/if}
                {#if open.total}
                  <pre class="text">{open.text}{open.total > open.text.length ? `\n\n… ${open.total - open.text.length} more characters` : ""}</pre>
                {:else}
                  <p class="small muted">No saved text.</p>
                {/if}
              </div>
            {/if}
          </li>
        {/each}
      </ul>
    {/if}
  {:else if tab === "files"}
    <CorpusPanel />
  {:else if tab === "maps"}
    <MapsPanel />
  {:else if tab === "preload"}
    <form class="card card-pad form" onsubmit={preload}>
      <label class="field">
        Web pages <span class="hint">one URL a line: each is read through the cache and its text kept</span>
        <textarea rows="4" class="code" bind:value={urls} placeholder={"https://www.newspapers.com/article/…\nhttps://www.loc.gov/item/…"}></textarea>
      </label>
      <fieldset class="field">
        <legend>A source of your own <span class="hint">a transcription, notes, an OCR of a directory page</span></legend>
        <div class="two">
          <input type="text" bind:value={entryTitle} placeholder="Title: Polk's Gary City Directory, 1925, p. 214" />
          <select bind:value={entryKind}>
            <option value="">Kind</option>
            {#each ["directory", "newspaper", "map", "public_record", "book", "periodical", "archive", "oral_history", "photograph", "website", "other"] as k (k)}<option value={k}>{k}</option>{/each}
          </select>
        </div>
        <input type="url" bind:value={entryUrl} placeholder="Where it is (optional)" />
        <textarea rows="5" bind:value={entryText} placeholder="Its text"></textarea>
      </fieldset>
      <label class="field">
        A bundle's sources <span class="hint">an export or an agent's output: every source in it</span>
        <textarea rows="3" class="code" bind:value={bundleText} placeholder={'{ "sources": [...], "pages": [...] }'}></textarea>
        <input type="file" accept=".json,application/json" onchange={loadBundleFile} />
      </label>
      <label class="field">Tags <input type="text" bind:value={tags} placeholder="broadway, theaters" /></label>
      <div class="row">
        <span class="grow small muted">Hand sources to an article or a batch from their forms (by id or URL).</span>
        <button class="btn primary" disabled={preloading || !(urls.trim() || entryTitle.trim() || bundleText.trim())}>{#if preloading}<span class="spinner"></span>{/if} Add to the library</button>
      </div>
    </form>
  {:else}
    <div class="card card-pad">
      <p class="small muted">
        Every request to the Decaynet site (searches, pages, map snapshots, geocoding) and every page read with <code>decay_fetch</code> or preloaded is kept here and
        shared by all runs, so the site isn't asked twice and a page read once comes from disk.
      </p>
      <table class="cache">
        <thead><tr><th>Kind</th><th>Entries</th><th>Size</th><th>Hits</th><th>Oldest</th><th>Fresh for</th><th></th></tr></thead>
        <tbody>
          {#each cacheStats as c (c.kind)}
            <tr>
              <td><b>{c.kind === "site" ? "Decaynet site" : "Web pages"}</b></td>
              <td>{c.entries}</td>
              <td>{kb(c.bytes)}</td>
              <td>{c.hits}</td>
              <td>{c.oldest ? ago(c.oldest) : "–"}</td>
              <td>{c.ttlHours ? `${c.ttlHours} h` : "not cached"}</td>
              <td><button class="btn sm ghost danger" disabled={!c.entries} onclick={() => clear({ kind: c.kind }, `every cached ${c.kind} response`)}>Clear</button></td>
            </tr>
          {/each}
        </tbody>
      </table>
      <div class="row wrap gap actions">
        <button class="btn sm" onclick={() => clear({ expired: true }, "the expired entries")}>Clear expired</button>
        <button class="btn sm" onclick={() => clear({ olderThanHours: 24 * 7 }, "entries older than a week")}>Clear older than a week</button>
        <button class="btn sm ghost danger" onclick={() => clear({}, "the whole cache")}>Clear everything</button>
      </div>
      <form class="row wrap gap ttl" onsubmit={saveTtl}>
        <label class="small">Site responses fresh for <input type="number" min="0" step="1" bind:value={ttlSite} /> h</label>
        <label class="small">Web pages fresh for <input type="number" min="0" step="1" bind:value={ttlWeb} /> h</label>
        <button class="btn sm primary">Save</button>
        <span class="small muted">0 turns caching off.</span>
      </form>
    </div>
    {#if entries.length}
      <ul class="list card entries">
        {#each entries as e (e.kind + e.url)}
          <li class="small"><span class="badge">{e.kind}</span> <span class="ellipsis grow">{e.url}</span> <span class="muted">{kb(e.bytes)} · {e.hits} hits · {ago(e.fetched)}</span></li>
        {/each}
      </ul>
    {/if}
  {/if}
</div>

<style>
  .title,
  .snip {
    overflow-wrap: anywhere;
  }
  .item .main {
    min-width: 0;
  }
  .item .main > div {
    overflow-wrap: anywhere;
  }
  .head {
    gap: 8px;
    align-items: baseline;
  }
  .lead {
    margin: 4px 0 12px;
  }
  .gap {
    gap: 8px;
  }
  .search {
    margin-bottom: 10px;
  }
  .search input {
    flex: 1;
    min-width: 200px;
    min-height: 40px;
    padding: 6px 10px;
    border: 1px solid var(--border-strong);
    border-radius: var(--radius-sm);
    background: var(--surface);
    color: var(--text);
    font-size: 16px;
  }
  .search select {
    width: auto;
  }
  .list {
    list-style: none;
    margin: 0;
    padding: 0;
  }
  .list > li + li {
    border-top: 1px solid var(--border);
  }
  .item {
    display: flex;
    gap: 10px;
    align-items: flex-start;
    width: 100%;
    min-width: 0;
    text-align: left;
    padding: 10px 14px;
    background: none;
    border: 0;
    color: var(--text);
    cursor: pointer;
  }
  .item:hover {
    background: var(--surface-2);
  }
  .main {
    min-width: 0;
    display: grid;
    gap: 2px;
  }
  .title {
    font-weight: 600;
    overflow-wrap: anywhere;
  }
  .snip {
    color: var(--text-2);
    overflow-wrap: anywhere;
  }
  .detail {
    padding: 0 14px 12px;
    display: grid;
    gap: 8px;
  }
  .text {
    white-space: pre-wrap;
    overflow-wrap: anywhere;
    background: var(--code-bg);
    padding: 10px;
    border-radius: var(--radius-sm);
    max-height: 50vh;
    overflow: auto;
    font-size: 0.82rem;
    margin: 0;
  }
  .form {
    display: grid;
    gap: 14px;
  }
  .field {
    display: grid;
    gap: 6px;
    font-size: 0.82rem;
    font-weight: 600;
    color: var(--text-2);
    border: 0;
    padding: 0;
    margin: 0;
  }
  .hint {
    font-weight: 400;
    color: var(--text-3);
  }
  .two {
    display: grid;
    grid-template-columns: 1fr auto;
    gap: 8px;
  }
  .form input[type="text"],
  .form input[type="url"],
  .form textarea {
    width: 100%;
    padding: 6px 10px;
    border: 1px solid var(--border-strong);
    border-radius: var(--radius-sm);
    background: var(--surface);
    color: var(--text);
    font-size: 16px;
  }
  .cache {
    width: 100%;
    border-collapse: collapse;
    font-size: 0.86rem;
    margin: 8px 0;
  }
  .cache th,
  .cache td {
    text-align: left;
    padding: 6px 8px;
    border-bottom: 1px solid var(--border);
  }
  .actions,
  .ttl {
    margin-top: 8px;
    align-items: center;
  }
  .ttl input {
    width: 80px;
    margin: 0 4px;
  }
  .entries {
    margin-top: 12px;
  }
  .entries li {
    display: flex;
    gap: 8px;
    align-items: center;
    padding: 6px 12px;
    min-width: 0;
  }
  @media (max-width: 640px) {
    .cache th:nth-child(5),
    .cache td:nth-child(5),
    .cache th:nth-child(4),
    .cache td:nth-child(4) {
      display: none;
    }
  }
</style>
