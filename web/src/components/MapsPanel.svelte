<script lang="ts">
  /**
   * Your maps: Workbench exports (Sanborn books, plats, any map you aligned) and aerial photos
   * (the county's 1978, 1980 and 1998 flights). Nothing to run: the Sanborn, historic maps and
   * aerial photos lookups crop every one that shows the place they're asked about.
   */
  import { onDestroy, onMount } from "svelte";
  import { type CountyAerial, type Gdal, type MapEntry, type MapImport, type MapKind, type MapMeta, api } from "../lib/api";
  import { ago } from "../lib/format";
  import { attempt, toasts } from "../lib/toast.svelte";
  import Icon from "./Icon.svelte";

  const KINDS: { id: MapKind; label: string; lookup: string }[] = [
    { id: "sanborn", label: "Sanborn map", lookup: "the Sanborn lookup" },
    { id: "map", label: "Other map or plat", lookup: "the historic maps lookup" },
    { id: "aerial", label: "Aerial photograph", lookup: "the aerial photos lookup" },
  ];
  const kindOf = (k: MapKind) => KINDS.find((x) => x.id === k)!;

  let maps = $state<MapEntry[] | null>(null);
  let imports = $state<MapImport[]>([]);
  let county = $state<CountyAerial[]>([]);
  let gdal = $state<Gdal | null>(null);
  let file = $state<File | null>(null);
  let meta = $state<MapMeta>({ title: "", year: "", kind: "sanborn", description: "", citation: "", license: "" });
  let sending = $state(false);
  let editing = $state<{ id: string; meta: MapMeta } | null>(null);
  let openSkipped = $state<string | null>(null);
  let timer: ReturnType<typeof setTimeout> | undefined;
  let input = $state<HTMLInputElement>();
  let from = $state<"file" | "link">("file");
  let link = $state("");

  async function load() {
    try {
      const [m, c] = await Promise.all([api.maps(), api.countyAerials()]);
      maps = m.maps;
      imports = m.imports;
      county = c.aerials;
      gdal = c.gdal;
    } catch (err) {
      toasts.error(err);
    }
    clearTimeout(timer);
    // Check again while something is being added.
    const busy = imports.some((i) => i.state === "working") || county.some((a) => a.job && !["done", "failed"].includes(a.job.state));
    if (busy) timer = setTimeout(load, 1000);
  }
  onMount(load);
  onDestroy(() => clearTimeout(timer));

  /** A guess at the title and year from the file name: gary-sanborn-1915.zip → "gary sanborn 1915", 1915. */
  function guess(name: string) {
    if (!name) return;
    if (!meta.title.trim()) meta.title = name.replace(/\.zip$/i, "").replace(/[-_]+/g, " ");
    const year = /(1[6-9]\d\d|20\d\d)/.exec(name)?.[1];
    if (year && !meta.year) meta.year = year;
  }
  function pick(e: Event) {
    file = (e.currentTarget as HTMLInputElement).files?.[0] ?? null;
    if (file) guess(file.name);
  }
  /** The zip's name in a link: …/gary-sanborn-1915.zip?dl=0 → gary-sanborn-1915.zip. */
  function linkName(url: string) {
    try {
      const last = decodeURIComponent(new URL(url.trim()).pathname.split("/").filter(Boolean).at(-1) ?? "");
      return /\.zip$/i.test(last) ? last : "";
    } catch {
      return "";
    }
  }

  const ready = $derived(!!meta.title.trim() && (from === "file" ? !!file : /^https?:\/\/\S+$/i.test(link.trim())));

  async function add(e: SubmitEvent) {
    e.preventDefault();
    if (!ready) return;
    sending = true;
    const m = { ...meta, title: meta.title.trim() };
    const r = await attempt(() => (from === "file" ? api.addMap(file!, file!.name, m) : api.addMapFromLink(link.trim(), m)));
    sending = false;
    if (!r) return;
    toasts.show(from === "file" ? "Adding the map…" : "Downloading the zip…");
    file = null;
    link = "";
    meta = { title: "", year: "", kind: meta.kind, description: "", citation: "", license: "" };
    if (input) input.value = "";
    await load();
  }

  async function again(m: MapEntry) {
    if (!confirm(`Download “${m.title}” again from its link, and use the new sheets in place of the ones it has? What you've said about it stays.`)) return;
    if (await attempt(() => api.refreshMap(m.id))) await load();
  }

  async function save(e: SubmitEvent) {
    e.preventDefault();
    if (!editing) return;
    const r = await attempt(() => api.updateMap(editing!.id, editing!.meta));
    if (r) {
      editing = null;
      await load();
    }
  }

  async function remove(m: MapEntry) {
    if (!confirm(`Remove “${m.title}” from Your maps? Lookups stop cropping it (crops already in research results stay).`)) return;
    if (await attempt(() => api.removeMap(m.id))) await load();
  }

  async function addCounty(a: CountyAerial) {
    const mb = Math.round(a.size / 1e6);
    const note = a.size > 4e9 ? `\n\nIt's ${(a.size / 1e9).toFixed(1)} GB: the download and the conversion take a while, and the converted copy takes a few GB of disk.` : "";
    if (!confirm(`Download ${a.county} County's ${a.year} aerials (${mb.toLocaleString()} MB) and convert them with GDAL?${note}`)) return;
    if (await attempt(() => api.addCountyAerial(a.key))) await load();
  }

  const working = $derived(imports.filter((i) => i.state === "working"));
  const finished = $derived(imports.filter((i) => i.state !== "working").slice(-3).reverse());
  const sheets = (m: MapEntry) => `${m.sheets.length} sheet${m.sheets.length === 1 ? "" : "s"}`;
  const size = (n: number) => (n >= 1e9 ? `${(n / 1e9).toFixed(1)} GB` : `${Math.round(n / 1e6)} MB`);
  const jobBusy = (a: CountyAerial) => !!a.job && !["done", "failed"].includes(a.job.state);
