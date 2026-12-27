<script lang="ts">
  /**
   * The Research tab: what lookups found for this article, once each, kept out
   * of the article and the conversation until a person uses it; and the run's
   * variables (names, addresses, search terms…), which can be changed by hand.
   */
  import { onDestroy, onMount } from "svelte";
  import { type BackgroundJob, type ResearchAgain, type ResearchDigest, type ResearchHit, type RunVars, type TimelineRow, api } from "../lib/api";
  import { copyText } from "../lib/clipboard";
  import { ago, md } from "../lib/format";
  import { live } from "../lib/live.svelte";
  import { attempt, toasts } from "../lib/toast.svelte";
  import Icon from "./Icon.svelte";
  import Marked from "./Marked.svelte";

  let { runId, onchanged }: { runId: string; onchanged?: () => void } = $props();

  let hits = $state<ResearchHit[] | null>(null);
  let digest = $state<ResearchDigest | null>(null);
  /** In a run of several subjects: each one's line, and the one shown. */
  let subjects = $state<{ id: string; name: string; flow?: string; summary: string; results?: number }[]>([]);
  /** Every result of every subject, and Look it all up again as it goes. */
  let total = $state(0);
  let again = $state<ResearchAgain | null>(null);
  /** Library of Congress searches still going on in the background. */
  let background = $state<BackgroundJob[]>([]);
  /** Every result: shown 200 at a time (they're all there; a phone can't draw 5,000 at once). */
  let showN = $state(200);
  /** The larger historic maps (county, state, world), folded by scale: how many of each are shown once opened. */
  let scaleN = $state<Record<string, number>>({});
  /** Variables whose every value is shown (scope|name). */
  let openVals = $state(new Set<string>());
  let poll: ReturnType<typeof setTimeout> | null = null;
  let subject = $state("");
  /** RESEARCH.md, every subject's readback as one page. */
  let page = $state<string | null>(null);
  /** What to read first, every result, or the whole readback as one page. */
  let view = $state<"first" | "all" | "page">("first");
  let vars = $state<RunVars>({});
  let filter = $state("");
  let source = $state("");
  let showDismissed = $state(false);
  let busy = $state<string | null>(null);
  /** A hit being added to the page as a name, address or fact. */
  let adding = $state<{ id: string; action: "name" | "address" | "fact"; value: string; key: string; from: string } | null>(null);
  /** Variables being edited: scope → name → text (a value a line). */
  let drafts = $state<Record<string, Record<string, string>>>({});
  let newVar = $state({ name: "", values: "" });

  async function load() {
    try {
      const [r, v] = await Promise.all([api.research(runId, subject || undefined), api.vars(runId)]);
      // Once each, whatever the file holds: a repeated id would take the tab down.
      const seen = new Set<string>();
      hits = r.hits.filter((h) => !seen.has(h.id) && !!seen.add(h.id));
      digest = r.digest;
      subjects = r.subjects.map((x) => ({ ...x, id: x.id ?? x.name }));
      total = r.total;
      again = r.again;
      background = r.background ?? [];
      if (view === "page") page = await api.researchMarkdown(runId);
      if (!subject && r.digest.subject) subject = r.digest.subject;
      if (poll) clearTimeout(poll);
      poll = again?.state === "working" || background.length ? setTimeout(load, 3000) : null;
      vars = v.vars;
    } catch (err) {
      toasts.error(err);
    }
  }
  onMount(load);
  let timer: ReturnType<typeof setTimeout> | null = null;
  const off = live.subscribe((e) => {
    const mine = ((e.type === "research" || e.type === "vars") && e.runId === runId) || (e.type === "log" && e.entry.runId === runId && (e.entry.kind === "lookup" || e.entry.kind === "vars"));
    if (!mine) return;
    if (timer) clearTimeout(timer);
    timer = setTimeout(load, 300);
  });
  onDestroy(() => {
    off();
    if (timer) clearTimeout(timer);
    if (poll) clearTimeout(poll);
  });

  /** Pick a subject: its results load (a big run's aren't all sent at once). */
  function pick(id: string) {
    subject = id;
    showN = 200;
    void load();
  }

  const emptySubjects = $derived(subjects.filter((s) => s.results === 0).length);
  async function lookAgain(onlyEmpty: boolean) {
    const n = onlyEmpty ? emptySubjects : Math.max(1, subjects.length);
    if (!confirm(`Look everything up again for ${n} subject${n === 1 ? "" : "s"}? Pages already fetched come from the cache; nothing is saved into the article.`)) return;
    busy = "again";
    const r = await attempt(() => api.researchAgain(runId, onlyEmpty));
    busy = null;
    if (r) await load();
  }

  const YOURS = "__yours";
  const SCALES = [
    { scale: "region", label: "Historic maps of the county or region" },
    { scale: "state", label: "Historic maps of the state" },
    { scale: "world", label: "Historic maps of the country or the world" },
  ];
  const largeScale = (h: ResearchHit) => typeof h.item.data?.scale === "string" && h.item.data.scale !== "town";
  const area = (h: ResearchHit) => (typeof h.item.data?.area_km2 === "number" ? (h.item.data.area_km2 as number) : Infinity);
  const yoursCount = $derived((hits ?? []).filter((h) => h.item.data?.yours).length);
  const sources = $derived([...new Map((hits ?? []).map((h) => [h.source, h.sourceTitle])).entries()]);
  const shown = $derived(
    (hits ?? [])
      .filter((h) => showDismissed || !h.dismissed)
      .filter((h) => subjects.length < 2 || !subject || h.subject === subject)
      .filter((h) => !source || (source === YOURS ? !!h.item.data?.yours : h.source === source))
      .filter((h) => {
        if (!filter.trim()) return true;
        const t = `${h.item.title} ${h.item.text ?? ""} ${h.terms.join(" ")} ${h.subject ?? ""}`.toLowerCase();
        return filter.toLowerCase().split(/\s+/).every((w) => t.includes(w));
      })
      // Your maps first; historic maps most detailed first.
      .sort(
        (a, b) =>
          Number(!!a.dismissed) - Number(!!b.dismissed) ||
          Number(!!b.item.data?.yours) - Number(!!a.item.data?.yours) ||
          (b.score ?? 0) - (a.score ?? 0) ||
          area(a) - area(b) ||
          a.first - b.first,
      ),
  );
  /** Every result but the larger historic maps, which are folded by scale below it. */
  const mainList = $derived(shown.filter((h) => !largeScale(h)));
  const scaleGroups = $derived(
    SCALES.map((g) => ({ ...g, hits: shown.filter((h) => h.item.data?.scale === g.scale) })).filter((g) => g.hits.length),
  );
  const dismissedCount = $derived((hits ?? []).filter((h) => h.dismissed).length);

  async function act(h: ResearchHit, action: "cite" | "dismiss" | "restore") {
    busy = h.id;
    const r = await attempt(() => api.researchAction(runId, h.id, { action }));
    busy = null;
    if (!r) return;
    if (action === "cite" && r.cite) {
      await copyText(r.cite).catch(() => {});
      toasts.show(`${r.changes.length ? "Added to the sources. " : "Already a source. "}Copied ${r.cite}`);
      onchanged?.();
    }
    void load();
  }
  /** Mark it for its subject: every run about the subject sees it (wrong: hidden there too). */
  async function mark(h: ResearchHit, m: "relevant" | "wrong" | "used" | null) {
    busy = h.id;
    const r = await attempt(() => api.markResearch(runId, h.id, m));
    busy = null;
    if (r) void load();
  }
  function startAdding(h: ResearchHit, action: "name" | "address" | "fact") {
    const d = h.item.data ?? {};
    const value = action === "name" ? String(d.name ?? h.item.title) : action === "address" ? String(d.address ?? "") : "";
    adding = { id: h.id, action, value, key: "", from: String(d.year ?? (h.item.date ?? "").slice(0, 4)) };
  }
  async function add(e: SubmitEvent) {
    e.preventDefault();
    if (!adding) return;
    const a = adding;
    busy = a.id;
    const r = await attempt(() => api.researchAction(runId, a.id, { action: a.action, value: a.value.trim(), key: a.key.trim() || undefined, from: a.from.trim() || undefined }));
    busy = null;
    if (!r) return;
    toasts.show(r.changes.length ? `Saved as a new revision: ${r.changes.join("; ")}.` : "The page already had it.");
    adding = null;
    onchanged?.();
    void load();
  }

  function editVar(scope: string, name: string) {
    drafts = { ...drafts, [scope]: { ...drafts[scope], [name]: (vars[scope]?.[name] ?? []).join("\n") } };
  }
  async function saveVar(scope: string, name: string, remove = false) {
    const text = drafts[scope]?.[name] ?? "";
    const values = text.split("\n").map((x) => x.trim()).filter(Boolean);
    const r = await attempt(() => api.setVars(runId, scope, { [name]: remove ? null : values }));
    if (!r) return;
    vars = r.vars;
    const { [name]: _, ...rest } = drafts[scope] ?? {};
    drafts = { ...drafts, [scope]: rest };
  }
  async function addVar(e: SubmitEvent) {
    e.preventDefault();
    const name = newVar.name.trim();
    if (!/^[A-Za-z_]\w*$/.test(name)) return toasts.show("A variable's name is letters, digits and _.");
    const r = await attempt(() => api.setVars(runId, "", { [name]: newVar.values.split("\n").map((x) => x.trim()).filter(Boolean) }));
    if (r) {
      vars = r.vars;
      newVar = { name: "", values: "" };
    }
  }
  const varCount = $derived(Object.values(vars).reduce((n, s) => n + Object.keys(s).length, 0));
  const timelineTitle = $derived(
    digest?.flow === "building" ? "Tenants by year" : digest?.flow === "person" ? "Where they lived and worked" : digest?.flow === "organization" ? "Listings and locations" : "In the directories",
  );
  const foundBy = (t: TimelineRow) => (t.by === "both" ? "name + address" : t.by === "partial" ? "check: partial name" : t.by);
  /** A directory listing (one of your files): it gets the directory look and its matches marked. */
  const isDirectory = (h: ResearchHit) => h.source === "corpus";
  const dirLabel = (h: ResearchHit) => {
    const d = h.item.data ?? {};
    const year = String(d.year ?? h.item.date ?? "").slice(0, 4);
    return ["Directory", year, d.page ? `p. ${d.page}` : ""].filter(Boolean).join(" · ").replace("Directory · ", "Directory ");
  };
  /** A scanned listing's crop, every term that found it highlighted. */
  const markedImage = (url: string, terms: string[]) =>
    /^\/api\/corpus\/[^/]+\/listing\//.test(url) && terms.length ? `${url.split("?")[0]}?mark=${encodeURIComponent([...new Set(terms)].join("|"))}` : url;
  const host = (u?: string) => (u ? u.replace(/^https?:\/\/(www\.)?/, "").split("/")[0] : "");
