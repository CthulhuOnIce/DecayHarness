<script lang="ts">
  /**
   * Edit a page's details: its name, kind, summary, lifespan and status, and
   * its timelines (names, conditions, addresses, facts, links, tags). Hands the
   * form back to the caller, which saves it (a run) or applies it (the viewer).
   */
  import { type BundlePage, pageName, parseBundleText, sourceKey } from "$core/bundle";
  import { checkBundle } from "$core/checks";
  import { type ApplyOptions, type PageForm, applyPageEdit, changedSections, emptyRow, pageForm, sortRows } from "$core/edit";
  import { formatFuzzy, parseFuzzyDate, tryDate } from "$core/fuzzydate";
  import { type Vocabulary, kindVerbs } from "$core/vocabulary";
  import { untrack } from "svelte";
  import Icon from "./Icon.svelte";

  let {
    bundle: text,
    vocabulary,
    initialPage = 0,
    busy = false,
    onsave,
    oncancel,
  }: {
    bundle: string;
    vocabulary: Vocabulary;
    initialPage?: number;
    busy?: boolean;
    onsave: (index: number, form: PageForm, opts: ApplyOptions, note: string) => void;
    oncancel: () => void;
  } = $props();

  const parsed = $derived(parseBundleText(text).bundle);
  let index = $state(untrack(() => initialPage));
  const page = $derived((parsed?.pages[index] ?? null) as BundlePage | null);
  let original = $state<PageForm | null>(null);
  let form = $state<PageForm | null>(null);
  let keepOldName = $state(true);
  let replaceEdited = $state(true);
  let note = $state("");
  $effect(() => {
    const p = page;
    untrack(() => {
      original = p ? pageForm(p) : null;
      form = p ? pageForm(p) : null;
    });
  });

  const existing = $derived(!!(page?.id || page?.slug));
  const changed = $derived(form && original ? changedSections(original, form) : []);
  const verbs = $derived(kindVerbs(vocabulary, form?.kind));
  const sources = $derived((parsed?.sources ?? []).map((s) => ({ key: sourceKey(s), title: String(s.title ?? sourceKey(s)) })));
  const DECAY = ["#2f9e55", "#8bbf3c", "#d9a21b", "#e0782f", "#d0453a", "#7d7f86"];
  const decay = (st: string) => vocabulary.conditions.find((c) => c.id === st)?.decay ?? 0;

  /** The edited bundle, checked, for this page's findings. */
  const preview = $derived.by(() => {
    if (!parsed || !form || !changed.length) return null;
    try {
      const res = applyPageEdit(parsed, index, $state.snapshot(form) as PageForm, { keepOldName, replaceEdited });
      const report = checkBundle({ bundle: res.bundle, vocabulary, rules: { min_words: 0, images: "off", min_sources: 0, min_domains: 0 } });
      const mine = report.findings.filter((f) => f.path?.startsWith(`pages[${index}]`) && (f.severity === "blocker" || f.severity === "major" || f.severity === "minor"));
      return { findings: mine, notes: res.notes, error: null as string | null };
    } catch (err) {
      return { findings: [], notes: [], error: (err as Error).message };
    }
  });

  const dateErr = (v: string) => {
    if (!v.trim()) return "";
    try {
      parseFuzzyDate(v);
      return "";
    } catch (e) {
      return (e as Error).message;
    }
  };
  const dateShow = (v: string) => {
    const d = tryDate(v);
    return d ? formatFuzzy(d) : "";
  };
  type Section = "names" | "conditions" | "addresses" | "facts" | "links";
  function add(k: Section) {
    (form![k] as unknown[]).push(emptyRow(k));
  }
  function remove(k: Section, i: number) {
    (form![k] as unknown[]).splice(i, 1);
  }
  function move(k: Section, i: number, d: -1 | 1) {
    const list = form![k] as unknown[];
    const j = i + d;
    if (j < 0 || j >= list.length) return;
    [list[i], list[j]] = [list[j], list[i]];
  }
  function sortByDate(k: Section) {
    const rows = $state.snapshot(form![k]) as { from: string; until: string; confidence: string; source: string }[];
    (form as unknown as Record<string, unknown>)[k] = sortRows(rows, (d) => tryDate(d)?.date ?? null);
  }
  /** Dates that can't be read: saving waits until they're fixed. */
  const badDates = $derived.by(() => {
    if (!form) return 0;
    const rows = [form, ...form.names, ...form.conditions, ...form.addresses, ...form.facts, ...form.links] as { from: string; until: string }[];
    return rows.reduce((n, r) => n + (dateErr(r.from) ? 1 : 0) + (dateErr(r.until) ? 1 : 0), 0);
  });

  function save() {
    if (!form) return;
    onsave(index, $state.snapshot(form) as PageForm, { keepOldName, replaceEdited }, note);
  }