</script>

<p class="muted small">
  Maps you've put together yourself, and aerial photos. Export a book from the Decaynet Workbench (with <b>Put the scans in the export too</b> ticked) and add the zip here, saying what it is and how to
  cite it. From then on, whenever a lookup is asked about a place one of its sheets covers, it crops the sheet there, north up, next to what it finds online. Sanborn maps come back in the Sanborn lookup, other
  maps in the historic maps lookup, and aerials in the aerial photos lookup. Nothing to add to a pipeline.
</p>

<form class="card card-pad form" onsubmit={add}>
  <div class="row gap from" role="tablist">
    <button type="button" role="tab" class="btn sm" class:primary={from === "file"} aria-selected={from === "file"} onclick={() => (from = "file")}>From a file</button>
    <button type="button" role="tab" class="btn sm" class:primary={from === "link"} aria-selected={from === "link"} onclick={() => (from = "link")}>From a link</button>
  </div>
  {#if from === "file"}
    <label class="field">
      Zip <span class="hint">a Workbench export (its alignment files place each sheet; parts you cut out as sub-maps are cropped from the sub-map), or a GeoTIFF with its .tfw</span>
      <input bind:this={input} type="file" accept=".zip,application/zip" onchange={pick} />
    </label>
  {:else}
    <label class="field">
      Link to the zip
      <span class="hint">downloaded straight onto the machine DecayHarness runs on, not through your browser. A direct link, or a Dropbox, Google Drive or GitHub share link. The map remembers it, for Download again after you re-export.</span>
      <input type="url" bind:value={link} onchange={() => guess(linkName(link))} placeholder="https://www.dropbox.com/…/gary-sanborn-1915.zip?dl=0" />
    </label>
  {/if}
  <div class="grid">
    <label class="field">Title <span class="hint">what's cited</span><input type="text" bind:value={meta.title} required placeholder="Sanborn Fire Insurance Map of Gary, Indiana, 1915" /></label>
    <label class="field">What it is
      <select bind:value={meta.kind}>
        {#each KINDS as k (k.id)}<option value={k.id}>{k.label}</option>{/each}
      </select>
    </label>
    <label class="field">Year <span class="hint">what it shows</span><input type="text" bind:value={meta.year} placeholder="1915" /></label>
    <label class="field">Licence<input type="text" bind:value={meta.license} placeholder="Public domain" /></label>
  </div>
  <label class="field">Citation <span class="hint">how to cite it in an article</span><input type="text" bind:value={meta.citation} placeholder="Sanborn Map Company, Insurance Maps of Gary, Lake County, Indiana, vol. 1 (1915). Library of Congress." /></label>
  <label class="field">Description<textarea rows="2" bind:value={meta.description} placeholder="Sheets 12–30 assembled and aligned in the Workbench."></textarea></label>
  <div class="row">
    <span class="small muted grow">{from === "file" && file ? `${file.name}, ${size(file.size)}. It goes to ${kindOf(meta.kind).lookup}.` : from === "link" && link.trim() ? `It goes to ${kindOf(meta.kind).lookup}.` : ""}</span>
    <button class="btn primary" disabled={sending || !ready}>{#if sending}<span class="spinner"></span>{/if} Add the map</button>
  </div>
</form>

{#each working as i (i.id)}
  <div class="card card-pad row gap job"><span class="spinner"></span><b>{i.title}</b><span class="small muted grow">{i.message}</span></div>
{/each}
{#each finished as i (i.id)}
  <div class="card card-pad job" class:failed={i.state === "failed"}>
    <div class="row gap"><Icon name={i.state === "failed" ? "warn" : "check"} size={14} /><b>{i.title}</b><span class="small grow">{i.message}</span></div>
    {#if i.skipped?.length}
      <ul class="small muted skipped">{#each i.skipped as s (s.name)}<li><code>{s.name}</code>: {s.why}</li>{/each}</ul>
    {/if}
  </div>
{/each}

{#if maps === null}
  <div class="empty"><div class="spinner" style="margin:auto"></div></div>
{:else if !maps.length}
  <div class="empty muted">No maps yet.</div>
{:else}
  <ul class="maps">
    {#each maps as m (m.id)}
      <li class="card map">
        <div class="row wrap gap">
          <b class="grow">{m.title}</b>
          <span class="badge">{kindOf(m.kind).label}</span>
          {#if m.year}<span class="small">{m.year}</span>{/if}
          <span class="small muted">{sheets(m)} · added {ago(Date.parse(m.added))}</span>
          <button class="btn sm ghost" onclick={() => (editing = editing?.id === m.id ? null : { id: m.id, meta: { title: m.title, year: m.year ?? "", kind: m.kind, description: m.description ?? "", citation: m.citation ?? "", license: m.license ?? "" } })}><Icon name="edit" size={14} /> Edit</button>
          {#if m.url}<button class="btn sm ghost" title="Fetch the zip from its link again, for a re-export" onclick={() => again(m)}><Icon name="download" size={14} /> Download again</button>{/if}
          <button class="btn sm ghost" onclick={() => remove(m)}><Icon name="trash" size={14} /></button>
        </div>
        {#if m.url}<div class="small muted ellipsis">From <a href={m.url} target="_blank" rel="noopener">{m.url}</a>{m.updated ? ` · downloaded again ${ago(Date.parse(m.updated))}` : ""}</div>{/if}
        {#if m.citation}<div class="small muted">Cite: {m.citation}</div>{/if}
        {#if m.description}<div class="small">{m.description}</div>{/if}
        {#if m.skipped.length}
          <button class="link small warn" onclick={() => (openSkipped = openSkipped === m.id ? null : m.id)}>{m.skipped.length} sheet{m.skipped.length === 1 ? "" : "s"} not used</button>
          {#if openSkipped === m.id}
            <ul class="small muted skipped">{#each m.skipped as s (s.name)}<li><code>{s.name}</code>: {s.why}</li>{/each}</ul>
          {/if}
        {/if}
        {#if editing?.id === m.id}
          <form class="form edit" onsubmit={save}>
            <div class="grid">
              <label class="field">Title<input type="text" bind:value={editing.meta.title} required /></label>
              <label class="field">What it is
                <select bind:value={editing.meta.kind}>{#each KINDS as k (k.id)}<option value={k.id}>{k.label}</option>{/each}</select>
              </label>
              <label class="field">Year<input type="text" bind:value={editing.meta.year} /></label>
              <label class="field">Licence<input type="text" bind:value={editing.meta.license} /></label>
            </div>
            <label class="field">Citation<input type="text" bind:value={editing.meta.citation} /></label>
            <label class="field">Description<textarea rows="2" bind:value={editing.meta.description}></textarea></label>
            <div class="row gap"><span class="grow"></span><button type="button" class="btn ghost" onclick={() => (editing = null)}>Cancel</button><button class="btn primary">Save</button></div>
          </form>
        {/if}
      </li>
    {/each}
  </ul>
{/if}

<section class="card card-pad county">
  <div class="field">
    <b>The county's 20th-century aerials</b>
    <span class="hint">
      Lake County, Indiana's countywide flights. The county offers them only as downloads in ECW, a format that needs GDAL with ECW support, which comes with QGIS. Each is downloaded once and converted
      once; after that the aerial photos lookup crops it at every place in the county.
    </span>
  </div>
  {#if gdal}
    {#if gdal.ecw}
      <p class="small"><Icon name="check" size={14} /> Using {gdal.version ?? "GDAL"}{gdal.dir ? ` from ${gdal.dir}` : ""}.</p>
    {:else}
      <p class="small warn"><Icon name="warn" size={14} /> {gdal.why ?? "No GDAL with ECW support found"}. Install QGIS (its GDAL reads ECW), or set <code>DECAYHARNESS_GDAL</code> to the folder <code>gdalwarp</code> is in, then restart DecayHarness.</p>
    {/if}
  {/if}
  <ul class="aerials">
    {#each county as a (a.key)}
      <li class="row wrap gap">
        <b>{a.county} County, {a.year}</b>
        <span class="small muted">{size(a.size)}</span>
        <span class="grow small" class:warn={a.job?.state === "failed"}>
          {#if a.added && !jobBusy(a)}
            <Icon name="check" size={14} /> Added
          {:else if a.job}
            {a.job.message}
          {/if}
        </span>
        {#if jobBusy(a)}
          <progress max="1" value={a.job!.progress}></progress>
        {:else if !a.added}
          <button class="btn sm" disabled={!gdal?.ecw} onclick={() => addCounty(a)}><Icon name="download" size={14} /> {a.job?.state === "failed" ? "Try again" : "Add"}</button>
        {/if}
      </li>
    {/each}
  </ul>
</section>

<style>
  .grid {
    display: grid;
    grid-template-columns: repeat(auto-fill, minmax(220px, 1fr));
    gap: 8px 12px;
  }
  .gap {
    gap: 8px;
  }
  .from {
    margin-bottom: 4px;
  }
  .ellipsis {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .job {
    margin: 8px 0;
    padding: 10px 14px;
  }
  .job.failed {
    border-color: var(--red, #c33);
  }
  .maps,
  .aerials {
    list-style: none;
    margin: 8px 0;
    padding: 0;
    display: grid;
    gap: 8px;
  }
  .map {
    padding: 10px 14px;
    display: grid;
    gap: 4px;
  }
  .skipped {
    margin: 4px 0 0;
    padding-left: 18px;
  }
  .edit {
    margin-top: 10px;
    border-top: 1px solid var(--border);
    padding-top: 10px;
  }
  .county {
    margin-top: 16px;
  }
  .aerials li {
    align-items: center;
    padding: 6px 0;
    border-top: 1px solid var(--border);
  }
  .warn {
    color: var(--amber, #b26b00);
  }
  .link {
    background: none;
    border: 0;
    padding: 0;
    cursor: pointer;
    text-align: left;
    text-decoration: underline;
  }
  progress {
    width: 160px;
  }
</style>
