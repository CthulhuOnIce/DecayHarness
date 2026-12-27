<script lang="ts">
  // One subject: what it is, everything found about it across runs (to triage), its articles, and what to do next.
  import { onMount } from "svelte";
  import Icon from "../components/Icon.svelte";
  import Marked from "../components/Marked.svelte";
  import { api, type ResearchHit, type SubjectDetail } from "../lib/api";
  import { ago } from "../lib/format";
  import { live } from "../lib/live.svelte";
  import { router } from "../lib/router.svelte";
  import { attempt, toasts } from "../lib/toast.svelte";
  import type { PipelineSummary, SubjectMark } from "$core/types";

  let { id }: { id: string } = $props();
  let d = $state<SubjectDetail | null>(null);
  let notFound = $state(false);
  let pipelines = $state<PipelineSummary[]>([]);
  let pipelineId = $state("");
  let busy = $state<string | null>(null);
  let editing = $state(false);
  let draft = $state({ name: "", kind: "", address: "", names: "", notes: "" });

  type Group = "first" | "directories" | "newspapers" | "place" | "all";
  let group = $state<Group>("first");
  let showHidden = $state(false);
  let q = $state("");

  let grouped = false;
  async function load() {
    try {
      d = await api.subject(id);
      // Nothing to read first yet: open on everything.
      if (!grouped && d) {
        grouped = true;
        if (!count("first")) group = "all";
      }
    } catch (err) {
      if (/not found/i.test(String((err as Error).message))) notFound = true;
      else toasts.error(err);
    }
  }
  onMount(() => {
    void load();
    api.pipelines().then((l) => {
      pipelines = l.filter((p) => p.valid);
      let last = "";
      try {
        last = localStorage.getItem("decayharness.pipeline.run") ?? "";
      } catch {}
      pipelineId = pipelines.some((p) => p.id === last) ? last : (pipelines.find((p) => p.id === "article")?.id ?? pipelines[0]?.id ?? "");
    }, () => {});
    // A run about this subject added results, or something was marked: read it again.
    return live.subscribe((e) => {
      if (e.type === "research" && d?.runs.some((r) => r.id === e.runId)) void load();
    });
  });

  const NEWS = new Set(["loc_newspapers", "hoosier_chronicles", "clippings"]);
  const PLACE = new Set(["indiana_aerials", "naip", "sanborn", "allmaps", "openhistoricalmap", "streetview", "indiana_parcel_history", "lake_county_parcels", "usgs_topo"]);
  const hidden = $derived((d?.hits ?? []).filter((h) => h.mark === "wrong"));
  const visible = $derived((d?.hits ?? []).filter((h) => showHidden || h.mark !== "wrong"));
  const firstIds = $derived(new Set([...(d?.digest.first ?? []), ...(d?.digest.yours ?? [])].map((h) => h.id)));
  const shown = $derived.by(() => {
    let l = visible;
    if (group === "first") l = l.filter((h) => firstIds.has(h.id) || h.mark === "relevant" || (showHidden && h.mark === "wrong"));
    else if (group === "directories") l = l.filter((h) => h.source === "corpus" && h.item.kind !== "newspaper");
    else if (group === "newspapers") l = l.filter((h) => NEWS.has(h.source) || h.item.kind === "newspaper");
    else if (group === "place") l = l.filter((h) => PLACE.has(h.source));
    const t = q.trim().toLowerCase();
    if (t) l = l.filter((h) => `${h.item.title} ${h.item.text ?? ""} ${h.sourceTitle}`.toLowerCase().includes(t));
    const rank = (h: ResearchHit) => (h.mark === "relevant" ? 3 : 0) + (h.relevance ?? 0) * 2 + (h.score ?? 0);
    return [...l].sort((a, b) => rank(b) - rank(a) || String(a.item.date ?? "").localeCompare(String(b.item.date ?? "")));
  });
  const count = (g: Group) =>
    g === "first"
      ? visible.filter((h) => firstIds.has(h.id) || h.mark === "relevant").length
      : g === "directories"
        ? visible.filter((h) => h.source === "corpus" && h.item.kind !== "newspaper").length
        : g === "newspapers"
          ? visible.filter((h) => NEWS.has(h.source) || h.item.kind === "newspaper").length
          : g === "place"
            ? visible.filter((h) => PLACE.has(h.source)).length
            : visible.length;

  async function mark(h: ResearchHit, m: SubjectMark | null) {
    if (!h.key) return;
    busy = h.key;
    await attempt(() => api.markSubjectHit(id, h.key!, m));
    busy = null;
    await load();
  }

  async function start(pid: string) {
    if (!pid) return;
    try {
      localStorage.setItem("decayharness.pipeline.run", pid);
    } catch {}
    const run = await attempt(() => api.subjectRun(id, { pipelineId: pid }), "Started.");
    if (run) router.go(`/runs/${run.id}`);
  }

  function edit() {
    if (!d) return;
    draft = { name: d.subject.name, kind: d.subject.kind ?? "", address: d.subject.address ?? "", names: d.subject.names.join(", "), notes: d.subject.notes ?? "" };
    editing = true;
  }
  async function save(e: SubmitEvent) {
    e.preventDefault();
    const r = await attempt(
      () =>
        api.updateSubject(id, {
          name: draft.name.trim() || undefined,
          kind: draft.kind.trim() || null,
          address: draft.address.trim() || null,
          names: draft.names.split(",").map((x) => x.trim()).filter(Boolean),
          notes: draft.notes.trim() || null,
        }),
      "Saved.",
    );
    if (r) {
      editing = false;
      await load();
    }
  }
  const host = (u: string) => {
    try {
      return new URL(u).hostname.replace(/^www\./, "");
    } catch {
      return "";
    }
  };