</script>

<div class="research">

  {#if background.length}
    {@const now = background.find((b) => b.state === "working") ?? background[0]!}
    <div class="card card-pad row gap again">
      <span class="spinner"></span>
      <span class="grow small"
        >Searching the Library of Congress in the background: {now.label}{now.total > 1 ? `, ${now.done} of ${now.total}` : ""}{background.length > 1 ? ` · ${background.length - 1} more queued` : ""}. Its results appear here when each
        search is done; the run doesn't wait for them.</span
      >
    </div>
  {/if}
  {#if again?.state === "working"}
    <div class="card card-pad row gap again"><span class="spinner"></span><span class="grow small">Looking everything up again: {again.done} of {again.total} subjects{again.current ? ` (now ${again.current})` : ""}. Results appear as each subject finishes.</span></div>
  {:else if again}
    <div class="card card-pad small again" class:failed={again.state === "failed"}>{again.message}</div>
  {/if}
  {#if digest && (total || subjects.length) && again?.state !== "working"}
    <div class="row wrap gap again-row">
      <button class="btn sm" disabled={busy === "again"} onclick={() => lookAgain(false)} title="Every subject's research again, into this tab: cached pages come back at once, and nothing is saved into the article"><Icon name="repeat" size={13} /> Look it all up again</button>
      {#if emptySubjects && emptySubjects < subjects.length}<button class="btn sm ghost" disabled={busy === "again"} onclick={() => lookAgain(true)}>Only the {emptySubjects} with no results kept</button>{/if}
      <span class="small muted grow">{total.toLocaleString()} result{total === 1 ? "" : "s"} kept{subjects.length > 1 ? ` across ${subjects.length} subjects` : ""}.</span>
    </div>
  {/if}

  {#if digest && (hits?.length || subjects.length > 1)}
    <div class="row wrap gap views" role="tablist">
      <button class="btn sm" class:primary={view === "first"} onclick={() => (view = "first")}>Read first</button>
      <button class="btn sm" class:primary={view === "all"} onclick={() => (view = "all")}>Every result ({((hits?.length ?? 0) - dismissedCount).toLocaleString()})</button>
      <button class="btn sm" class:primary={view === "page"} onclick={() => ((view = "page"), void load())} title="RESEARCH.md: every subject's readback, one after the other">Read as one page</button>
    </div>
  {/if}

  {#if view === "page"}
    <article class="card card-pad md onepage">
      {#if page === null}<div class="spinner" style="margin:auto"></div>{:else}{@html md(page)}{/if}
    </article>
  {/if}

  {#if view === "first" && subjects.length > 1}
    <div class="card subjects">
      {#each subjects as s, i (`${i}:${s.id}`)}
        <button class="subj" class:on={s.id === subject} onclick={() => pick(s.id)}>
          <b>{s.name}</b>{#if s.flow}<span class="small muted"> · {s.flow}</span>{/if}
          <span class="small muted sum">{s.summary}</span>
        </button>
      {/each}
    </div>
  {/if}

  {#if view === "first" && hits?.length && digest}
    <p class="small muted">
      What to consult, out of {digest.total} results: the directories year by year, and the results that name this subject or are at its address ({digest.rest} more under <i>Every result</i>).
      Also in the article folder as RESEARCH.md.
    </p>
    {#if digest.yours?.length}
      <section class="card card-pad">
        <h3>Your maps</h3>
        <p class="small muted">Every crop of your own maps at the place (Library › Your maps), oldest first.</p>
        <div class="strip mine">
          {#each digest.yours as y, i (`${i}:${y.id}`)}
            <figure class="yours">
              <a href={y.item.image ?? y.item.url} target="_blank" rel="noopener" title={y.item.title}>
                {#if y.item.image}<img src={y.item.image} alt={y.item.title} loading="lazy" />{/if}
              </a>
              <figcaption class="small">
                {y.item.title}{y.item.date ? ` (${y.item.date})` : ""}
                {#if !y.dismissed}
                  <button class="btn sm" disabled={busy === y.id} onclick={() => act(y, "cite")} title="Add the map to the sources and copy its [cite:…]"><Icon name="copy" size={13} /> Cite</button>
                {/if}
              </figcaption>
            </figure>
          {/each}
        </div>
      </section>
    {/if}
    {#if digest.timeline.length || digest.notListed.length}
      {@const own = digest.timeline.filter((t) => !t.also)}
      {@const also = digest.timeline.filter((t) => t.also)}
      <section class="card card-pad">
        <h3>{timelineTitle}</h3>
        {#if digest.flow === "building"}
          <p class="small muted">Who each directory lists at the building's addresses, year by year and number by number.</p>
        {/if}
        {#if own.length}
          {@render timelineTable(own)}
        {/if}
        {#if Object.keys(digest.more).length}
          <p class="small muted">Also listed: {Object.entries(digest.more).map(([y, n]) => `${n} more in ${y}`).join(", ")} (under <i>Every result</i>).</p>
        {/if}
        {#if also.length}
          <details class="also">
            <summary class="small">Also at its addresses ({also.length}): others listed there</summary>
            {@render timelineTable(also)}
          </details>
        {/if}
        {#if digest.notListed.length}
          <p class="small">
            {digest.flow === "building" ? "No one listed at these addresses" : "Not listed (neither the name nor the address)"}: {digest.notListed.map((e) => e.year).join(", ")}.
            {#if digest.flow === "building"}<span class="muted">Vacant, gone, or not yet built.</span>{/if}
          </p>
        {/if}
      </section>
    {/if}
    {#if digest.maybe?.length}
      <section class="card card-pad">
        <h3>Possible matches</h3>
        <p class="small muted">Close to a name or an address searched, but not clearly this subject: a misspelling, an OCR slip, a namesake. Check each against the scan.</p>
        <table class="timeline">
          <tbody>
            {#each digest.maybe as t, i (i)}
              {@const h = hits?.find((x) => x.id === t.hit)}
              <tr>
                <td class="year">{t.year}</td>
                <td><span class="mono"><Marked text={t.listing} marks={t.marks ?? []} /></span>{#if t.why}<div class="small muted">{t.why}</div>{/if}{#if t.image}<div><a href={t.image} target="_blank" rel="noopener"><img class="crop" src={t.image} alt={t.listing} loading="lazy" /></a></div>{/if}</td>
                <td class="small muted">{t.edition}{t.page ? `, p. ${t.page}` : ""}</td>
                <td class="acts">
                  {#if h && !h.dismissed}
                    <button class="btn sm" disabled={busy === h.id} onclick={() => act(h, "cite")} title="It is this subject: add the directory to the sources and copy the [cite:…]"><Icon name="copy" size={13} /> Cite</button>
                    <button class="btn sm ghost" disabled={busy === h.id} onclick={() => mark(h, "wrong")} title="Wrong match: hidden for this subject"><Icon name="x" size={13} /></button>
                  {/if}
                </td>
              </tr>
            {/each}
          </tbody>
        </table>
      </section>
    {/if}
    {#if digest.first.length}
      <h3 class="sec">Read first</h3>
      <ul class="hits">{#each digest.first as h, i (`${i}:${h.id}`)}{@render hitCard(h)}{/each}</ul>
    {/if}
    {#if digest.place.length}
      <h3 class="sec">At the place</h3>
      <ul class="hits">{#each digest.place as h, i (`${i}:${h.id}`)}{@render hitCard(h)}{/each}</ul>
    {/if}
    {#if digest.aerials?.length}
      <h3 class="sec">Aerial photos, year by year</h3>
      <div class="strip">
        {#each digest.aerials as a, i (`${i}:${a.id}`)}
          <a class="aerial" href={a.item.url ?? a.item.image} target="_blank" rel="noopener" title={a.item.title}>
            {#if a.item.image}<img src={a.item.image} alt={a.item.title} loading="lazy" />{/if}
            <span class="small">{(a.item.date ?? a.item.title).slice(0, 10)}</span>
          </a>
        {/each}
      </div>
    {/if}
    {#if !digest.yours?.length && !digest.timeline.length && !digest.first.length && !digest.place.length && !digest.maybe?.length && !digest.aerials?.length}
      <div class="card card-pad"><p class="muted">Nothing clearly names this subject or is at its address. Look through <button class="linklike" onclick={() => (view = "all")}>every result</button>.</p></div>
    {/if}
    {#if digest.searched.lines.length}
      <section class="card card-pad searched">
        <h3>What was searched</h3>
        <ul class="small">{#each digest.searched.lines as l, i (i)}<li>{l}</li>{/each}</ul>
      </section>
    {/if}
  {:else if view === "all"}
  <div class="row wrap gap filters">
    {#if subjects.length > 1}
      <select value={subject} onchange={(e) => pick((e.currentTarget as HTMLSelectElement).value)} title="Whose results">
        {#each subjects as s, i (`${i}:${s.id}`)}<option value={s.id}>{s.name}{s.results !== undefined ? ` (${s.results})` : ""}</option>{/each}
      </select>
    {/if}
    <input type="search" bind:value={filter} placeholder="Filter: a name, a word, a year" />
    <select bind:value={source}>
      <option value="">Every source</option>
      {#if yoursCount}<option value={YOURS}>Your maps ({yoursCount})</option>{/if}
      {#each sources as [id, title], i (`${i}:${id}`)}<option value={id}>{title}</option>{/each}
    </select>
    {#if dismissedCount}<label class="small"><input type="checkbox" bind:checked={showDismissed} /> Hidden: wrong matches ({dismissedCount})</label>{/if}
  </div>

  {#if hits === null}
    <div class="empty"><div class="spinner" style="margin:auto"></div></div>
  {:else if !hits.length}
    <div class="card card-pad">
      <p class="muted">Nothing looked up yet. Lookup stages (and agents' <code>decay_lookup</code>) put what they find here, one entry a result however many search terms found it.</p>
    </div>
  {:else if !shown.length}
    <div class="card card-pad"><p class="muted">Nothing matches.</p></div>
  {:else}
    <p class="small muted">{shown.length.toLocaleString()} of {(hits.length - dismissedCount).toLocaleString()} results{scaleGroups.length ? ` (${(shown.length - mainList.length).toLocaleString()} larger historic maps folded by scale at the end)` : ""}. Every one is a candidate: check it is about this subject before you use it. Nothing here is in the article until you cite it or add it.</p>
    <ul class="hits">
      {#each mainList.slice(0, showN) as h, i (`${i}:${h.id}`)}
        {@render hitCard(h)}
      {/each}
    </ul>
    {#if mainList.length > showN}
      <button class="btn more" onclick={() => (showN += 200)}>Show {Math.min(200, mainList.length - showN)} more ({(mainList.length - showN).toLocaleString()} not shown yet)</button>
    {/if}
    {#each scaleGroups as g (g.scale)}
      {@const n = scaleN[g.scale] ?? 200}
      <details class="scale">
        <summary>{g.label} ({g.hits.length.toLocaleString()})</summary>
        <p class="small muted">Maps that cover the place but much more besides, most detailed first.</p>
        <ul class="hits">
          {#each g.hits.slice(0, n) as h, i (`${i}:${h.id}`)}
            {@render hitCard(h)}
          {/each}
        </ul>
        {#if g.hits.length > n}
          <button class="btn more" onclick={() => (scaleN = { ...scaleN, [g.scale]: n + 200 })}>Show {Math.min(200, g.hits.length - n)} more ({(g.hits.length - n).toLocaleString()} not shown yet)</button>
        {/if}
      </details>
    {/each}
  {/if}
{/if}
  <details class="card vars">
    <summary class="row"><b class="grow">Variables</b><span class="small muted">{varCount ? `${varCount} set` : "none yet"}</span></summary>
    <div class="vars-body">
      <p class="small muted">
        What this run's stages built up (<code>vars</code> stages, a stage's <code>vars</code>): later stages read them as <code>${"{name}"}</code>, or run once per value with
        <code>for_each</code>. Change them here and retry or re-run a stage to use them. They're never written into the article.
      </p>
      {#each Object.entries(vars) as [scope, list], i (`${i}:${scope}`)}
        {#if scope}<h4 class="small">For {scope}</h4>{/if}
        <ul class="var-list">
          {#each Object.entries(list) as [name, values], i (`${i}:${name}`)}
            <li>
              <div class="row wrap">
                <code class="grow">{name}</code>
                <span class="small muted">{values.length} value{values.length === 1 ? "" : "s"}</span>
                {#if drafts[scope]?.[name] === undefined}
                  <button class="btn sm ghost" onclick={() => editVar(scope, name)} title="Edit"><Icon name="edit" size={13} /></button>
                {/if}
              </div>
              {#if drafts[scope]?.[name] !== undefined}
                <textarea rows={Math.min(10, Math.max(3, values.length + 1))} bind:value={drafts[scope]![name]} placeholder="One value a line"></textarea>
                <div class="row gap">
                  <button class="btn sm primary" onclick={() => saveVar(scope, name)}>Save</button>
                  <button class="btn sm" onclick={() => (drafts = { ...drafts, [scope]: Object.fromEntries(Object.entries(drafts[scope] ?? {}).filter(([k]) => k !== name)) })}>Cancel</button>
                  <span class="grow"></span>
                  <button class="btn sm ghost danger" onclick={() => saveVar(scope, name, true)}><Icon name="trash" size={13} /> Remove</button>
                </div>
              {:else}
                <div class="values small">{#each openVals.has(`${scope}|${name}`) ? values : values.slice(0, 30) as v, i (i)}<span class="chip-v">{v}</span>{/each}{#if values.length > 30 && !openVals.has(`${scope}|${name}`)}<button class="linklike muted" onclick={() => (openVals = new Set([...openVals, `${scope}|${name}`]))}>… {values.length - 30} more: show all</button>{/if}</div>
              {/if}
            </li>
          {/each}
        </ul>
      {/each}
      <form class="new-var" onsubmit={addVar}>
        <input type="text" bind:value={newVar.name} placeholder="New variable: extra_names" />
        <textarea rows="2" bind:value={newVar.values} placeholder="Its values, one a line"></textarea>
        <button class="btn sm" disabled={!newVar.name.trim()}><Icon name="plus" size={13} /> Add</button>
      </form>
    </div>
  </details>
</div>

{#snippet timelineTable(rows: TimelineRow[])}
  {@const building = digest?.flow === "building"}
  <table class="timeline">
    <thead><tr><th>Year</th>{#if building}<th>Address</th>{/if}<th>{building ? "Who" : "Listing"}</th><th>Where</th><th></th></tr></thead>
    <tbody>
      {#each rows as t, i (i)}
        {@const h = hits?.find((x) => x.id === t.hit)}
        {@const newYear = i === 0 || rows[i - 1]!.year !== t.year}
        <tr class:yearstart={newYear}>
          <td class="year">{newYear ? t.year : ""}</td>
          {#if building}
            <td class="mono small">{newYear || rows[i - 1]!.address !== t.address ? (t.address ?? t.number ?? "") : ""}</td>
          {/if}
          <td>
            <span class="mono"><Marked text={building && t.name ? t.name : t.listing} marks={t.marks ?? []} /></span>
            {#if !building || t.by !== "address"}<span class="badge" class:waiting={t.by === "partial"} title="What it matched">{foundBy(t)}</span>{/if}
            {#if t.image}<div><a href={t.image} target="_blank" rel="noopener"><img class="crop" src={t.image} alt={t.listing} loading="lazy" /></a></div>{/if}
          </td>
          <td class="small muted">{t.edition}{t.page ? `, p. ${t.page}` : ""}{t.section ? ` · ${t.section}` : ""}</td>
          <td class="acts">
            {#if h && !h.dismissed}
              <button class="btn sm" disabled={busy === h.id} onclick={() => act(h, "cite")} title="Add the directory to the sources and copy the [cite:…]"><Icon name="copy" size={13} /> Cite</button>
              <button class="btn sm ghost" disabled={busy === h.id} onclick={() => mark(h, "wrong")} title="Wrong match: hidden for this subject"><Icon name="x" size={13} /></button>
            {/if}
          </td>
        </tr>
      {/each}
    </tbody>
  </table>
{/snippet}

{#snippet hitCard(h: ResearchHit)}
<li class="card hit" class:dismissed={h.dismissed} class:directory={isDirectory(h)}>
  <div class="row wrap top">
    <div class="grow">
      <div class="title">
        {#if h.item.url}<a href={h.item.url} target="_blank" rel="noopener">{h.item.title}</a>{:else}{h.item.title}{/if}
      </div>
      <div class="small muted">
        {[h.item.date, h.sourceTitle, h.item.publisher, h.item.distance !== undefined ? `${h.item.distance} m away` : "", h.item.url && !h.item.cite ? host(h.item.url) : "", h.item.cite ? `cites ${h.item.cite.title}${h.item.cite.detail ? `, ${h.item.cite.detail}` : ""}` : ""].filter(Boolean).join(" · ")}
      </div>
    </div>
    {#if isDirectory(h)}<span class="badge dir" title="A listing in one of your directories">{dirLabel(h)}</span>{/if}
    {#if h.relevanceBy}<span class="badge succeeded" title={`It ${h.relevanceBy === "both" ? "names the subject, at its address" : h.relevanceBy === "name" ? "names the subject" : "is at the subject's address"}: ${h.relevanceWhy ?? ""}`}>{h.relevanceBy === "both" ? "name + address" : h.relevanceBy}</span>{/if}
    {#if h.score !== undefined}<span class="badge" title="How well it matches what was searched for">{Math.round(h.score * 100)}%</span>{/if}
    {#if h.cited}<span class="badge succeeded" title="In the bundle's sources">cited</span>{/if}
    {#if h.mark === "relevant"}<span class="badge running" title="Marked relevant: read first, in every run about this subject">relevant</span>{/if}
    {#if h.mark === "used"}<span class="badge succeeded">used</span>{/if}
  </div>
  {#if h.item.image}<a href={markedImage(h.item.image, h.terms)} target="_blank" rel="noopener"><img class={isDirectory(h) ? "crop" : "thumb"} src={markedImage(h.item.image, h.terms)} alt="" loading="lazy" /></a>{/if}
  {#if h.item.text}
    {#if isDirectory(h)}
      {@const [listing, ...rest] = h.item.text.split("\n")}
      <p class="small text"><span class="mono listing"><Marked text={listing ?? ""} marks={h.terms} /></span>{#if rest.length}<br /><span class="muted">{rest.join(" ")}</span>{/if}</p>
    {:else}
      <p class="small text">{h.item.text.length > 500 ? `${h.item.text.slice(0, 499)}…` : h.item.text}</p>
    {/if}
  {/if}
  <div class="small muted meta">
    {#if h.subject}For <b>{h.subject}</b> · {/if}found by {h.stages.map((s) => s.title).join(", ")}{#if h.terms.length}{" "}for {#each h.terms.slice(0, 8) as t, i (i)}<span class="chip-v">{t}</span>{/each}{#if h.terms.length > 8} … {h.terms.length - 8} more{/if}{/if} · {ago(h.first)}
    {#if h.used?.length}<div>Added: {h.used.join("; ")}</div>{/if}
  </div>
  {#if adding?.id === h.id}
    <form class="row wrap gap add" onsubmit={add}>
      {#if adding.action === "fact"}<input type="text" bind:value={adding.key} placeholder="Fact key: architect" />{/if}
      <input class="grow" type="text" bind:value={adding.value} placeholder={adding.action === "address" ? "The address as printed" : adding.action === "name" ? "The name" : "Its value"} />
      <input class="year" type="text" bind:value={adding.from} placeholder="From (year)" />
      <button class="btn sm primary" disabled={busy === h.id || !adding.value.trim()}>Add as {adding.action}</button>
      <button class="btn sm" type="button" onclick={() => (adding = null)}>Cancel</button>
    </form>
  {:else}
    <div class="row wrap gap actions">
      {#if !h.dismissed}
        <button class="btn sm" disabled={busy === h.id} onclick={() => act(h, "cite")} title="Add its source to the bundle and copy the [cite:…] for the article"><Icon name="copy" size={13} /> Cite</button>
        <button class="btn sm ghost" onclick={() => startAdding(h, "name")}>+ Name</button>
        <button class="btn sm ghost" onclick={() => startAdding(h, "address")}>+ Address</button>
        <button class="btn sm ghost" onclick={() => startAdding(h, "fact")}>+ Fact</button>
        <span class="grow"></span>
        <button class="btn sm ghost" class:on={h.mark === "relevant"} disabled={busy === h.id} onclick={() => mark(h, h.mark === "relevant" ? null : "relevant")} title="Read it first, in every run about this subject"><Icon name="flag" size={13} /> Relevant</button>
        <button class="btn sm ghost" disabled={busy === h.id} onclick={() => mark(h, "wrong")} title="Not about this subject: hidden here and in every other run about it"><Icon name="x" size={13} /> Wrong match</button>
      {:else}
        <span class="grow small muted">Wrong match: hidden for this subject</span>
        <button class="btn sm ghost" disabled={busy === h.id} onclick={() => mark(h, null)}>Restore</button>
      {/if}
    </div>
  {/if}
</li>
{/snippet}

<style>
  .research {
    display: grid;
    gap: 10px;
  }
  .gap {
    gap: 8px;
  }
  .vars summary {
    padding: 10px 14px;
    cursor: pointer;
  }
  .vars-body {
    padding: 0 14px 12px;
  }
  .var-list {
    list-style: none;
    margin: 0 0 8px;
    padding: 0;
    display: grid;
    gap: 8px;
  }
  .var-list textarea,
  .new-var textarea {
    width: 100%;
    font-family: var(--mono, monospace);
    font-size: 13px;
    margin: 4px 0;
  }
  .values {
    display: flex;
    flex-wrap: wrap;
    gap: 4px;
    margin-top: 4px;
  }
  .chip-v {
    display: inline-block;
    padding: 1px 6px;
    margin: 1px 2px;
    border-radius: 999px;
    border: 1px solid var(--border);
    background: var(--surface-2, transparent);
    white-space: nowrap;
    max-width: 100%;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  .new-var {
    display: grid;
    gap: 4px;
    border-top: 1px solid var(--border);
    padding-top: 8px;
  }
  .filters input[type="search"] {
    flex: 1;
    min-width: 180px;
  }
  .filters select {
    width: auto;
  }
  .hits {
    list-style: none;
    margin: 0;
    padding: 0;
    display: grid;
    gap: 8px;
  }
  .hit {
    padding: 10px 14px;
    display: grid;
    gap: 6px;
  }
  .actions .on {
    color: var(--accent-text);
    background: var(--accent-soft);
  }
  .hit.dismissed {
    opacity: 0.55;
  }
  .top {
    gap: 8px;
    align-items: flex-start;
  }
  .title {
    font-weight: 600;
    overflow-wrap: anywhere;
  }
  .text {
    margin: 0;
    white-space: pre-wrap;
    overflow-wrap: anywhere;
  }
  .thumb {
    max-width: 260px;
    max-height: 180px;
    border-radius: var(--radius-sm);
    border: 1px solid var(--border);
  }
  .add input.year {
    width: 110px;
  }
  .views {
    margin-top: 4px;
  }
  .sec {
    margin: 8px 0 0;
    font-size: 15px;
  }
  .hit.directory {
    border-left: 4px solid #e0a800;
  }
  .badge.dir {
    background: color-mix(in srgb, #ffd400 30%, var(--panel, transparent));
    border-color: #e0a800;
  }
  .listing {
    font-size: 13px;
  }
  .timeline {
    width: 100%;
    border-collapse: collapse;
    font-size: 14px;
  }
  .timeline th {
    text-align: left;
    font-weight: 600;
    font-size: 12px;
    color: var(--muted);
    border-bottom: 1px solid var(--border);
    padding: 4px 6px;
  }
  .timeline td {
    padding: 6px;
    border-bottom: 1px solid var(--border);
    vertical-align: top;
  }
  .timeline .year {
    font-weight: 600;
    white-space: nowrap;
  }
  .timeline td {
    border-bottom-color: color-mix(in srgb, var(--border) 50%, transparent);
  }
  .timeline tr.yearstart td {
    border-top: 1px solid var(--border);
  }
  .also {
    margin-top: 8px;
  }
  .searched ul {
    margin: 4px 0 0;
    padding-left: 18px;
  }
  .timeline .acts {
    white-space: nowrap;
    text-align: right;
  }
  .mono {
    font-family: var(--mono, monospace);
  }
  .crop {
    max-width: 420px;
    max-height: 90px;
    margin-top: 4px;
    border: 1px solid var(--border);
    border-radius: var(--radius-sm);
    background: #fff;
  }
  .linklike {
    background: none;
    border: 0;
    padding: 0;
    color: var(--accent);
    cursor: pointer;
    text-decoration: underline;
  }
  .add input.grow {
    min-width: 160px;
  }
  .again {
    margin: 8px 0;
    padding: 10px 14px;
  }
  .again.failed {
    border-color: var(--red, #c33);
  }
  .again-row {
    align-items: center;
    margin: 8px 0;
  }
  .more {
    width: 100%;
    margin: 8px 0;
  }
  .subjects {
    display: flex;
    flex-direction: column;
    padding: 4px;
    gap: 2px;
  }
  .subj {
    all: unset;
    cursor: pointer;
    display: flex;
    flex-wrap: wrap;
    gap: 4px 6px;
    align-items: baseline;
    padding: 6px 10px;
    border-radius: 6px;
  }
  .subj:hover {
    background: var(--bg-2, rgba(127, 127, 127, 0.08));
  }
  .subj.on {
    background: var(--accent-bg, rgba(80, 120, 255, 0.12));
  }
  .subj .sum {
    flex-basis: 100%;
  }
  .yours {
    margin: 0;
    display: flex;
    flex-direction: column;
    gap: 4px;
    max-width: 260px;
  }
  .yours img {
    width: 260px;
    height: 260px;
    object-fit: cover;
    border-radius: 4px;
    border: 1px solid var(--border, #ddd);
  }
  .yours figcaption {
    display: flex;
    flex-direction: column;
    align-items: flex-start;
    gap: 4px;
  }
  details.scale {
    margin-top: 12px;
  }
  details.scale > summary {
    cursor: pointer;
    font-weight: 600;
    padding: 6px 0;
  }
  .strip {
    display: flex;
    gap: 8px;
    overflow-x: auto;
    padding-bottom: 6px;
  }
  .aerial {
    display: flex;
    flex-direction: column;
    align-items: center;
    gap: 2px;
    flex: none;
    text-decoration: none;
  }
  .aerial img {
    width: 120px;
    height: 120px;
    object-fit: cover;
    border-radius: 4px;
    border: 1px solid var(--line, #ddd);
  }
</style>
