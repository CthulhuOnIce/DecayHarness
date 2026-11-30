<script lang="ts">
  import type { Diagnostic } from "$core/graph";
  import {
    addStage,
    loadPipeline,
    removeStage,
    renameStage,
    serialize,
    setIn,
    setLayout,
    setRoute,
    setStageField,
    uniqueStageId,
  } from "$core/yamlio";
  import type { Document } from "yaml";
  import { onDestroy, onMount } from "svelte";
  import GraphView from "../components/GraphView.svelte";
  import Icon from "../components/Icon.svelte";
  import PipelineSettings from "../components/PipelineSettings.svelte";
  import StageForm from "../components/StageForm.svelte";
  import YamlEditor from "../components/YamlEditor.svelte";
  import { api } from "../lib/api";
  import { autoLayout } from "../lib/graph-layout";
  import { type GPipeline, NODE_W, STAGE_TEMPLATES, toGraph } from "../lib/graph-model";
  import { models } from "../lib/models.svelte";
  import { router } from "../lib/router.svelte";
  import { copyText, readText } from "../lib/clipboard";
  import { duplicatePipeline } from "../lib/pipelines";
  import { attempt, toasts } from "../lib/toast.svelte";

  let { id, isNew }: { id: string; isNew: boolean } = $props();

  const TEMPLATE = `name: New pipeline
description: A writer and a fact-checking reviewer.

stages:
  write:
    type: agent
    title: Writer
    prompt: |
      Research the subject and write its article in bundle.json, citing every claim.
      Call \`decay_submit\` when done.
    max_visits: 5
    on: { submitted: check }

  check:
    type: check
    title: Check
    min_words: 300
    on: { pass: review, fail: write }

  review:
    type: agent
    title: Fact-checker
    role: reviewer
    permissions: read_only
    prompt: |
      Check every claim against its source. Fail with concrete findings.
    max_visits: 4
    on: { pass: done, fail: write }

  done:
    type: end
`;

  let yaml = $state("");
  let saved = $state("");
  let loading = $state(true);
  /** DecayHarness ships this pipeline: is the copy here the same as the shipped one? */
  let bundled = $state<"same" | "changed" | undefined>(undefined);
  let saving = $state(false);
  let selected = $state<string | null>(null);
  let expanded = $state<string | null>(null);
  let jump = $state<{ line: number; n: number } | null>(null);
  let addOpen = $state(false);
  let showDiag = $state(false);
  let isPhone = $state(matchMedia("(max-width: 760px)").matches);
  let pasteOpen = $state(false);
  let pasteText = $state("");
  let tab = $state<"graph" | "yaml" | "stages" | "settings">(matchMedia("(max-width: 760px)").matches ? "stages" : "graph");
  const undo: string[] = [];
  const redo: string[] = [];

  const loaded = $derived(loadPipeline(yaml));
  const diagnostics = $derived<Diagnostic[]>(loaded.diagnostics);
  const syntaxBroken = $derived(loaded.doc.errors.length > 0);
  let lastGood: GPipeline = toGraph({});
  const graph = $derived.by(() => {
    if (syntaxBroken) return lastGood;
    lastGood = toGraph(loaded.doc.toJS());
    return lastGood;
  });
  const js = $derived(syntaxBroken ? {} : ((loaded.doc.toJS() ?? {}) as Record<string, any>));
  const dirty = $derived(yaml !== saved);
  const errors = $derived(diagnostics.filter((d) => d.severity === "error").length);
  const warnings = $derived(diagnostics.filter((d) => d.severity === "warning").length);
  const selectedStage = $derived(graph.stages.find((s) => s.id === selected) ?? null);
  const inherit = $derived.by(() => {
    const pm = js.opencode?.model as string | undefined;
    if (pm) return { label: "Pipeline default", ref: pm };
    const fb = models.fallback();
    return { label: fb.source === "decayharness" ? "DecayHarness default" : "OpenCode's default", ref: fb.ref };
  });

  onMount(() => {
    models.ensure();
    const mq = matchMedia("(max-width: 760px)");
    const onMq = () => (isPhone = mq.matches);
    mq.addEventListener("change", onMq);
    void (async () => {
      if (isNew) {
        yaml = TEMPLATE;
        saved = "";
      } else {
        try {
          const p = await api.pipeline(id);
          yaml = saved = p.yaml;
          bundled = p.bundled;
        } catch (err) {
          toasts.error(err);
        }
      }
      loading = false;
    })();
    router.guard = () => !dirty || confirm("Discard unsaved changes?");
    addEventListener("beforeunload", beforeUnload);
    addEventListener("keydown", onKey);
    return () => mq.removeEventListener("change", onMq);
  });
  onDestroy(() => {
    removeEventListener("beforeunload", beforeUnload);
    removeEventListener("keydown", onKey);
    router.guard = null;
  });

  function beforeUnload(e: BeforeUnloadEvent) {
    if (dirty) e.preventDefault();
  }

  function onKey(e: KeyboardEvent) {
    const mod = e.metaKey || e.ctrlKey;
    if (mod && e.key === "s") {
      e.preventDefault();
      void save();
    }
    const inText = (e.target as HTMLElement).closest("input, textarea, select, .cm-editor");
    if (inText) return;
    if (mod && e.key === "z" && !e.shiftKey) (e.preventDefault(), doUndo());
    if (mod && (e.key === "y" || (e.key === "z" && e.shiftKey))) (e.preventDefault(), doRedo());
  }

  function setYaml(next: string, record = true) {
    if (next === yaml) return;
    if (record) {
      undo.push(yaml);
      if (undo.length > 200) undo.shift();
      redo.length = 0;
    }
    yaml = next;
  }
  function doUndo() {
    const prev = undo.pop();
    if (prev === undefined) return;
    redo.push(yaml);
    yaml = prev;
  }
  function doRedo() {
    const next = redo.pop();
    if (next === undefined) return;
    undo.push(yaml);
    yaml = next;
  }

  /** Apply a structural edit to the YAML document. */
  function edit(fn: (doc: Document) => void) {
    const { doc } = loadPipeline(yaml);
    if (doc.errors.length) {
      toasts.show("Fix the YAML syntax error first.", "error");
      tab = "yaml";
      return;
    }
    try {
      fn(doc);
      setYaml(serialize(doc));
    } catch (err) {
      toasts.error(err);
    }
  }

  function add(kind: string) {
    addOpen = false;
    const t = STAGE_TEMPLATES[kind]!;
    let newId = "";
    edit((doc) => {
      newId = uniqueStageId(doc, t.base);
      addStage(doc, newId, structuredClone(t.stage));
      // Place it to the right of the selected stage (or the rightmost one).
      const pos = autoLayout(graph, graph.layout);
      const anchor = selected && pos[selected] ? pos[selected] : Object.values(pos).reduce<[number, number]>((a, b) => (b[0] > a[0] ? b : a), [-NODE_W - 80, 0]);
      const layout = Object.keys(graph.layout).length ? { ...graph.layout } : { ...pos };
      layout[newId] = [anchor[0] + NODE_W + 80, anchor[1]];
      setLayout(doc, layout);
    });
    selected = newId;
    expanded = newId;
  }

  function relayout() {
    edit((doc) => setLayout(doc, autoLayout(graph, {})));
  }

  async function save() {
    if (saving) return;
    saving = true;
    try {
      const res = await api.savePipeline(id, yaml, isNew);
      saved = yaml;
      const errs = res.diagnostics.filter((d) => d.severity === "error").length;
      toasts.show(errs ? `Saved with ${errs} error${errs > 1 ? "s" : ""}; fix them before running.` : "Saved.");
      if (isNew) {
        router.guard = null;
        router.go(`/pipelines/${encodeURIComponent(id)}`, true);
      }
    } catch (err) {
      toasts.error(err);
    } finally {
      saving = false;
    }
  }

  async function copyYaml() {
    toasts.show((await copyText(yaml)) ? "YAML copied." : "Couldn't copy. Select the text in the editor instead.", "info");
  }

  /** Replace the pipeline with YAML from the clipboard (undo restores it). */
  async function pasteYaml() {
    const text = await readText();
    if (text === null) {
      // Plain-HTTP pages can't read the clipboard: let the user paste into a box.
      pasteText = "";
      pasteOpen = true;
      return;
    }
    applyPaste(text);
  }

  function applyPaste(text: string) {
    pasteOpen = false;
    if (!text.trim()) return toasts.show("The clipboard is empty.", "error");
    const { doc, diagnostics } = loadPipeline(text);
    const errors = doc.errors.length ? "with YAML syntax errors" : diagnostics.some((d) => d.severity === "error") ? "with errors to fix" : "";
    setYaml(text.endsWith("\n") ? text : text + "\n");
    toasts.show(`Pasted${errors ? ` ${errors}` : ""}. Ctrl+Z (or ↶) undoes it.`);
  }

  async function duplicate() {
    try {
      const copy = await duplicatePipeline(id, yaml);
      if (!copy) return;
      toasts.show(`Duplicated as ${copy}.yaml${dirty ? " (with your unsaved changes)" : ""}`);
      saved = yaml; // the original keeps its saved version; don't nag on leaving
      router.guard = null;
      router.go(`/pipelines/${encodeURIComponent(copy)}`);
    } catch (err) {
      toasts.error(err);
    }
  }

  async function resetToBundled() {
    if (!confirm(`Put DecayHarness's own version of "${graph.name}" back? Your changes to it are lost (Duplicate it first to keep them).`)) return;
    const res = await attempt(() => api.resetPipeline(id), "Reset to the bundled version.");
    if (res) {
      yaml = saved = res.yaml;
      bundled = "same";
    }
  }

  async function remove() {
    if (!confirm(`Delete pipeline "${graph.name}"? Runs that used it keep their own copy.`)) return;
    if (await attempt(() => api.deletePipeline(id), "Pipeline deleted.")) {
      saved = yaml;
      router.guard = null;
      router.go("/pipelines");
    }
  }

  function gotoDiag(d: Diagnostic) {
    showDiag = false;
    if (d.stage && graph.stages.some((s) => s.id === d.stage) && tab !== "yaml") {
      selected = d.stage;
      expanded = d.stage;
      if (isPhone) tab = "stages";
      return;
    }
    if (d.line) {
      tab = "yaml";
      jump = { line: d.line, n: (jump?.n ?? 0) + 1 };
    }
  }

  const stageHandlers = (sid: string) => ({
    onfield: (f: string, v: unknown) => edit((doc) => setStageField(doc, sid, f, v)),
    onrename: (to: string) => {
      edit((doc) => renameStage(doc, sid, to));
      if (selected === sid) selected = to;
      if (expanded === sid) expanded = to;
    },
    onroute: (o: string, to: string | null) => edit((doc) => setRoute(doc, sid, o, to)),
    onremove: () => {
      if (!confirm(`Delete stage "${sid}" and every route to it?`)) return;
      edit((doc) => removeStage(doc, sid));
      selected = null;
    },
    onstart: () => edit((doc) => setIn(doc, ["start"], sid)),
  });