</script>

{#if notFound}
  <div class="page empty"><h1>Subject not found</h1><p><a href="/subjects">Back to subjects</a></p></div>
{:else if !d}
  <div class="page empty"><div class="spinner" style="margin:auto"></div></div>
{:else}
  <div class="page">
    <a class="back small" href="/subjects"><Icon name="back" size={14} /> Subjects</a>
    {#if editing}
      <form class="card card-pad edit" onsubmit={save}>
        <label>Name<input bind:value={draft.name} required /></label>
        <label>Kind<input bind:value={draft.kind} placeholder="building, person, organization…" /></label>
        <label class="wide">Address<input bind:value={draft.address} placeholder="791 Broadway, Gary, IN" /></label>
        <label class="wide">Other names, comma-separated<input bind:value={draft.names} placeholder="Palace Theatre, The Palace" /></label>
        <label class="wide">Notes<textarea rows="3" bind:value={draft.notes}></textarea></label>
        <div class="row wide"><div class="grow"></div><button class="btn sm ghost" type="button" onclick={() => (editing = false)}>Cancel</button><button class="btn sm primary">Save</button></div>
      </form>
    {:else}
      <header class="head">
        <div class="row wrap">
          <h1 class="grow">{d.subject.name}</h1>
          <button class="btn sm ghost" onclick={edit}><Icon name="edit" size={14} /> Edit</button>
        </div>
        <p class="muted small">
          {[d.subject.kind, d.subject.address, d.subject.names.length ? `also ${d.subject.names.join(", ")}` : ""].filter(Boolean).join(" · ") || "No kind or address yet."}
        </p>
        {#if d.subject.notes}<p class="notes small">{d.subject.notes}</p>{/if}
      </header>
    {/if}

    <section class="card card-pad next">
      <div class="row wrap gap">
        <select bind:value={pipelineId} aria-label="Pipeline">
          {#each pipelines as p (p.id)}<option value={p.id}>{p.name}</option>{/each}
        </select>
        <button class="btn primary sm" disabled={!pipelineId} onclick={() => start(pipelineId)}><Icon name="file" size={14} /> Write an article</button>
        {#if pipelines.some((p) => p.id === "research-pack")}
          <button class="btn sm" onclick={() => start("research-pack")}><Icon name="repeat" size={14} /> Research again</button>
        {/if}
      </div>
      <p class="small muted">A new run about {d.subject.name}: it starts from everything below, and adds to it.</p>
    </section>

    <section class="research">
      <div class="seg" role="tablist" aria-label="Results">
        {#each [["first", "Read first"], ["directories", "Directories"], ["newspapers", "Newspapers"], ["place", "Maps & aerials"], ["all", "Everything"]] as [g, label] (g)}
          <button role="tab" aria-selected={group === g} onclick={() => (group = g as Group)}>{label} <span class="count">{count(g as Group)}</span></button>
        {/each}
      </div>
      <div class="row wrap gap tools">
        <input type="search" class="grow" bind:value={q} placeholder="Filter these results" />
        {#if hidden.length}<label class="small"><input type="checkbox" bind:checked={showHidden} /> Wrong matches ({hidden.length})</label>{/if}
      </div>
      {#if !shown.length}
        <p class="card empty small">{d.hits.length ? "Nothing here." : "Nothing found about this subject yet: research it."}</p>
      {:else}
        <ul class="hits">
          {#each shown.slice(0, 300) as h (h.key ?? h.id)}
            <li class="card hit" class:wrong={h.mark === "wrong"} class:directory={h.source === "corpus"}>
              <div class="row wrap top">
                <div class="grow">
                  <div class="title">{#if h.item.url}<a href={h.item.url} target="_blank" rel="noopener">{h.item.title}</a>{:else}{h.item.title}{/if}</div>
                  <div class="small muted">{[h.item.date, h.sourceTitle, h.item.url ? host(h.item.url) : "", h.item.cite ? `${h.item.cite.title}${h.item.cite.detail ? `, ${h.item.cite.detail}` : ""}` : ""].filter(Boolean).join(" · ")}</div>
                </div>
                {#if h.mark === "relevant"}<span class="badge running">relevant</span>{/if}
                {#if h.mark === "used" || h.cited}<span class="badge succeeded">used</span>{/if}
                {#if h.relevanceBy}<span class="badge">{h.relevanceBy === "both" ? "name + address" : h.relevanceBy}</span>{/if}
              </div>
              {#if h.item.image}<a href={h.item.image} target="_blank" rel="noopener"><img class={h.source === "corpus" ? "crop" : "thumb"} src={h.item.image} alt="" loading="lazy" /></a>{/if}
              {#if h.item.text}<p class="small text">{#if h.source === "corpus"}<span class="mono"><Marked text={h.item.text.split("\n")[0] ?? ""} marks={h.terms} /></span>{:else}{h.item.text.length > 400 ? `${h.item.text.slice(0, 399)}…` : h.item.text}{/if}</p>{/if}
              <div class="row wrap gap actions">
                <span class="small muted grow">{h.runs?.length ?? 1} run{(h.runs?.length ?? 1) === 1 ? "" : "s"} · {ago(h.first)}</span>
                {#if h.mark === "wrong"}
                  <button class="btn sm ghost" disabled={busy === h.key} onclick={() => mark(h, null)}>Restore</button>
                {:else}
                  <button class="btn sm ghost" class:on={h.mark === "relevant"} disabled={busy === h.key} onclick={() => mark(h, h.mark === "relevant" ? null : "relevant")}><Icon name="flag" size={13} /> Relevant</button>
                  <button class="btn sm ghost" class:on={h.mark === "used"} disabled={busy === h.key} onclick={() => mark(h, h.mark === "used" ? null : "used")}><Icon name="check" size={13} /> Used</button>
                  <button class="btn sm ghost" disabled={busy === h.key} onclick={() => mark(h, "wrong")}><Icon name="x" size={13} /> Wrong match</button>
                {/if}
              </div>
            </li>
          {/each}
        </ul>
        {#if shown.length > 300}<p class="small muted">Showing 300 of {shown.length.toLocaleString()}: filter to narrow them.</p>{/if}
      {/if}
    </section>

    <section class="runs">
      <h2>Runs about {d.subject.name}</h2>
      {#if !d.runs.length}
        <p class="small muted">None yet.</p>
      {:else}
        <ul class="list card">
          {#each d.runs as r (r.id)}
            <li>
              <a href="/runs/{r.id}" class="item">
                <span class="dot {r.status === 'running' ? 'running' : r.status}" aria-hidden="true"></span>
                <span class="grow ellipsis">{r.pipelineName}</span>
                <span class="small muted">{r.status} · {ago(r.updated)}</span>
              </a>
            </li>
          {/each}
        </ul>
      {/if}
    </section>
  </div>
{/if}

<style>
  .head h1 {
    margin: 0;
  }
  .notes {
    white-space: pre-wrap;
  }
  .edit {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(14rem, 1fr));
    gap: 10px;
    margin-bottom: 12px;
  }
  .edit label {
    display: flex;
    flex-direction: column;
    gap: 4px;
    font-size: 0.85rem;
  }
  .wide {
    grid-column: 1 / -1;
  }
  .gap {
    gap: 8px;
  }
  .next {
    margin: 12px 0;
  }
  .next p {
    margin: 6px 0 0;
  }
  .next select {
    width: auto;
    max-width: 100%;
  }
  .seg {
    display: flex;
    gap: 4px;
    overflow-x: auto;
    padding-bottom: 4px;
    scrollbar-width: none;
  }
  .seg button {
    flex: none;
    border: 1px solid var(--border);
    background: var(--surface);
    color: var(--text-2);
    border-radius: 999px;
    padding: 6px 12px;
    font: inherit;
    font-size: 0.85rem;
    font-weight: 600;
    min-height: 36px;
  }
  .seg button[aria-selected="true"] {
    background: var(--accent-soft);
    color: var(--accent-text);
    border-color: transparent;
  }
  .count {
    opacity: 0.7;
    font-weight: 500;
  }
  .tools {
    margin: 8px 0;
  }
  .hits {
    list-style: none;
    padding: 0;
    margin: 0;
    display: grid;
    gap: 8px;
  }
  .hit {
    padding: 10px 12px;
  }
  .hit.wrong {
    opacity: 0.55;
  }
  .hit.directory {
    border-left: 3px solid var(--warn);
  }
  .title {
    font-weight: 600;
    overflow-wrap: anywhere;
  }
  .text {
    margin: 6px 0;
    overflow-wrap: anywhere;
  }
  .thumb {
    max-width: 220px;
    max-height: 160px;
    border-radius: var(--radius-sm);
    margin-top: 6px;
  }
  .crop {
    max-width: 100%;
    border-radius: var(--radius-sm);
    margin-top: 6px;
  }
  .actions .on {
    color: var(--accent-text);
    background: var(--accent-soft);
  }
  .runs h2 {
    margin: 20px 0 8px;
    font-size: 1.05rem;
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
    gap: 10px;
    padding: 10px 14px;
    color: var(--text);
    min-height: 48px;
  }
  .item:hover {
    background: var(--bg-sunk);
    text-decoration: none;
  }
</style>
