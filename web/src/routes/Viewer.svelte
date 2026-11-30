<script lang="ts">
  /** Open any Decaynet bundle (a file, a paste, or a page of the site), read it as articles, check it, see it on the map. */
  import { mergeBundles, parseBundleText } from "$core/bundle";
  import { type CheckReport as Report, checkBundle } from "$core/checks";
  import type { Place } from "$core/place";
  import { DEFAULT_VOCABULARY, type Vocabulary } from "$core/vocabulary";
  import { onMount } from "svelte";
  import ArticleView from "../components/ArticleView.svelte";
  import CheckReport from "../components/CheckReport.svelte";
  import PageEditor from "../components/PageEditor.svelte";
  import { type ApplyOptions, type PageForm, applyPageEdit } from "$core/edit";
  import Icon from "../components/Icon.svelte";
  import { api } from "../lib/api";
  import { router } from "../lib/router.svelte";
  import { toasts } from "../lib/toast.svelte";

  let text = $state("");
  let images = $state("");
  let slug = $state("");
  let site = $state("");
  let vocab = $state<Vocabulary>(DEFAULT_VOCABULARY);
  let place = $state<Place | null>(null);
  let minWords = $state(0);
  let dragging = $state(false);
  let showSource = $state(false);
  let loadingSlug = $state(false);
  let editing = $state(false);
  function applyEdit(index: number, form: PageForm, opts: ApplyOptions) {
    try {
      const res = applyPageEdit(parsed!.bundle!, index, form, opts);
      text = JSON.stringify(res.bundle, null, 2);
      editing = false;
      toasts.show(`Changed ${res.changed.join(", ")}.${res.notes.length ? ` ${res.notes.join(" ")}` : ""} Download it to keep it.`);
    } catch (err) {
      toasts.error(err);
    }
  }
  function download() {
    const a = document.createElement("a");
    const name = (parsed?.bundle?.pages[0]?.slug as string | undefined) ?? "bundle";
    a.href = URL.createObjectURL(new Blob([text], { type: "application/json" }));
    a.download = `${name}.json`;
    a.click();
    URL.revokeObjectURL(a.href);
  }

  onMount(() => {
    api.vocabulary().then((v) => (vocab = v), () => {});
    api.settings().then((s) => (site = s.decaynetUrl ?? ""), () => {});
    try {
      text = sessionStorage.getItem("decayharness.viewer") ?? "";
    } catch {}
  });
  $effect(() => {
    try {
      if (text.length < 4_000_000) sessionStorage.setItem("decayharness.viewer", text);
    } catch {}
  });

  const parsed = $derived(text.trim() ? parseBundleText(text) : null);
  const report = $derived<Report | null>(
    parsed?.bundle ? checkBundle({ bundle: parsed.bundle, images, vocabulary: vocab, rules: { min_words: minWords, images: images.trim() ? "optional" : "off" } }) : null,
  );

  // Place the first page (debounced; only when it has a shape or address and a site is set).
  let placeTimer: ReturnType<typeof setTimeout> | null = null;
  $effect(() => {
    const b = parsed?.bundle;
    place = null;
    if (placeTimer) clearTimeout(placeTimer);
    if (!b?.pages.length) return;
    placeTimer = setTimeout(async () => {
      place = await api.placeFor({ ...b, pages: [b.pages[0]] }).catch(() => null);
    }, 600);
  });

  async function files(list: FileList | null | undefined) {
    if (!list?.length) return;
    const jsons: unknown[] = [];
    for (const f of Array.from(list)) {
      const t = await f.text();
      if (/\.md$/i.test(f.name)) {
        images = t;
        continue;
      }
      const p = parseBundleText(t);
      if (!p.bundle) {
        toasts.show(`${f.name}: ${p.error}`);
        continue;
      }
      jsons.push(p.bundle);
    }
    if (jsons.length === 1) text = JSON.stringify(jsons[0], null, 2);
    else if (jsons.length > 1) {
      const m = mergeBundles(jsons);
      text = JSON.stringify(m.bundle, null, 2);
      for (const n of m.notes) toasts.show(n);
    }
  }

  async function fromSite(e: SubmitEvent) {
    e.preventDefault();
    if (!slug.trim()) return;
    loadingSlug = true;
    try {
      text = JSON.stringify(await api.siteBundle(slug.trim()), null, 2);
      images = "";
    } catch (err) {
      toasts.error(err);
    }
    loadingSlug = false;
  }

  function rewrite() {
    try {
      sessionStorage.setItem("decayharness.batchBundle", text);
    } catch {}
    router.go("/batches/new?style=parallel&pipeline=article");
  }