</script>

<div class="editor" class:phone={isPhone}>
  <div class="bar">
    <a class="btn ghost icon" href="/pipelines" aria-label="Back to pipelines"><Icon name="back" /></a>
    <div class="grow names">
      <div class="name ellipsis">{graph.name}{#if dirty}<span class="dirty" title="Unsaved changes">●</span>{/if}</div>
      <div class="file small muted mono ellipsis">{id}.yaml</div>
    </div>
    <button class="btn sm diag-btn" class:has-err={errors} onclick={() => (showDiag = !showDiag)} aria-expanded={showDiag}>
      {#if errors}<Icon name="warn" size={14} /> {errors}{:else if warnings}<Icon name="info" size={14} /> {warnings}{:else}<Icon name="check" size={14} />{/if}
      <span class="hide-sm">{errors ? "errors" : warnings ? "warnings" : "valid"}</span>
    </button>
    {#if !isNew}
      <button class="btn sm hide-sm" onclick={duplicate} title="Save a copy under a new name"><Icon name="copy" size={14} /> Duplicate</button>
      {#if bundled === "changed" && !dirty}<button class="btn sm hide-sm" onclick={resetToBundled} title="Put DecayHarness's own version back"><Icon name="repeat" size={14} /> Reset to bundled</button>{/if}
      <a class="btn sm hide-sm" href="/new?pipeline={encodeURIComponent(id)}" aria-disabled={errors > 0}><Icon name="play" size={14} /> Run</a>
    {/if}
    <button class="btn primary sm" onclick={save} disabled={saving || (!dirty && !isNew)}>
      <Icon name="save" size={14} /> <span>{isNew ? "Create" : "Save"}</span>
    </button>
  </div>

  {#if showDiag}
    <div class="diag-panel card">
      {#if !diagnostics.length}
        <div class="small muted pad">No problems found.</div>
      {:else}
        <ul>
          {#each diagnostics as d}
            <li>
              <button class={d.severity} onclick={() => gotoDiag(d)}>
                <Icon name={d.severity === "error" ? "warn" : "info"} size={14} />
                <span class="grow">{d.message}</span>
                <span class="mono small muted">{d.stage ?? ""}{d.line ? ` :${d.line}` : ""}</span>
              </button>
            </li>
          {/each}
        </ul>
      {/if}
    </div>
  {/if}

  <div class="tabs" role="tablist">
    {#if isPhone}<button role="tab" aria-selected={tab === "stages"} onclick={() => (tab = "stages")}>Stages<span class="count">{graph.stages.length}</span></button>{/if}
    <button role="tab" aria-selected={tab === "graph"} onclick={() => (tab = "graph")}>Graph</button>
    <button role="tab" aria-selected={tab === "yaml"} onclick={() => (tab = "yaml")}>YAML</button>
    <button role="tab" aria-selected={tab === "settings"} onclick={() => (tab = "settings")}>Settings</button>
    <div class="grow"></div>
    <div class="tools">
      <button class="btn ghost sm" onclick={doUndo} disabled={!undo.length} title="Undo (Ctrl+Z)" aria-label="Undo">↶</button>
      <button class="btn ghost sm" onclick={doRedo} disabled={!redo.length} title="Redo (Ctrl+Shift+Z)" aria-label="Redo">↷</button>
    </div>
  </div>

  {#if loading}
    <div class="empty"><div class="spinner" style="margin:auto"></div></div>
  {:else if tab === "graph"}
    <div class="graph-wrap">
      {#if syntaxBroken}
        <div class="banner"><Icon name="warn" size={16} /> YAML has a syntax error; showing the last valid graph. <button class="btn sm" onclick={() => (tab = "yaml")}>Fix in YAML</button></div>
      {/if}
      <div class="canvas">
        <GraphView
          {graph}
          {diagnostics}
          editable={!isPhone && !syntaxBroken}
          {selected}
          onselect={(s) => {
            selected = s;
            if (isPhone && s) {
              expanded = s;
              tab = "stages";
            }
          }}
          onconnect={(from, o, to) => edit((doc) => setRoute(doc, from, o, to))}
          onremoveedge={(from, o) => edit((doc) => setRoute(doc, from, o, null))}
          onremovestage={(s) => {
            edit((doc) => removeStage(doc, s));
            if (selected === s) selected = null;
          }}
          onmove={(pos) => edit((doc) => setLayout(doc, pos))}
        />
        {#if !isPhone}
          <div class="floating">
            <div class="add">
              <button class="btn sm primary" onclick={() => (addOpen = !addOpen)} aria-expanded={addOpen}><Icon name="plus" size={14} /> Add stage</button>
              {#if addOpen}
                <div class="menu card">
                  {#each Object.entries(STAGE_TEMPLATES) as [k, t]}<button onclick={() => add(k)}>{t.label}</button>{/each}
                </div>
              {/if}
            </div>
            <button class="btn sm" onclick={relayout} title="Auto-arrange"><Icon name="layout" size={14} /> Arrange</button>
          </div>
          <p class="tip small muted">Drag from an outcome dot to a stage to route it. Select an edge or stage and press Delete to remove it.</p>
        {/if}
      </div>
      {#if !isPhone}
        <aside class="inspector card">
          {#if selectedStage}
            <div class="ins-head row">
              <h2 class="grow ellipsis">{selectedStage.title}</h2>
              <button class="btn ghost icon" aria-label="Close" onclick={() => (selected = null)}><Icon name="x" /></button>
            </div>
            {#key selectedStage.id}
              <StageForm stage={selectedStage} {graph} {diagnostics} {inherit} {...stageHandlers(selectedStage.id)} />
            {/key}
          {:else}
            <div class="ins-empty">
              <Icon name="graph" size={28} />
              <p>Select a stage to edit it, or drag between outcome dots and stages to change routing.</p>
              <p class="small muted">{graph.stages.length} stages · start: <b>{graph.start ?? "—"}</b></p>
            </div>
          {/if}
        </aside>
      {/if}
    </div>
  {:else if tab === "yaml"}
    <div class="yaml-bar row">
      <button class="btn sm" onclick={copyYaml}><Icon name="copy" size={14} /> Copy YAML</button>
      <button class="btn sm" onclick={pasteYaml}><Icon name="file" size={14} /> Paste YAML</button>
      <span class="small muted grow hide-sm">Paste replaces the whole pipeline; undo brings it back.</span>
    </div>
    {#if pasteOpen}
      <div class="paste card">
        <div class="small"><b>Paste the YAML here</b> <span class="muted">(this page can't read the clipboard directly over plain HTTP)</span></div>
        <!-- svelte-ignore a11y_autofocus -->
        <textarea class="code" rows="10" bind:value={pasteText} autofocus placeholder="name: …"></textarea>
        <div class="row">
          <button class="btn ghost sm" onclick={() => (pasteOpen = false)}>Cancel</button>
          <div class="grow"></div>
          <button class="btn primary sm" disabled={!pasteText.trim()} onclick={() => applyPaste(pasteText)}>Replace pipeline</button>
        </div>
      </div>
    {/if}
    <div class="yaml-wrap">
      <YamlEditor value={yaml} {diagnostics} onchange={(v) => setYaml(v)} onsave={save} jumpTo={jump} />
    </div>
  {:else if tab === "stages"}
    <div class="stages">
      {#each graph.stages as s (s.id)}
        <div class="stage card" class:open={expanded === s.id}>
          <button class="stage-head" onclick={() => (expanded = expanded === s.id ? null : s.id)} aria-expanded={expanded === s.id}>
            <span class="grow">
              <span class="title">{s.title}</span>
              <span class="small muted mono"> {s.id}</span>
              <span class="small muted sub">
                {s.type === "agent" ? s.role : s.type}{s.permissions && s.permissions !== "full" ? ` · ${s.permissions}` : ""}
                {#each Object.entries(s.on) as [o, t]}<span> · {o}→{t}</span>{/each}
              </span>
            </span>
            {#if diagnostics.some((d) => d.stage === s.id && d.severity === "error")}<span class="badge fail">error</span>{/if}
            <Icon name={expanded === s.id ? "down" : "chevron"} size={16} />
          </button>
          {#if expanded === s.id}
            <div class="stage-body">
              <StageForm stage={s} {graph} {diagnostics} compact {inherit} {...stageHandlers(s.id)} />
            </div>
          {/if}
        </div>
      {/each}
      <div class="add-row">
        {#each Object.entries(STAGE_TEMPLATES) as [k, t]}<button class="btn sm" onclick={() => add(k)}><Icon name="plus" size={14} /> {t.label}</button>{/each}
      </div>
    </div>
  {:else}
    <div class="settings-wrap">
      {#if syntaxBroken}
        <div class="banner"><Icon name="warn" size={16} /> Fix the YAML syntax error to edit settings.</div>
      {:else}
        <PipelineSettings {js} {graph} onset={(path, v) => edit((doc) => setIn(doc, path, v))} />
      {/if}
      {#if !isNew}
        <div class="danger-zone row wrap">
          <button class="btn sm" onclick={duplicate}><Icon name="copy" size={14} /> Duplicate pipeline</button>
          {#if bundled === "changed"}
            <button class="btn sm" onclick={resetToBundled} title="This is one of DecayHarness's own pipelines, changed here: put the bundled version back"><Icon name="repeat" size={14} /> Reset to bundled</button>
          {/if}
          <button class="btn danger sm" onclick={remove}><Icon name="trash" size={14} /> Delete pipeline</button>
        </div>
      {/if}
    </div>
  {/if}
</div>

<style>
  .editor {
    display: flex;
    flex-direction: column;
    height: calc(100dvh - var(--header-h));
    padding: 8px 16px 0;
  }
  .bar {
    display: flex;
    align-items: center;
    gap: 8px;
    padding-bottom: 6px;
  }
  .names {
    min-width: 0;
  }
  .name {
    font-weight: 700;
    font-size: 1.05rem;
  }
  .dirty {
    color: var(--warn);
    margin-left: 6px;
    font-size: 0.8rem;
  }
  .diag-btn.has-err {
    color: var(--fail);
    border-color: color-mix(in srgb, var(--fail) 40%, var(--border));
  }
  .diag-panel {
    position: absolute;
    right: 16px;
    top: calc(var(--header-h) + 52px);
    z-index: 15;
    width: min(560px, calc(100vw - 32px));
    max-height: 50vh;
    overflow: auto;
    box-shadow: var(--shadow-lg);
  }
  .diag-panel ul {
    list-style: none;
    margin: 0;
    padding: 4px;
  }
  .diag-panel button {
    display: flex;
    gap: 8px;
    align-items: flex-start;
    width: 100%;
    text-align: left;
    border: 0;
    background: none;
    padding: 8px;
    border-radius: var(--radius-sm);
    font: 0.86rem var(--sans);
    color: var(--text);
    cursor: pointer;
  }
  .diag-panel button:hover {
    background: var(--surface-2);
  }
  .diag-panel .error :global(svg) {
    color: var(--fail);
  }
  .diag-panel .warning :global(svg) {
    color: var(--warn);
  }
  .diag-panel .info :global(svg) {
    color: var(--info);
  }
  .pad {
    padding: 12px;
  }
  .tools {
    display: flex;
    align-items: center;
  }
  .graph-wrap {
    flex: 1;
    min-height: 0;
    display: grid;
    grid-template-columns: 1fr 400px;
    grid-template-rows: auto 1fr;
    gap: 12px;
    padding: 12px 0 16px;
  }
  .graph-wrap .banner {
    grid-column: 1 / -1;
  }
  .canvas {
    position: relative;
    min-height: 0;
    border: 1px solid var(--border);
    border-radius: var(--radius);
    overflow: hidden;
    grid-row: 2;
  }
  .floating {
    position: absolute;
    top: 10px;
    left: 10px;
    display: flex;
    gap: 6px;
    z-index: 5;
  }
  .add {
    position: relative;
  }
  .menu {
    position: absolute;
    top: 40px;
    left: 0;
    display: grid;
    min-width: 180px;
    padding: 4px;
    box-shadow: var(--shadow-lg);
  }
  .menu button {
    text-align: left;
    border: 0;
    background: none;
    padding: 8px 10px;
    border-radius: var(--radius-sm);
    font: 0.88rem var(--sans);
    color: var(--text);
    cursor: pointer;
  }
  .menu button:hover {
    background: var(--surface-2);
  }
  .tip {
    position: absolute;
    bottom: 6px;
    left: 60px;
    right: 10px;
    margin: 0;
    pointer-events: none;
  }
  .inspector {
    grid-row: 2;
    overflow-y: auto;
    padding: 14px 16px;
  }
  .ins-head {
    margin-bottom: 12px;
  }
  .ins-empty {
    display: grid;
    justify-items: center;
    text-align: center;
    gap: 6px;
    padding: 40px 12px;
    color: var(--text-3);
  }
  .yaml-wrap {
    flex: 1;
    min-height: 0;
    padding: 8px 0 16px;
  }
  .yaml-bar {
    padding-top: 10px;
    gap: 6px;
  }
  .paste {
    display: grid;
    gap: 8px;
    padding: 12px;
    margin-top: 8px;
  }
  .stages {
    display: grid;
    gap: 8px;
    padding: 12px 0 96px;
    overflow-y: auto;
  }
  .stage-head {
    display: flex;
    align-items: center;
    gap: 8px;
    width: 100%;
    text-align: left;
    border: 0;
    background: none;
    padding: 12px 14px;
    color: var(--text);
    cursor: pointer;
    font: inherit;
    min-height: 56px;
  }
  .stage-head .title {
    font-weight: 700;
  }
  .stage-head .sub {
    display: block;
  }
  .stage-body {
    padding: 4px 14px 14px;
    border-top: 1px solid var(--border);
    padding-top: 14px;
  }
  .add-row {
    display: flex;
    flex-wrap: wrap;
    gap: 6px;
    padding-top: 6px;
  }
  .settings-wrap {
    overflow-y: auto;
    padding: 16px 0 96px;
  }
  .danger-zone {
    margin-top: 28px;
    padding-top: 16px;
    border-top: 1px solid var(--border);
    max-width: 720px;
  }
  .banner {
    display: flex;
    align-items: center;
    gap: 8px;
    padding: 8px 12px;
    border-radius: var(--radius-sm);
    background: var(--warn-soft);
    color: var(--warn);
    font-size: 0.88rem;
    font-weight: 600;
  }
  @media (max-width: 1100px) {
    .graph-wrap {
      grid-template-columns: 1fr 340px;
    }
  }
  .phone .graph-wrap {
    grid-template-columns: 1fr;
  }
  .phone .canvas {
    min-height: 60vh;
  }
  .editor.phone {
    height: auto;
    min-height: calc(100dvh - var(--header-h));
  }
  .phone .yaml-wrap {
    height: 70vh;
  }
  @media (max-width: 640px) {
    .hide-sm {
      display: none;
    }
  }
</style>
