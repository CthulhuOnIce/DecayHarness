<script lang="ts">
  // Every building, person and organization DecayHarness has researched or written about, with what's known.
  import { onMount, untrack } from "svelte";
  import Icon from "../components/Icon.svelte";
  import { api, type SubjectSummary } from "../lib/api";
  import { ago } from "../lib/format";
  import { router } from "../lib/router.svelte";
  import { toasts } from "../lib/toast.svelte";

  let { q: initialQ }: { q?: string } = $props();
  let q = $state(untrack(() => initialQ) ?? "");
  let list = $state<SubjectSummary[] | null>(null);
  let timer: ReturnType<typeof setTimeout> | null = null;

  async function load() {
    try {
      list = await api.subjects(q.trim());
    } catch (err) {
      toasts.error(err);
      list = [];
    }
  }
  onMount(load);
  function typed() {
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => {
      void load();
      history.replaceState(null, "", q.trim() ? `/subjects?q=${encodeURIComponent(q.trim())}` : "/subjects");
    }, 250);
  }
  const KIND_ICON: Record<string, string> = { building: "layout", person: "bot", organization: "flag" };
</script>

<div class="page">
  <div class="row wrap head">
    <h1 class="grow">Subjects</h1>
    <a class="btn primary sm" href="/new?pipeline=research-pack"><Icon name="plus" size={14} /> Research a subject</a>
  </div>
  <p class="muted small intro">
    Every building, person and organization researched or written about. Each keeps everything found about it, across runs, and what you marked: relevant results are read first, wrong
    matches stay hidden.
  </p>
  <input type="search" class="search" bind:value={q} oninput={typed} placeholder="Find by name, other name or address" />

  {#if list === null}
    <div class="empty"><div class="spinner" style="margin:auto"></div></div>
  {:else if !list.length}
    <div class="card empty">
      <p>{q.trim() ? "No subject matches." : "No subjects yet. Research one, or write an article: its subject is kept here."}</p>
    </div>
  {:else}
    <ul class="list card">
      {#each list as s (s.id)}
        <li>
          <a href="/subjects/{s.id}" class="item" onclick={(e) => (e.preventDefault(), router.go(`/subjects/${s.id}`))}>
            <span class="kind" aria-hidden="true"><Icon name={KIND_ICON[s.kind ?? ""] ?? "file"} size={16} /></span>
            <div class="grow main">
              <div class="title ellipsis">{s.name}</div>
              <div class="meta small muted ellipsis">
                {[s.kind, s.address, s.names.length ? `also ${s.names.slice(0, 2).join(", ")}` : ""].filter(Boolean).join(" · ")}
              </div>
            </div>
            <div class="nums small muted">
              <span>{s.hits.toLocaleString()} result{s.hits === 1 ? "" : "s"}</span>
              <span>{s.runs} run{s.runs === 1 ? "" : "s"}{s.marked ? ` · ${s.marked} marked` : ""}</span>
              <span>{ago(s.updated)}</span>
            </div>
          </a>
        </li>
      {/each}
    </ul>
  {/if}
</div>

<style>
  .head h1 {
    margin: 0;
  }
  .intro {
    margin: 4px 0 12px;
    max-width: 70ch;
  }
  .search {
    width: 100%;
    margin-bottom: 12px;
  }
  .list {
    list-style: none;
    padding: 0;
    margin: 0;
  }
  .list li + li {
    border-top: 1px solid var(--border);
  }
  .item {
    display: flex;
    align-items: center;
    gap: 12px;
    padding: 10px 14px;
    color: var(--text);
    min-height: 56px;
  }
  .item:hover {
    background: var(--bg-sunk);
    text-decoration: none;
  }
  .kind {
    display: grid;
    place-items: center;
    width: 32px;
    height: 32px;
    border-radius: 8px;
    background: var(--accent-soft);
    color: var(--accent-text);
    flex: none;
  }
  .main {
    min-width: 0;
  }
  .title {
    font-weight: 600;
  }
  .nums {
    display: flex;
    flex-direction: column;
    align-items: flex-end;
    gap: 1px;
    flex: none;
  }
  @media (max-width: 560px) {
    .nums span:last-child {
      display: none;
    }
  }
</style>
