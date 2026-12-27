<script lang="ts">
  /**
   * Your files: CSVs and text (city directories, transcriptions, OCR) that the
   * `corpus` lookup source searches with name and address matching. A file's
   * rows are never sources themselves: what gets cited is the document the
   * file describes, with the page.
   */
  import { onMount } from "svelte";
  import { onDestroy } from "svelte";
  import { type ArchiveJob, type CorpusFile, type CorpusHit, type CorpusLink, type CorpusMeta, api } from "../lib/api";
  import Marked from "./Marked.svelte";
  import { ago } from "../lib/format";
  import { attempt, toasts } from "../lib/toast.svelte";
  import Icon from "./Icon.svelte";

  let files = $state<CorpusFile[] | null>(null);
  let links = $state<CorpusLink[]>([]);
  let linkPath = $state("");
  let linkCollection = $state("");
  let linking = $state(false);
  let stats = $state<{ files: number; units: number; collections: string[] } | null>(null);
  let picked = $state<File[]>([]);
  let collection = $state("");
  let meta = $state({ title: "", kind: "directory", publisher: "", published: "", url: "" });
  let uploading = $state(false);
  let editing = $state<{ id: string; meta: CorpusMeta } | null>(null);
  let q = $state("");
  let match = $state("auto");
  let hits = $state<CorpusHit[] | null>(null);
  let searching = $state(false);
  let searched = $state("");
  // A book from the Internet Archive, by its link.
  let iaLink = $state("");
  let iaTitle = $state("");
  let iaYear = $state("");
  let jobs = $state<ArchiveJob[]>([]);
  let poll: ReturnType<typeof setInterval> | undefined;
  async function watchJobs() {
    const r = await api.archiveJobs().catch(() => null);
    if (!r) return;
    const wasRunning = jobs.some((j) => !["done", "failed"].includes(j.state));
    jobs = r.jobs;
    const running = jobs.some((j) => !["done", "failed"].includes(j.state));
    if (wasRunning && !running) void load();
    if (!running && poll) {
      clearInterval(poll);
      poll = undefined;
    }
  }
  async function addArchive(e: SubmitEvent) {
    e.preventDefault();
    if (!iaLink.trim()) return;
    const r = await attempt(() => api.addFromArchive({ link: iaLink.trim(), ...(iaTitle.trim() ? { title: iaTitle.trim() } : {}), ...(iaYear.trim() ? { published: iaYear.trim() } : {}) }));
    if (!r) return;
    iaLink = iaTitle = iaYear = "";
    jobs = [...jobs.filter((j) => j.identifier !== r.identifier), r];
    poll ??= setInterval(watchJobs, 1500);
  }
  onMount(() => {
    void watchJobs().then(() => {
      if (jobs.some((j) => !["done", "failed"].includes(j.state))) poll ??= setInterval(watchJobs, 1500);
    });
  });
  onDestroy(() => poll && clearInterval(poll));

  async function load() {
    try {
      const [r, l] = await Promise.all([api.corpus(), api.corpusLinks()]);
      files = r.files;
      stats = r.stats;
      links = l.links;
    } catch (err) {
      toasts.error(err);
    }
  }
  onMount(load);

  async function upload(e: SubmitEvent) {
    e.preventDefault();
    if (!picked.length) return;
    uploading = true;
    let n = 0;
    for (const f of picked) {
      const title = picked.length === 1 && meta.title.trim() ? meta.title.trim() : "";
      const m: Partial<CorpusMeta> = {
        ...(title ? { title } : {}),
        ...(meta.kind ? { kind: meta.kind } : {}),
        ...(meta.publisher.trim() ? { publisher: meta.publisher.trim() } : {}),
        ...(meta.published.trim() ? { published: meta.published.trim() } : {}),
        ...(meta.url.trim() ? { url: meta.url.trim() } : {}),
      };
      const r = await attempt(async () => api.addCorpusFile({ collection: collection.trim() || undefined, name: f.name, content: await f.text(), meta: Object.keys(m).length ? m : undefined }));
      if (r) n++;
    }
    uploading = false;
    if (n) toasts.show(`Added ${n} file${n === 1 ? "" : "s"}.`);
    picked = [];
    meta = { title: "", kind: meta.kind, publisher: "", published: "", url: "" };
    void load();
  }

  // A newspaper clipping: the paper, its date and page, the clipping's own page and picture, and its text.
  let clip = $state({ paper: "", date: "", page: "", url: "", image: "", text: "" });
  let clipping = $state(false);
  async function addClipping(e: SubmitEvent) {
    e.preventDefault();
    const c = clip;
    if (!c.paper.trim() || !c.text.trim()) return;
    clipping = true;
    const title = `${c.paper.trim()}${c.date.trim() ? `, ${c.date.trim()}` : ""}${c.page.trim() ? `, p. ${c.page.trim()}` : ""}`;
    const r = await attempt(() =>
      api.addCorpusFile({
        collection: "clippings",
        name: `${title.replace(/[^\w]+/g, "-").replace(/^-|-$/g, "").toLowerCase().slice(0, 80) || "clipping"}.txt`,
        content: c.text.trim(),
        meta: {
          title,
          kind: "newspaper",
          publisher: c.paper.trim(),
          ...(c.date.trim() ? { published: c.date.trim() } : {}),
          ...(c.url.trim() ? { url: c.url.trim() } : {}),
          ...(c.image.trim() ? { image: c.image.trim() } : {}),
        },
      }),
    );
    clipping = false;
    if (!r) return;
    toasts.show(`Added the clipping from ${title}.`);
    clip = { paper: c.paper, date: "", page: "", url: "", image: "", text: "" };
    void load();
  }

  async function link(e: SubmitEvent) {
    e.preventDefault();
    if (!linkPath.trim()) return;
    linking = true;
    const r = await attempt(() => api.linkCorpusFolder(linkPath.trim(), linkCollection.trim() || undefined));
    linking = false;
    if (!r) return;
    linkPath = "";
    linkCollection = "";
    await load();
    const n = (files ?? []).filter((f) => f.collection === r.collection);
    toasts.show(n.length ? `Linked ${r.collection}: ${n.length} file${n.length === 1 ? "" : "s"}, ${n.reduce((x, f) => x + f.units, 0).toLocaleString()} rows.` : `Linked ${r.collection}, but it has no CSV or text files yet.`);
  }
  async function unlink(l: CorpusLink) {
    if (!confirm(`Stop searching ${l.path}? Its files are left as they are.`)) return;
    if (await attempt(() => api.unlinkCorpusFolder(l.path))) void load();
  }

  async function saveMeta(e: SubmitEvent) {
    e.preventDefault();
    if (!editing) return;
    const r = await attempt(() => api.describeCorpusFile(editing!.id, editing!.meta), "Saved.");
    if (r) {
      editing = null;
      void load();
    }
  }
  async function remove(f: CorpusFile) {
    if (!confirm(`Remove ${f.name} from your files? Articles that cited the document keep their sources.`)) return;
    if (await attempt(() => api.removeCorpusFile(f.id))) void load();
  }
  async function search(e: SubmitEvent) {
    e.preventDefault();
    if (!q.trim()) return;
    searching = true;
    const r = await attempt(() => api.searchCorpus({ q: q.trim(), match }));
    searching = false;
    searched = q.trim();
    hits = r?.hits ?? [];
  }
  const kb = (n: number) => (n < 1024 ? `${n} B` : n < 1024 * 1024 ? `${(n / 1024).toFixed(1)} KB` : `${(n / 1024 / 1024).toFixed(1)} MB`);