</script>

{#snippet when(r: { from: string; until: string; confidence: string; source: string }, single = false)}
  <label class="d" title={dateErr(r.from) || dateShow(r.from)}>
    <span>{single ? "In" : "From"}</span>
    <input class:bad={!!dateErr(r.from)} bind:value={r.from} placeholder="year" />
  </label>
  {#if !single}
    <label class="d" title={dateErr(r.until) || dateShow(r.until)}>
      <span>Until</span>
      <input class:bad={!!dateErr(r.until)} bind:value={r.until} placeholder="ongoing" />
    </label>
  {/if}
  <label class="d">
    <span>Confidence</span>
    <select bind:value={r.confidence}>
      <option value=""></option>
      {#each vocabulary.confidences as c (c)}<option value={c}>{c}</option>{/each}
    </select>
  </label>
  <label class="d src">
    <span>Source</span>
    <select bind:value={r.source}>
      <option value="">none</option>
      {#if r.source && !sources.some((s) => s.key === r.source)}<option value={r.source}>{r.source} (not in the bundle)</option>{/if}
      {#each sources as s (s.key)}<option value={s.key}>{s.title.length > 40 ? s.title.slice(0, 39) + "…" : s.title}</option>{/each}
    </select>
  </label>
{/snippet}

{#snippet rowTools(k: Section, i: number, n: number)}
  <div class="tools">
    <button type="button" class="btn ghost icon sm" disabled={i === 0} onclick={() => move(k, i, -1)} aria-label="Move up">↑</button>
    <button type="button" class="btn ghost icon sm" disabled={i === n - 1} onclick={() => move(k, i, 1)} aria-label="Move down">↓</button>
    <button type="button" class="btn ghost icon sm danger" onclick={() => remove(k, i)} aria-label="Remove"><Icon name="x" size={14} /></button>
  </div>
{/snippet}

{#if !parsed}
  <div class="card card-pad"><p class="err">The bundle can't be read, so its details can't be edited. Fix the JSON in the Bundle tab.</p></div>
{:else if form}
  <div class="editor">
    {#if parsed.pages.length > 1}
      <div class="row wrap gap">
        <span class="small muted">Page</span>
        {#each parsed.pages as p, i (i)}
          <button type="button" class="chip" class:on={i === index} disabled={changed.length > 0 && i !== index} title={changed.length && i !== index ? "Save or cancel this page's changes first" : ""} onclick={() => (index = i)}>{pageName(p)}</button>
        {/each}
      </div>
    {/if}

    <section class="card card-pad">
      <h3>Identity</h3>
      <div class="grid">
        <label class="f wide">Name<input bind:value={form.name} placeholder="Palace Theater" /></label>
        <label class="f">
          Kind
          <select bind:value={form.kind}>
            <option value="">(none)</option>
            {#if form.kind && !vocabulary.kinds.some((k) => k.id === form!.kind)}<option value={form.kind}>{form.kind} (not a kind)</option>{/if}
            {#each vocabulary.kinds as k (k.id)}<option value={k.id}>{k.label}</option>{/each}
          </select>
        </label>
        <label class="f">
          Article status
          <select bind:value={form.status}>
            <option value="">(none)</option>
            {#each vocabulary.article_statuses as st (st.id)}<option value={st.id}>{st.label}</option>{/each}
          </select>
        </label>
        <label class="f wide">Summary<textarea rows="2" bind:value={form.summary} placeholder="One line: what it is, where, and the one thing that makes it notable."></textarea></label>
        <label class="f" title={dateErr(form.from)}>
          {verbs[0]} <span class="hint">{dateShow(form.from)}</span>
          <input class:bad={!!dateErr(form.from)} bind:value={form.from} placeholder="1925, 1920s, c. 1925, May 1925" />
        </label>
        <label class="f" title={dateErr(form.until)}>
          {verbs[1]} <span class="hint">{dateShow(form.until)}</span>
          <input class:bad={!!dateErr(form.until)} bind:value={form.until} placeholder="(still there)" />
        </label>
        <label class="f">
          Lifespan confidence
          <select bind:value={form.confidence}>
            <option value=""></option>
            {#each vocabulary.confidences as c (c)}<option value={c}>{c}</option>{/each}
          </select>
        </label>
        {#if form.kind === "event" || form.event_type}
          <label class="f">
            Event type
            <select bind:value={form.event_type}>
              <option value="">(none)</option>
              {#each vocabulary.event_types as e (e.id)}<option value={e.id}>{e.label}</option>{/each}
            </select>
          </label>
        {/if}
        {#if form.kind === "district" || form.district_type}
          <label class="f">
            District type
            <select bind:value={form.district_type}>
              <option value="">(none)</option>
              {#each vocabulary.district_types as e (e.id)}<option value={e.id}>{e.label}</option>{/each}
            </select>
          </label>
        {/if}
      </div>
      {#if original && form.name.trim() && original.name && form.name.trim() !== original.name}
        <label class="check small"><input type="checkbox" bind:checked={keepOldName} /> Keep “{original.name}” as a historic name</label>
      {/if}
    </section>

    <section class="card card-pad">
      <div class="sec-head">
        <h3>Conditions <span class="hint">what it was doing or suffering, in order, ending at its real fate</span></h3>
        <button type="button" class="btn ghost sm" onclick={() => sortByDate("conditions")}>Sort by date</button>
      </div>
      {#if form.conditions.length}
        <div class="bar" aria-hidden="true">{#each form.conditions as c, i (i)}<span style="background:{DECAY[decay(c.status)] ?? DECAY[0]}" title={c.status}></span>{/each}</div>
      {/if}
      {#each form.conditions as c, i (i)}
        <div class="rowform">
          <label class="d">
            <span>Status</span>
            <select bind:value={c.status}>
              <option value=""></option>
              {#if c.status && !vocabulary.conditions.some((x) => x.id === c.status)}<option value={c.status}>{c.status} (not a condition)</option>{/if}
              {#each vocabulary.conditions as x (x.id)}<option value={x.id}>{x.label}</option>{/each}
            </select>
          </label>
          {@render when(c)}
          <label class="d grow"><span>Description</span><input bind:value={c.description} placeholder="optional" /></label>
          {@render rowTools("conditions", i, form.conditions.length)}
        </div>
      {/each}
      <button type="button" class="btn sm" onclick={() => add("conditions")}><Icon name="plus" size={14} /> Condition</button>
    </section>

    <section class="card card-pad">
      <div class="sec-head">
        <h3>Names <span class="hint">what it was called, and when</span></h3>
        <button type="button" class="btn ghost sm" onclick={() => sortByDate("names")}>Sort by date</button>
      </div>
      {#each form.names as n, i (i)}
        <div class="rowform">
          <label class="d grow"><span>Name</span><input bind:value={n.name} /></label>
          <label class="d">
            <span>Type</span>
            <select bind:value={n.type}>
              <option value=""></option>
              {#each vocabulary.name_types as t (t)}<option value={t}>{t}</option>{/each}
            </select>
          </label>
          {@render when(n)}
          {@render rowTools("names", i, form.names.length)}
        </div>
      {/each}
      <button type="button" class="btn sm" onclick={() => add("names")}><Icon name="plus" size={14} /> Name</button>
    </section>

    <section class="card card-pad">
      <h3>Addresses</h3>
      {#each form.addresses as a, i (i)}
        <div class="rowform">
          <label class="d grow"><span>Address</span><input bind:value={a.raw} placeholder="791 Broadway" /></label>
          {@render when(a)}
          {@render rowTools("addresses", i, form.addresses.length)}
        </div>
      {/each}
      <button type="button" class="btn sm" onclick={() => add("addresses")}><Icon name="plus" size={14} /> Address</button>
    </section>

    <section class="card card-pad">
      <h3>Facts</h3>
      {#each form.facts as f, i (i)}
        {@const def = vocabulary.facts.find((x) => x.id === f.key)}
        <div class="rowform">
          <label class="d">
            <span>Fact</span>
            <select bind:value={f.key}>
              <option value=""></option>
              {#if f.key && !def}<option value={f.key}>{f.key} (not a fact key)</option>{/if}
              {#each vocabulary.facts as x (x.id)}<option value={x.id}>{x.label}</option>{/each}
            </select>
          </label>
          <label class="d grow"><span>Value{def?.unit ? ` (${def.unit})` : ""}</span><input bind:value={f.value} inputmode={def?.value_type === "number" ? "decimal" : "text"} /></label>
          {@render when(f)}
          {@render rowTools("facts", i, form.facts.length)}
        </div>
      {/each}
      <button type="button" class="btn sm" onclick={() => add("facts")}><Icon name="plus" size={14} /> Fact</button>
    </section>

    <section class="card card-pad">
      <h3>Links <span class="hint">to other pages, by the name a reader would use (or a slug)</span></h3>
      {#each form.links as l, i (i)}
        <div class="rowform">
          <label class="d">
            <span>Link</span>
            <select bind:value={l.predicate}>
              <option value=""></option>
              {#if l.predicate && !vocabulary.link_types.some((x) => x.id === l.predicate)}<option value={l.predicate}>{l.predicate}</option>{/if}
              {#each vocabulary.link_types as x (x.id)}<option value={x.id}>{l.direction === "in" ? (x.inverse_label ?? x.label) : x.label}</option>{/each}
            </select>
          </label>
          <label class="d grow"><span>Page</span><input bind:value={l.target} placeholder="Broadway" /></label>
          <label class="d">
            <span>Direction</span>
            <select bind:value={l.direction}><option value="out">this → it</option><option value="in">it → this</option></select>
          </label>
          <label class="d">
            <span>Its kind</span>
            <select bind:value={l.target_kind}>
              <option value=""></option>
              {#each vocabulary.kinds as k (k.id)}<option value={k.id}>{k.label}</option>{/each}
            </select>
          </label>
          {@render when(l)}
          {@render rowTools("links", i, form.links.length)}
        </div>
      {/each}
      <button type="button" class="btn sm" onclick={() => add("links")}><Icon name="plus" size={14} /> Link</button>
    </section>

    <section class="card card-pad">
      <h3>Tags</h3>
      <input class="full" value={form.tags.join(", ")} onchange={(e) => (form!.tags = e.currentTarget.value.split(",").map((x) => x.trim()).filter(Boolean))} placeholder="movie-theater, art-deco" />
    </section>

    <div class="card card-pad footer">
      {#if preview?.error}<p class="err small">{preview.error}</p>{/if}
      {#if preview?.findings.length}
        <ul class="small findings">
          {#each preview.findings.slice(0, 8) as f, i (i)}<li><span class="sev {f.severity}">{f.severity}</span> {f.issue}</li>{/each}
        </ul>
      {/if}
      {#each preview?.notes ?? [] as n (n)}<p class="small muted">{n}</p>{/each}
      {#if existing}
        <label class="check small"><input type="checkbox" bind:checked={replaceEdited} /> It's an existing site page: replace its edited sections on import (otherwise Decaynet adds to them and keeps its own name)</label>
      {/if}
      <input class="full" bind:value={note} placeholder="What you changed (shown on the revision)" />
      <div class="row wrap gap">
        <span class="small muted grow">{changed.length ? `Changed: ${changed.join(", ")}` : "No changes yet."}</span>
        <button type="button" class="btn ghost" onclick={oncancel}>Cancel</button>
        <button type="button" class="btn primary" disabled={busy || !changed.length || !!preview?.error || !form.name.trim() || badDates > 0}
          title={badDates ? `${badDates} date${badDates === 1 ? "" : "s"} can't be read` : ""} onclick={save}>Save</button>
      </div>
    </div>
  </div>
{/if}

<style>
  .editor {
    display: grid;
    gap: 12px;
  }
  h3 {
    margin: 0 0 10px;
    font-size: 1rem;
  }
  .hint {
    font-weight: 400;
    font-size: 0.78rem;
    color: var(--text-3);
  }
  .gap {
    gap: 8px;
  }
  .chip.on {
    background: var(--accent);
    color: var(--on-accent);
    border-color: var(--accent);
  }
  .grid {
    display: grid;
    grid-template-columns: repeat(3, minmax(0, 1fr));
    gap: 10px;
  }
  .wide {
    grid-column: 1 / -1;
  }
  @media (max-width: 720px) {
    .grid {
      grid-template-columns: minmax(0, 1fr);
    }
  }
  .f {
    display: grid;
    gap: 4px;
    font-size: 0.8rem;
    font-weight: 600;
    color: var(--text-2);
    min-width: 0;
  }
  input,
  textarea,
  select {
    width: 100%;
    min-height: 36px;
    padding: 4px 8px;
    border: 1px solid var(--border-strong);
    border-radius: var(--radius-sm);
    background: var(--surface);
    color: var(--text);
    font: inherit;
    font-weight: 400;
    font-size: 0.9rem;
  }
  input.bad {
    border-color: var(--fail);
    background: var(--fail-soft);
  }
  .check input {
    width: auto;
    min-height: 0;
  }
  .sec-head {
    display: flex;
    align-items: baseline;
    justify-content: space-between;
    gap: 8px;
    flex-wrap: wrap;
  }
  .rowform {
    display: flex;
    flex-wrap: wrap;
    gap: 6px 8px;
    align-items: flex-end;
    padding: 8px 0;
    border-bottom: 1px solid var(--border);
  }
  .d {
    display: grid;
    gap: 2px;
    font-size: 0.72rem;
    color: var(--text-3);
    width: 118px;
  }
  .d.grow {
    flex: 1 1 200px;
    width: auto;
  }
  .d.src {
    width: 180px;
  }
  .tools {
    display: flex;
    gap: 2px;
    margin-left: auto;
  }
  .rowform + :global(.btn),
  .bar + :global(.btn) {
    margin-top: 8px;
  }
  .bar {
    display: flex;
    height: 8px;
    border-radius: 4px;
    overflow: hidden;
    gap: 1px;
    margin-bottom: 4px;
  }
  .bar span {
    flex: 1;
  }
  .footer {
    display: grid;
    gap: 8px;
    position: sticky;
    bottom: 8px;
    z-index: 2;
    box-shadow: var(--shadow-lg);
  }
  .full {
    width: 100%;
  }
  .findings {
    margin: 0;
    padding: 0;
    list-style: none;
    display: grid;
    gap: 2px;
  }
  .sev {
    font-size: 0.66rem;
    font-weight: 700;
    text-transform: uppercase;
    padding: 1px 5px;
    border-radius: 4px;
  }
  .sev.blocker,
  .sev.major {
    background: var(--fail-soft);
    color: var(--fail);
  }
  .sev.minor {
    background: var(--warn-soft);
    color: var(--warn);
  }
  .err {
    color: var(--fail);
  }
</style>