</script>

<div
  class="page viewer"
  role="region"
  aria-label="Bundle viewer"
  ondragover={(e) => (e.preventDefault(), (dragging = true))}
  ondragleave={() => (dragging = false)}
  ondrop={(e) => (e.preventDefault(), (dragging = false), void files(e.dataTransfer?.files))}
  class:dragging
>
  <div class="head row wrap">
    <h1 class="grow">Viewer</h1>
    {#if parsed?.bundle?.pages.length}
      {#if !editing}<button class="btn sm" onclick={() => (editing = true)}><Icon name="edit" size={14} /> Edit details</button>{/if}
      <button class="btn sm" onclick={download}><Icon name="file" size={14} /> Download</button>
      <button class="btn sm" onclick={rewrite} title="Start a batch that rewrites each page of this bundle"><Icon name="repeat" size={14} /> Rewrite these pages</button>
    {/if}
  </div>
  <p class="muted lead">Open any Decaynet page bundle (an export, an agent's output, a work queue) to read it as articles, check it against the site's vocabulary, and see it on the map. Nothing is sent anywhere but this server.</p>

  <div class="inputs card card-pad">
    <div class="row wrap gap">
      <label class="btn sm">
        <Icon name="file" size={14} /> Open files
        <input type="file" multiple accept=".json,.jsonl,.md,application/json" onchange={(e) => files(e.currentTarget.files)} hidden />
      </label>
      <span class="small muted">or drop .json bundles (several are combined the way Decaynet's import does) and an images .md here</span>
      <span class="grow"></span>
      {#if site}
        <form class="row gap" onsubmit={fromSite}>
          <input type="text" class="code slug" bind:value={slug} placeholder="a page's slug on the site" />
          <button class="btn sm" type="submit" disabled={loadingSlug || !slug.trim()}>Open</button>
        </form>
      {/if}
    </div>
    <details bind:open={showSource}>
      <summary class="small muted">{text.trim() ? "Edit the JSON" : "Paste JSON"}</summary>
      <textarea class="code" rows="12" bind:value={text} spellcheck="false" placeholder={'{ "sources": [...], "pages": [...] }'}></textarea>
      <textarea class="code" rows="4" bind:value={images} spellcheck="false" placeholder="Optional: the images file (## Image 1 …)"></textarea>
    </details>
    {#if !text.trim()}
      <p class="small muted">Nothing open yet.</p>
    {/if}
  </div>

  {#if parsed && !parsed.bundle}
    <div class="card card-pad"><p class="err-text">Not a bundle: {parsed.error}</p></div>
  {:else if report}
    <div class="card card-pad">
      <div class="row wrap gap rules">
        <span class="small muted">Vocabulary: {vocab.origin}</span>
        <span class="grow"></span>
        <label class="small">Words a page needs <input type="number" min="0" step="50" bind:value={minWords} /></label>
      </div>
      <CheckReport {report} />
    </div>
    {#if editing}
      <PageEditor bundle={text} vocabulary={vocab} onsave={applyEdit} oncancel={() => (editing = false)} />
    {:else}
      <ArticleView bundle={text} {images} {place} site={site || null} vocabulary={vocab} />
    {/if}
  {/if}
</div>

<style>
  .viewer.dragging {
    outline: 2px dashed var(--accent);
    outline-offset: 4px;
  }
  .head {
    gap: 8px;
  }
  .lead {
    margin: 4px 0 12px;
  }
  .inputs {
    display: grid;
    gap: 10px;
    margin-bottom: 12px;
  }
  .gap {
    gap: 8px;
  }
  .slug {
    min-height: 34px;
    padding: 4px 8px;
    border: 1px solid var(--border-strong);
    border-radius: var(--radius-sm);
    background: var(--surface);
    color: var(--text);
    width: 220px;
    max-width: 100%;
  }
  textarea.code {
    width: 100%;
    font-family: var(--mono);
    font-size: 0.78rem;
    margin-top: 8px;
    border: 1px solid var(--border-strong);
    border-radius: var(--radius-sm);
    background: var(--code-bg);
    color: var(--text);
    padding: 8px;
  }
  .rules {
    margin-bottom: 8px;
  }
  .rules input {
    width: 80px;
    margin-left: 4px;
  }
  .card + :global(.card),
  .card + :global(.pagetabs) {
    margin-top: 12px;
  }
  .err-text {
    color: var(--fail);
  }
</style>