</script>

<p class="muted small">
  City directories (PolkaDot's output, or your own transcriptions), census sheets, OCR'd books, notes: CSV, TSV or text. The <code>corpus</code> lookup source (and agents' <code>decay_lookup</code>) searches them
  by name and address, so “John A. Smith” finds “Smith Jno A” and “404 W 5th Avenue” finds “404 W 5th av”. Describe each file once (what it is, who published it, when): that
  document, with the page, is what gets cited. Files can also be dropped into <code>data/corpus/&lt;collection&gt;/</code> with a <code>.source.yaml</code> beside each.
</p>

<form class="card card-pad form" onsubmit={link}>
  <div class="field">
    <b>Link a folder</b>
    <span class="hint">
      A PolkaDot output folder (<code>polkadot process … -o gary1922/</code>), a folder of them, or any folder of CSVs, on the computer DecayHarness runs on. It's searched where it is:
      every PolkaDot edition becomes a directory with its year, each listing with its crop, and new editions are picked up as they appear.
    </span>
  </div>
  <div class="row wrap gap linkrow">
    <input class="grow" type="text" bind:value={linkPath} placeholder="/home/me/directories or C:\Users\me\PolkaDot\gary1922" />
    <input type="text" bind:value={linkCollection} placeholder="Collection (default: the folder's name)" />
    <button class="btn primary" disabled={linking || !linkPath.trim()}>{#if linking}<span class="spinner"></span>{/if} Link</button>
  </div>
  {#if links.length}
    <ul class="links">
      {#each links as l (l.path)}
        <li class="row gap"><Icon name="file" size={14} /><code class="grow">{l.path}</code><span class="small muted">{l.collection}</span><button type="button" class="btn sm ghost" onclick={() => unlink(l)}>Unlink</button></li>
      {/each}
    </ul>
  {/if}
</form>

<form class="card card-pad form" onsubmit={upload}>
  <label class="field">
    Files <span class="hint">.csv, .tsv or .txt; a text file's pages can be marked with lines like <code>--- p. 213 ---</code></span>
    <input type="file" multiple accept=".csv,.tsv,.txt,.text,.md,text/*" onchange={(e) => (picked = [...((e.currentTarget as HTMLInputElement).files ?? [])])} />
  </label>
  <div class="grid">
    <label class="field">Title <span class="hint">the document{picked.length > 1 ? " (one file at a time)" : ""}</span><input type="text" bind:value={meta.title} disabled={picked.length > 1} placeholder="Polk's Gary City Directory, 1925" /></label>
    <label class="field">Kind
      <select bind:value={meta.kind}>
        <option value="directory">City directory</option>
        <option value="census">Census</option>
        <option value="book">Book</option>
        <option value="newspaper">Newspaper</option>
        <option value="record">Record</option>
        <option value="notes">Notes</option>
        <option value="">Other</option>
      </select>
    </label>
    <label class="field">Publisher<input type="text" bind:value={meta.publisher} placeholder="R. L. Polk & Co." /></label>
    <label class="field">Published<input type="text" bind:value={meta.published} placeholder="1925" /></label>
    <label class="field">Collection <span class="hint">a folder; searches can be limited to one</span><input type="text" bind:value={collection} placeholder="gary-directories" list="collections" /></label>
    <label class="field">Where it came from<input type="text" inputmode="url" bind:value={meta.url} placeholder="https://…" /></label>
  </div>
  <datalist id="collections">{#each stats?.collections ?? [] as c (c)}<option value={c}></option>{/each}</datalist>
  <div class="row">
    <span class="grow"></span>
    <button class="btn primary" disabled={uploading || !picked.length}>{#if uploading}<span class="spinner"></span>{/if} Add {picked.length > 1 ? `${picked.length} files` : "the file"}</button>
  </div>
</form>

<form class="card card-pad form" onsubmit={addClipping}>
  <h3 class="formhead">A newspaper clipping</h3>
  <p class="small muted">From Newspapers.com, NewspaperArchive or a microfilm reader: paste its text (the OCR or your transcription). It's searched for every subject like your directories, shown with the newspapers, and cited as the newspaper.</p>
  <div class="grid">
    <label class="field">Newspaper<input type="text" bind:value={clip.paper} placeholder="The Gary Post-Tribune" required /></label>
    <label class="field">Date<input type="text" bind:value={clip.date} placeholder="1925-03-14" /></label>
    <label class="field">Page<input type="text" bind:value={clip.page} placeholder="6" /></label>
    <label class="field">The clipping's page<input type="text" inputmode="url" bind:value={clip.url} placeholder="https://www.newspapers.com/article/…" /></label>
    <label class="field">Its picture <span class="hint">an image link, optional</span><input type="text" inputmode="url" bind:value={clip.image} placeholder="https://…/clipping.jpg" /></label>
  </div>
  <label class="field">Text<textarea rows="5" bind:value={clip.text} placeholder="PALACE THEATER OPENS. The new Palace on Broadway…" required></textarea></label>
  <div class="row">
    <span class="grow"></span>
    <button class="btn primary" disabled={clipping || !clip.paper.trim() || !clip.text.trim()}>{#if clipping}<span class="spinner"></span>{/if} Add the clipping</button>
  </div>
</form>

<form class="card card-pad form" onsubmit={addArchive}>
  <div class="field">
    <b>From the Internet Archive</b>
    <span class="hint">
      Paste a scanned book's link (<code>archive.org/details/…</code>) or identifier. Its OCR is downloaded with every word's place on the page and read into listings: entries put back together
      across line breaks, surnames carried down, the street guide's households given their house numbers. Each result shows the listing cut from its scan, what matched highlighted.
    </span>
  </div>
  <div class="row wrap gap linkrow">
    <input class="grow" type="text" bind:value={iaLink} placeholder="https://archive.org/details/gary-city-directory-1922-images" />
    <input type="text" bind:value={iaTitle} placeholder="Title (default: the Archive's)" />
    <input type="text" bind:value={iaYear} placeholder="Year" size="6" />
    <button class="btn primary" disabled={!iaLink.trim()}>Add</button>
  </div>
  {#if jobs.length}
    <ul class="links">
      {#each jobs as j (j.identifier)}
        <li class="row gap">
          {#if !["done", "failed"].includes(j.state)}<span class="spinner"></span>{:else}<Icon name="file" size={14} />{/if}
          <code>{j.identifier}</code>
          <span class="grow small {j.state === 'failed' ? 'err' : 'muted'}">{j.message}</span>
          {#if !["done", "failed"].includes(j.state)}<progress max="1" value={j.progress}></progress>{/if}
        </li>
      {/each}
    </ul>
  {/if}
</form>

<form class="row wrap gap search" onsubmit={search}>
  <input type="search" bind:value={q} placeholder="Try a search: John A. Smith, 404 W 5th Avenue, Palace Theatre" />
  <select bind:value={match}>
    <option value="auto">Guess</option>
    <option value="person">Person</option>
    <option value="business">Business</option>
    <option value="address">Address</option>
    <option value="text">Words</option>
  </select>
  <button class="btn" disabled={searching || !q.trim()}><Icon name="search" size={14} /> Search</button>
</form>
{#if hits}
  {#if !hits.length}
    <p class="muted small">No matches.</p>
  {:else}
    <ul class="hits">
      {#each hits as h, i (i)}
        <li class="card hit">
          <div class="row wrap"><b class="grow">{h.name ?? h.address ?? h.text.slice(0, 80)}</b><span class="badge" title={h.why}>{Math.round(h.score * 100)}%</span></div>
          <div class="small muted">{[h.file.meta.title, h.page ? `p. ${h.page}` : "", h.year].filter(Boolean).join(" · ")}</div>
          <div class="small mono"><Marked text={h.text} marks={[searched]} /></div>
          {#if h.image}<a href={api.corpusAsset(h.file.id, h.image)} target="_blank" rel="noopener"><img class="crop" src={api.corpusAsset(h.file.id, h.image)} alt="" loading="lazy" /></a>
          {:else if h.scan !== undefined}<a href={api.corpusListing(h.file.id, h.unit, [searched])} target="_blank" rel="noopener"><img class="crop" src={api.corpusListing(h.file.id, h.unit, [searched])} alt="The listing on its scan" loading="lazy" /></a>{/if}
        </li>
      {/each}
    </ul>
  {/if}
{/if}

{#if files === null}
  <div class="empty"><div class="spinner" style="margin:auto"></div></div>
{:else if !files.length}
  <div class="empty muted">No files yet.</div>
{:else}
  {#if stats}<p class="small muted">{stats.files} file{stats.files === 1 ? "" : "s"} · {stats.units.toLocaleString()} rows and passages</p>{/if}
  <ul class="files">
    {#each files as f (f.id)}
      <li class="card file">
        <div class="row wrap">
          <Icon name="file" size={15} />
          <div class="grow">
            <b>{f.meta.title}</b>
            {#if f.meta.polkadot}<span class="badge" title="A scanned directory parsed by PolkaDot">PolkaDot</span>{/if}
            {#if f.meta.archive}<span class="badge" title="A scanned book from the Internet Archive, read into listings, each cropped from its scan">Internet Archive</span>{/if}
            {#if !f.meta.archive && f.meta.units === "listings"}<span class="badge" title="Read as a directory: entries put back together across line breaks, surnames carried down">read as a directory</span>{/if}
            {#if f.linked}<span class="badge" title="Searched where it is">linked</span>{/if}
            {#if !f.described}<span class="badge" title="Say what document this is, so citations name it">{f.meta.polkadot || f.meta.archive ? "title guessed" : "not described"}</span>{/if}
            <div class="small muted">
              {[f.collection, f.name, f.type === "table" ? `${f.units} rows` : `${f.units} ${f.meta.units ?? "passages"}`, kb(f.size), f.meta.publisher, f.meta.published, `indexed ${ago(f.indexed)}`].filter(Boolean).join(" · ")}
            </div>
            {#if f.columns?.length}
              <div class="small muted">Columns: {f.columns.join(", ")}{#if f.meta.columns}{" "}· {Object.entries(f.meta.columns).map(([k, v]) => `${k} = ${v}`).join(", ")}{/if}</div>
            {/if}
          </div>
          <button class="btn sm ghost" onclick={() => (editing = { id: f.id, meta: { ...f.meta, columns: { ...(f.meta.columns ?? {}) } } })} title="Describe"><Icon name="edit" size={13} /></button>
          {#if !f.linked}<button class="btn sm ghost danger" onclick={() => remove(f)} title="Remove"><Icon name="trash" size={13} /></button>{/if}
        </div>
        {#if editing?.id === f.id}
          <form class="form edit" onsubmit={saveMeta}>
            <div class="grid">
              <label class="field">Title<input type="text" bind:value={editing.meta.title} /></label>
              <label class="field">Kind<input type="text" bind:value={editing.meta.kind} /></label>
              <label class="field">Publisher<input type="text" bind:value={editing.meta.publisher} /></label>
              <label class="field">Published<input type="text" bind:value={editing.meta.published} /></label>
              <label class="field">Where it came from<input type="text" inputmode="url" bind:value={editing.meta.url} /></label>
              <label class="field">Names are
                <select bind:value={editing.meta.names}>
                  <option value={undefined}>Guess</option>
                  <option value="person">People (surname first)</option>
                  <option value="business">Businesses</option>
                  <option value="auto">Mixed</option>
                </select>
              </label>
              {#if f.type === "table" && !f.meta.polkadot && f.columns?.length && editing.meta.columns}
                {#each ["name", "surname", "given", "address", "number", "street", "occupation", "year", "page", "note"] as role (role)}
                  <label class="field">{role[0]!.toUpperCase() + role.slice(1)} column
                    <select bind:value={editing.meta.columns[role as "name"]}>
                      <option value={undefined}>None / guess</option>
                      {#each f.columns as c (c)}<option value={c}>{c}</option>{/each}
                    </select>
                  </label>
                {/each}
              {:else if f.type === "text"}
                <label class="field">Split into
                  <select bind:value={editing.meta.units}>
                    <option value={undefined}>Guess</option>
                    <option value="lines">Lines (a directory)</option>
                    <option value="paragraphs">Paragraphs (prose)</option>
                  </select>
                </label>
              {/if}
            </div>
            <label class="field">Notes<textarea rows="2" bind:value={editing.meta.notes}></textarea></label>
            <div class="row gap"><span class="grow"></span><button class="btn" type="button" onclick={() => (editing = null)}>Cancel</button><button class="btn primary">Save</button></div>
          </form>
        {/if}
      </li>
    {/each}
  </ul>
{/if}

<style>
  .formhead {
    margin: 0 0 4px;
    font-size: 1rem;
  }
  .grid {
    display: grid;
    grid-template-columns: repeat(auto-fill, minmax(220px, 1fr));
    gap: 8px 12px;
  }
  .gap {
    gap: 8px;
  }
  .search {
    margin: 14px 0 8px;
  }
  .search input {
    flex: 1;
    min-width: 200px;
  }
  .search select {
    width: auto;
  }
  .files,
  .hits {
    list-style: none;
    margin: 8px 0;
    padding: 0;
    display: grid;
    gap: 8px;
  }
  .file,
  .hit {
    padding: 10px 14px;
  }
  .file .row {
    gap: 8px;
    align-items: flex-start;
  }
  .edit {
    margin-top: 10px;
    border-top: 1px solid var(--border);
    padding-top: 10px;
  }
  .linkrow input.grow {
    flex: 3;
    min-width: 260px;
    width: auto;
  }
  .linkrow input:not(.grow) {
    flex: 1;
    min-width: 180px;
    width: auto;
  }
  .links {
    list-style: none;
    margin: 8px 0 0;
    padding: 0;
    display: grid;
    gap: 4px;
  }
  .links code {
    overflow-wrap: anywhere;
  }
  .crop {
    display: block;
    max-width: 480px;
    max-height: 100px;
    margin-top: 6px;
    border: 1px solid var(--border);
    border-radius: var(--radius-sm);
    background: #fff;
  }
  .mono {
    font-family: var(--mono, monospace);
    white-space: pre-wrap;
    overflow-wrap: anywhere;
  }
</style>
