<script lang="ts">
  /** A run's bundle: its check, its revisions, the files themselves (editable), downloads. */
  import type { RevisionSummary, Run } from "$core/types";
  import { type ArticleFiles, api } from "../lib/api";
  import { ago } from "../lib/format";
  import { attempt } from "../lib/toast.svelte";
  import CheckReport from "./CheckReport.svelte";
  import Icon from "./Icon.svelte";

  let {
    run,
    files,
    revisions,
    rev = $bindable(),
    onsaved,
  }: { run: Run; files: ArticleFiles | null; revisions: RevisionSummary[]; rev: number | undefined; onsaved: () => void } = $props();

  let editing = $state(false);
  let bundleText = $state("");
  let imagesText = $state("");
  let note = $state("");
  let saving = $state(false);
  const jsonError = $derived.by(() => {
    if (!editing) return null;
    try {
      JSON.parse(bundleText);
      return null;
    } catch (e) {
      return (e as Error).message;
    }
  });
  const canEdit = $derived(!!run.workspace && rev === undefined);
  const q = $derived(rev !== undefined ? `?rev=${rev}` : "");

  function edit() {
    bundleText = files?.bundle ?? "";
    imagesText = files?.images ?? "";
    note = "";
    editing = true;
  }
  async function save() {
    saving = true;
    if (await attempt(() => api.saveArticle(run.id, { bundle: bundleText, images: imagesText, note }), "Saved as a new revision.")) {
      editing = false;
      onsaved();
    }
    saving = false;
  }
</script>

<div class="bundle-tab">
  <div class="card card-pad">
    <div class="row wrap gap">
      <label class="small">
        Version
        <select bind:value={rev}>
          <option value={undefined}>{run.workspace ? "Now (the folder)" : "Starting bundle"}</option>
          {#each [...revisions].reverse() as r (r.n)}
            <option value={r.n}>Revision {r.n} · {r.stage ?? ""} · {r.words} words · {ago(r.ts)}</option>
          {/each}
        </select>
      </label>
      <span class="grow"></span>
      {#if run.workspace || (files && files.source !== "none")}
        <a class="btn sm primary" href="/api/runs/{run.id}/bundle.json{q}" download><Icon name="download" size={14} /> Download bundle.json</a>
        <a class="btn sm" href="/api/runs/{run.id}/images.md{q}" download><Icon name="file" size={14} /> images.md</a>
      {/if}
      {#if canEdit && !editing}<button class="btn sm" onclick={edit}><Icon name="edit" size={14} /> Edit</button>{/if}
    </div>
    {#if run.workspace}<p class="small muted folder">Folder: <code>{run.workspace}</code></p>{/if}
    {#if rev !== undefined}
      {@const r = revisions.find((x) => x.n === rev)}
      {#if r}<p class="small">Revision {r.n}: {r.summary}</p>{/if}
    {/if}
  </div>

  {#if files?.report}
    <div class="card card-pad"><CheckReport report={files.report} /></div>
  {/if}

  {#if editing}
    <div class="card card-pad edit">
      <label class="small" for="bjson">bundle.json {#if jsonError}<span class="err-text">· {jsonError}</span>{/if}</label>
      <textarea id="bjson" class="code" bind:value={bundleText} rows="24" spellcheck="false"></textarea>
      <label class="small" for="bimg">images.md</label>
      <textarea id="bimg" class="code" bind:value={imagesText} rows="8" spellcheck="false"></textarea>
      <input type="text" bind:value={note} placeholder="What you changed (shown on the revision)" />
      <div class="row gap">
        <button class="btn primary sm" disabled={saving || !!jsonError} onclick={save}>Save as a revision</button>
        <button class="btn ghost sm" onclick={() => (editing = false)}>Cancel</button>
        <span class="small muted">Agents see the change on their next turn.</span>
      </div>
    </div>
  {:else if files && files.source !== "none"}
    <div class="card card-pad">
      <pre class="code">{files.bundle}</pre>
      {#if files.images.trim()}
        <h4>images.md</h4>
        <pre class="code">{files.images}</pre>
      {/if}
    </div>
  {:else if !files}
    <div class="card card-pad loading row gap"><div class="spinner"></div><span class="muted">Loading the article…</span></div>
  {:else}
    <div class="card card-pad"><p class="muted">No article yet: the run hasn't started.</p></div>
  {/if}
</div>

<style>
  .bundle-tab label.small {
    display: flex;
    align-items: center;
    gap: 6px;
    min-width: 0;
    max-width: 100%;
    flex: 1 1 14rem;
  }
  .bundle-tab .folder code {
    overflow-wrap: anywhere;
  }
  .bundle-tab select {
    min-width: 0;
    max-width: 100%;
    flex: 1;
  }
  .bundle-tab {
    display: grid;
    grid-template-columns: minmax(0, 1fr);
    gap: 12px;
  }
  .gap {
    gap: 8px;
  }
  label.small {
    display: flex;
    align-items: center;
    gap: 6px;
  }
  select {
    width: auto;
    max-width: 100%;
    min-height: 32px;
  }
  .folder {
    margin: 8px 0 0;
    overflow-wrap: anywhere;
  }
  .code {
    font-family: var(--mono);
    font-size: 0.78rem;
    white-space: pre-wrap;
    overflow-wrap: anywhere;
    background: var(--code-bg);
    border-radius: var(--radius-sm);
    padding: 10px;
    margin: 0;
    max-height: 70vh;
    overflow: auto;
  }
  textarea.code {
    width: 100%;
    border: 1px solid var(--border-strong);
    color: var(--text);
    resize: vertical;
  }
  .edit {
    display: grid;
    gap: 8px;
  }
  .edit input {
    min-height: 40px;
    padding: 6px 10px;
    border: 1px solid var(--border-strong);
    border-radius: var(--radius-sm);
    background: var(--surface);
    color: var(--text);
  }
  .err-text {
    color: var(--fail);
  }
  h4 {
    margin: 12px 0 6px;
  }
</style>
