<script lang="ts">
  /** A page bundle as a reader would see the page on Decaynet. */
  import {
    type Bundle,
    type BundlePage,
    addressesOf,
    articleOf,
    bannersOf,
    conditionsOf,
    factsOf,
    linksOf,
    namesOf,
    pageName,
    parseBundleText,
    shapesOf,
    tagsOf,
    wordCount,
  } from "$core/bundle";
  import { showDate, showRange } from "$core/fuzzydate";
  import { parseImageDoc } from "$core/imagedoc";
  import type { Place } from "$core/place";
  import { DEFAULT_VOCABULARY, type Vocabulary, kindVerbs, lookup } from "$core/vocabulary";
  import { renderArticle } from "../lib/article";
  import PlaceMap from "./PlaceMap.svelte";

  let {
    bundle: text,
    images = "",
    site = null,
    place = null,
    vocabulary = DEFAULT_VOCABULARY,
    showMap = true,
  }: { bundle: string; images?: string; site?: string | null; place?: Place | null; vocabulary?: Vocabulary; showMap?: boolean } = $props();

  const parsed = $derived(parseBundleText(text));
  const b = $derived(parsed.bundle as Bundle | null);
  let pageIndex = $state(0);
  $effect(() => {
    if (b && pageIndex >= b.pages.length) pageIndex = 0;
  });
  const page = $derived((b?.pages[pageIndex] ?? null) as BundlePage | null);
  const sources = $derived(b?.sources ?? []);
  const slugs = $derived((b?.pages ?? []).map((p) => String(p.slug ?? pageName(p))));
  const art = $derived(page ? renderArticle(page, sources, { site, pages: slugs }) : null);
  const imgs = $derived(parseImageDoc(images).images);
  const kind = $derived(page?.kind ? lookup(vocabulary.kinds, page.kind)?.entry : undefined);
  const verbs = $derived(kindVerbs(vocabulary, kind?.id ?? String(page?.kind ?? "")));
  const label = (entries: { id: string; label: string }[], v: unknown) => lookup(entries, v)?.entry.label ?? String(v ?? "");
  const conditions = $derived(page ? conditionsOf(page) : []);
  const decay = (s: unknown) => lookup(vocabulary.conditions, s)?.entry.decay ?? 0;
  const DECAY = ["#2f9e55", "#8bbf3c", "#d9a21b", "#e0782f", "#d0453a", "#7d7f86"];
  const pageShapes = $derived(page ? shapesOf(page).map((s) => s.geometry).filter(Boolean) : []);
  const words = $derived(page ? wordCount(articleOf(page).body) : 0);
  const pageUrl = (slug: unknown) => (site && slug ? `${site}/e/${encodeURIComponent(String(slug))}` : null);
  const looksLikeSlug = (t: string) => /^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(t);
  const factValue = (key: unknown, v: unknown) => {
    const f = lookup(vocabulary.facts, key)?.entry;
    const s = typeof v === "number" ? v.toLocaleString("en-US") : String(v ?? "");
    return f?.unit ? `${s} ${f.unit}` : s;
  };
</script>

{#if !b}
  <div class="card card-pad"><p class="fail-text">The bundle can't be read: {parsed.error}</p></div>
{:else if !page}
  <div class="card card-pad"><p class="muted">The bundle has no pages.</p></div>
{:else}
  {#if b.pages.length > 1}
    <div class="pagetabs" role="tablist" aria-label="Pages in this bundle">
      {#each b.pages as p, i (i)}
        <button role="tab" class="chip" class:on={i === pageIndex} aria-selected={i === pageIndex} onclick={() => (pageIndex = i)}>{pageName(p)}</button>
      {/each}
    </div>
  {/if}
  <article class="wiki card">
    <header>
      <div class="titlerow">
        <h1>{pageName(page)}</h1>
        {#if kind || page.kind}<span class="badge kind">{kind?.label ?? page.kind}</span>{/if}
        {#if page.event_type}<span class="badge">{label(vocabulary.event_types, page.event_type)}</span>{/if}
        {#if articleOf(page).status}<span class="badge status">{label(vocabulary.article_statuses, articleOf(page).status)}</span>{/if}
        {#if pageUrl(page.slug)}<a class="small" href={pageUrl(page.slug)} target="_blank" rel="noopener">on the site ↗</a>{/if}
      </div>
      {#if page.from || page.until}
        <p class="lifespan">
          {#if page.from}<span><strong>{verbs[0]}</strong> {showDate(page.from)}</span>{/if}
          {#if page.until}<span><strong>{verbs[1]}</strong> {showDate(page.until)}</span>{/if}
          {#if page.confidence}<span class="muted">({page.confidence})</span>{/if}
        </p>
      {/if}
      {#if page.summary}<p class="summary">{page.summary}</p>{/if}
      {#if art?.banners.length || bannersOf(page).length}
        <div class="banners">
          {#each bannersOf(page) as bn, i (i)}<span class="mbox inline">{bn.title ?? label(vocabulary.banners, bn.template)}{bn.note ? ` · ${bn.note}` : ""}</span>{/each}
        </div>
      {/if}
    </header>

    <div class="cols">
      <div class="prose">
        {#if art && art.toc.length > 2}
          <nav class="toc" aria-label="Contents">
            <strong>Contents</strong>
            <ol>
              {#each art.toc as t (t.id)}<li class="l{t.level}"><a href="#{t.id}">{t.text}</a></li>{/each}
            </ol>
          </nav>
        {/if}
        {#if art?.html.trim()}
          <div class="md body">{@html art.html}</div>
          <p class="small muted">{words} words</p>
        {:else}
          <p class="muted">No article text yet.</p>
        {/if}

        {#if imgs.length}
          <h3 class="sec">Images</h3>
          <div class="gallery">
            {#each imgs as im (im.n)}
              <figure>
                {#if /^https?:/.test(im.url)}
                  <a href={im.sourceUrl || im.url} target="_blank" rel="noopener"><img src={im.url} alt={im.alt} loading="lazy" referrerpolicy="no-referrer" /></a>
                {:else}
                  <div class="noimg">not a remote image</div>
                {/if}
                <figcaption>
                  <strong>{im.alt || `Image ${im.n}`}</strong>{#if im.takenDate} · {im.takenDate}{/if}
                  {#if im.description}<br /><span class="muted">{im.description}</span>{/if}
                  {#if im.problems.length}<br /><span class="warn-text">{im.problems.join("; ")}</span>{/if}
                </figcaption>
              </figure>
            {/each}
          </div>
        {/if}

        {#if art && art.refs.length}
          <h3 class="sec">References</h3>
          <ol class="refs">
            {#each art.refs.filter((r) => r.n) as r (r.n)}
              <li id="ref-{r.n}" value={r.n}>
                {#if r.source}
                  {@render source(r.source)}
                  {#if r.uses > 1}<span class="muted small"> · cited {r.uses}×</span>{/if}
                {:else}
                  <span class="fail-text">“{r.key}” isn't one of the bundle's sources</span>
                {/if}
              </li>
            {/each}
          </ol>
          {#if art.refs.some((r) => !r.n)}
            <p class="small muted">Listed but not cited:</p>
            <ul class="refs uncited">
              {#each art.refs.filter((r) => !r.n) as r (r.key)}<li>{#if r.source}{@render source(r.source)}{/if}</li>{/each}
            </ul>
          {/if}
        {/if}
      </div>

      <aside class="infobox">
        {#if showMap && (pageShapes.length || place?.center)}
          <PlaceMap {place} shapes={pageShapes} {site} height={240} />
        {/if}
        <table>
          <tbody>
            {#if kind}<tr><th>Kind</th><td>{kind.label}</td></tr>{/if}
            {#if page.from}<tr><th>{verbs[0]}</th><td>{showDate(page.from)}</td></tr>{/if}
            {#if page.until}<tr><th>{verbs[1]}</th><td>{showDate(page.until)}</td></tr>{/if}
            {#if page.district_type}<tr><th>District type</th><td>{label(vocabulary.district_types, page.district_type)}</td></tr>{/if}
            {#each addressesOf(page) as a, i (i)}
              <tr><th>{i ? "" : "Address"}</th><td>{a.raw}{#if a.from || a.until}<span class="muted"> ({showRange(a.from, a.until)})</span>{/if}</td></tr>
            {/each}
            {#each factsOf(page) as f, i (i)}
              <tr><th>{label(vocabulary.facts, f.key)}</th><td>{factValue(f.key, f.value)}{#if f.from || f.until || f.in}<span class="muted"> ({f.in ? showDate(f.in) : showRange(f.from, f.until)})</span>{/if}</td></tr>
            {/each}
          </tbody>
        </table>

        {#if conditions.length}
          <h4>Condition</h4>
          <div class="ctimeline" aria-hidden="true">
            {#each conditions as c, i (i)}<span style="background:{DECAY[decay(c.status)] ?? DECAY[0]}" title="{label(vocabulary.conditions, c.status)} {showRange(c.from, c.until)}"></span>{/each}
          </div>
          <ul class="tl">
            {#each conditions as c, i (i)}
              <li>
                <span class="dot" style="background:{DECAY[decay(c.status)] ?? DECAY[0]}"></span>
                <strong>{label(vocabulary.conditions, c.status)}</strong>
                <span class="muted">{showRange(c.from ?? c.in, c.until ?? (c.in ? c.in : undefined))}{c.confidence ? ` · ${c.confidence}` : ""}</span>
                {#if c.description}<br /><span class="small">{c.description}</span>{/if}
              </li>
            {/each}
          </ul>
        {/if}

        {#if namesOf(page).length}
          <h4>Names</h4>
          <ul class="tl">
            {#each namesOf(page) as n, i (i)}
              <li><strong>{n.name}</strong> <span class="muted">{n.type ?? ""}{n.from || n.until ? ` · ${showRange(n.from, n.until)}` : ""}</span></li>
            {/each}
          </ul>
        {/if}

        {#if linksOf(page).length}
          <h4>Links</h4>
          <ul class="tl">
            {#each linksOf(page) as l, i (i)}
              {@const t = lookup(vocabulary.link_types, l.predicate)?.entry}
              {@const href = l.target && looksLikeSlug(l.target) ? pageUrl(l.target) : null}
              <li>
                <span class="muted">{l.direction === "in" ? (t?.inverse_label ?? l.predicate) : (t?.label ?? l.predicate)}</span>
                {#if href}<a href={href} target="_blank" rel="noopener">{l.target}</a>{:else}<strong>{l.target}</strong>{/if}
                {#if l.from || l.until}<span class="muted small"> {showRange(l.from, l.until)}</span>{/if}
              </li>
            {/each}
          </ul>
        {/if}

        {#if tagsOf(page).length}
          <h4>Tags</h4>
          <div class="tags">{#each tagsOf(page) as t (t)}<span class="chip">{t}</span>{/each}</div>
        {/if}
      </aside>
    </div>
  </article>
{/if}

{#snippet source(s: import("$core/bundle").BundleSource)}
  {#if s.author}{s.author}, {/if}<em>{s.title}</em>{#if s.publisher}, {s.publisher}{/if}{#if s.published}, {showDate(s.published)}{/if}.
  {#if s.kind}<span class="chip tiny">{s.kind}</span>{/if}
  {#if s.url}<a href={s.url} target="_blank" rel="noopener" class="small">{s.url.replace(/^https?:\/\/(www\.)?/, "").slice(0, 60)}</a>{/if}
  {#if s.archive_url}<a href={s.archive_url} target="_blank" rel="noopener" class="small">(archived)</a>{/if}
  {#if s.notes}<br /><span class="small muted">{s.notes}</span>{/if}
{/snippet}

<style>
  .pagetabs {
    display: flex;
    gap: 6px;
    flex-wrap: wrap;
    margin-bottom: 10px;
  }
  .chip.on {
    background: var(--accent);
    color: var(--on-accent);
    border-color: var(--accent);
  }
  .wiki {
    padding: 18px 20px;
  }
  header {
    border-bottom: 1px solid var(--border);
    padding-bottom: 12px;
    margin-bottom: 14px;
  }
  .titlerow {
    display: flex;
    align-items: baseline;
    gap: 8px;
    flex-wrap: wrap;
  }
  h1 {
    margin: 0;
    font-family: Georgia, "Times New Roman", serif;
    font-weight: 500;
    font-size: 1.9rem;
    overflow-wrap: anywhere;
  }
  .badge {
    font-size: 0.75rem;
    padding: 2px 8px;
    border-radius: 999px;
    background: var(--bg-sunk);
    color: var(--text-2);
    font-weight: 600;
  }
  .badge.kind {
    background: var(--accent-soft);
    color: var(--accent-text);
  }
  .badge.status {
    background: var(--warn-soft);
    color: var(--warn);
  }
  .lifespan {
    display: flex;
    gap: 14px;
    flex-wrap: wrap;
    margin: 6px 0 0;
    color: var(--text-2);
  }
  .summary {
    margin: 8px 0 0;
    font-size: 1.02rem;
  }
  .banners {
    display: flex;
    gap: 6px;
    flex-wrap: wrap;
    margin-top: 8px;
  }
  .mbox.inline {
    font-size: 0.8rem;
    padding: 3px 8px;
    border-left: 3px solid var(--wait);
    background: var(--wait-soft);
    border-radius: 4px;
  }
  .cols {
    display: grid;
    grid-template-columns: minmax(0, 1fr) 300px;
    gap: 22px;
    align-items: start;
  }
  @media (max-width: 860px) {
    .cols {
      grid-template-columns: minmax(0, 1fr);
    }
    .infobox {
      order: -1;
    }
  }
  .prose {
    min-width: 0;
    line-height: 1.6;
  }
  .body :global(h3),
  .body :global(h4) {
    font-family: Georgia, "Times New Roman", serif;
    font-weight: 500;
    border-bottom: 1px solid var(--border);
    padding-bottom: 2px;
    margin: 1.2em 0 0.4em;
  }
  .body :global(sup.cite a) {
    font-size: 0.72em;
    text-decoration: none;
  }
  .body :global(sup.cite.missing a) {
    color: var(--fail);
  }
  .body :global(.wikilink) {
    color: var(--accent-text);
    border-bottom: 1px dotted currentColor;
  }
  .body :global(.mbox) {
    padding: 6px 10px;
    border-left: 3px solid var(--wait);
    background: var(--wait-soft);
    margin: 8px 0;
    border-radius: 4px;
  }
  .toc {
    float: right;
    margin: 0 0 10px 16px;
    padding: 8px 12px;
    background: var(--surface-2);
    border: 1px solid var(--border);
    border-radius: var(--radius-sm);
    font-size: 0.85rem;
    max-width: 240px;
  }
  .toc ol {
    margin: 4px 0 0;
    padding-left: 18px;
  }
  .toc .l3 {
    margin-left: 10px;
  }
  @media (max-width: 640px) {
    .toc {
      float: none;
      margin: 0 0 10px;
      max-width: none;
    }
  }
  h3.sec {
    font-family: Georgia, "Times New Roman", serif;
    font-weight: 500;
    border-bottom: 1px solid var(--border);
    margin: 1.4em 0 0.5em;
    clear: both;
  }
  .refs {
    font-size: 0.88rem;
    padding-left: 22px;
    display: grid;
    gap: 6px;
  }
  .refs li {
    overflow-wrap: anywhere;
  }
  .refs li:target {
    background: var(--accent-soft);
  }
  .chip.tiny {
    font-size: 0.68rem;
    padding: 0 6px;
    min-height: 0;
  }
  .gallery {
    display: grid;
    grid-template-columns: repeat(auto-fill, minmax(200px, 1fr));
    gap: 12px;
  }
  figure {
    margin: 0;
  }
  figure img,
  .noimg {
    width: 100%;
    aspect-ratio: 4 / 3;
    object-fit: cover;
    border-radius: var(--radius-sm);
    background: var(--bg-sunk);
    display: block;
  }
  .noimg {
    display: grid;
    place-items: center;
    color: var(--text-3);
    font-size: 0.8rem;
  }
  figcaption {
    font-size: 0.8rem;
    margin-top: 4px;
    overflow-wrap: anywhere;
  }
  .infobox {
    border: 1px solid var(--border);
    background: var(--surface-2);
    border-radius: var(--radius-sm);
    padding: 10px;
    font-size: 0.86rem;
    display: grid;
    gap: 8px;
    min-width: 0;
  }
  .infobox table {
    width: 100%;
    border-collapse: collapse;
  }
  .infobox th {
    text-align: left;
    vertical-align: top;
    padding: 3px 8px 3px 0;
    color: var(--text-2);
    font-weight: 600;
    width: 40%;
  }
  .infobox td {
    padding: 3px 0;
    overflow-wrap: anywhere;
  }
  .infobox h4 {
    margin: 4px 0 0;
    font-size: 0.8rem;
    text-transform: uppercase;
    letter-spacing: 0.04em;
    color: var(--text-3);
  }
  .ctimeline {
    display: flex;
    height: 8px;
    border-radius: 4px;
    overflow: hidden;
    gap: 1px;
  }
  .ctimeline span {
    flex: 1;
  }
  .tl {
    list-style: none;
    margin: 0;
    padding: 0;
    display: grid;
    gap: 4px;
  }
  .tl .dot {
    display: inline-block;
    width: 8px;
    height: 8px;
    border-radius: 50%;
    margin-right: 4px;
  }
  .tags {
    display: flex;
    gap: 4px;
    flex-wrap: wrap;
  }
  .fail-text {
    color: var(--fail);
  }
  .warn-text {
    color: var(--warn);
  }
</style>
