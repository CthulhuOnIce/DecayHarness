<script lang="ts">
  import { priceLabel } from "$core/models";
  import type { BatchSummary } from "../lib/api";
  import type { PipelineSummary } from "$core/types";
  import { DEFAULT_VOCABULARY, type Vocabulary } from "$core/vocabulary";
  import { loadPipeline } from "$core/yamlio";
  import { onMount } from "svelte";
  import Icon from "../components/Icon.svelte";
  import ModelPicker from "../components/ModelPicker.svelte";
  import { api } from "../lib/api";
  import { md } from "../lib/format";
  import { isQuestionPipeline, stageOrder, toGraph } from "../lib/graph-model";
  import { models } from "../lib/models.svelte";
  import { router } from "../lib/router.svelte";
  import { toasts } from "../lib/toast.svelte";

  let { pipeline: initial, batch: initialBatch }: { pipeline?: string; batch?: string } = $props();

  let pipelines = $state<PipelineSummary[]>([]);
  let pipelineId = $state("");
  let title = $state("");
  let kind = $state("");
  let address = $state("");
  let issue = $state("");
  let start = $state<"new" | "slug" | "bundle">("new");
  let slug = $state("");
  let seed = $state("");
  let preview = $state(false);
  let busy = $state(false);
  let deferred = $state(false);
  let batches = $state<BatchSummary[]>([]);
  let batchId = $state("");
  let model = $state<string | undefined>(undefined);
  let variant = $state<string | undefined>(undefined);
  let pipelineJs = $state<Record<string, any>>({});
  let vocab = $state<Vocabulary>(DEFAULT_VOCABULARY);
  let site = $state("");
  let sources = $state("");

  const LAST_PIPELINE = "decayharness.pipeline.run";
  onMount(async () => {
    models.ensure();
    api.batches().then((l) => {
      batches = l;
      if (initialBatch && l.some((x) => x.id === initialBatch)) batchId = initialBatch;
    }, () => {});
    api.vocabulary().then((v) => (vocab = v), () => {});
    api.settings().then((s) => (site = s.decaynetUrl ?? ""), () => {});
    try {
      pipelines = await api.pipelines();
      // The URL's pipeline, else the one used last, else the article pipeline.
      let last = "";
      try {
        last = localStorage.getItem(LAST_PIPELINE) ?? "";
      } catch {}
      const usable = (id: string) => !!id && pipelines.some((p) => p.id === id && p.valid);
      pipelineId = initial && pipelines.some((p) => p.id === initial) ? initial : usable(last) ? last : (pipelines.find((p) => p.id === "article")?.id ?? pipelines.find((p) => p.valid)?.id ?? "");
    } catch (err) {
      toasts.error(err);
    }
  });

  const selected = $derived(pipelines.find((p) => p.id === pipelineId));
  /** A pipeline with no writer (Research question) answers a question instead of writing an article. */
  const question = $derived(Object.keys(pipelineJs.stages ?? {}).length > 0 && isQuestionPipeline(pipelineJs));
  const questionPipeline = $derived(pipelines.find((p) => p.id === "research" && p.valid)?.id);
  let lastArticlePipeline = "article";
  function mode(q: boolean) {
    if (q === question) return;
    if (q && questionPipeline) {
      lastArticlePipeline = pipelineId;
      pipelineId = questionPipeline;
    } else if (!q) pipelineId = pipelines.some((p) => p.id === lastArticlePipeline && p.valid) ? lastArticlePipeline : (pipelines.find((p) => p.id === "article")?.id ?? pipelineId);
  }
  const seedError = $derived.by(() => {
    if (start !== "bundle" || !seed.trim()) return null;
    try {
      JSON.parse(seed);
      return null;
    } catch (e) {
      return (e as Error).message;
    }
  });

  $effect(() => {
    const id = pipelineId;
    if (!id) return;
    api.pipeline(id).then(
      (p) => {
        if (id === pipelineId) pipelineJs = (loadPipeline(p.yaml).doc.toJS() ?? {}) as Record<string, any>;
      },
      () => (pipelineJs = {}),
    );
  });

  // Which model each agent stage will actually run on (mirrors the engine's resolution).
  const plan = $derived.by(() => {
    const g = toGraph(pipelineJs);
    const pipelineModel = pipelineJs.opencode?.model as string | undefined;
    const fb = models.fallback();
    return stageOrder(g)
      .map((id) => g.stages.find((s) => s.id === id)!)
      .filter((s) => s.type === "agent")
      .map((s) => {
        const own = s.raw.model as string | undefined;
        const ref = own ?? model ?? pipelineModel ?? fb.ref;
        const source = own ? "stage" : model ? "this run" : pipelineModel ? "pipeline" : fb.source === "decayharness" ? "DecayHarness default" : "OpenCode default";
        return { id: s.id, title: s.title, ref, source, m: models.find(ref) };
      });
  });
  const cap = $derived<{ usd?: number; source: string }>(
    pipelineJs.limits?.max_cost_usd
      ? { usd: pipelineJs.limits.max_cost_usd, source: "pipeline limit" }
      : models.settings.maxCostUsd
        ? { usd: models.settings.maxCostUsd, source: "DecayHarness default" }
        : { source: "none" },
  );

  async function loadFile(e: Event) {
    const f = (e.currentTarget as HTMLInputElement).files?.[0];
    if (!f) return;
    seed = await f.text();
    if (!title.trim()) {
      try {
        const j = JSON.parse(seed);
        const p = Array.isArray(j) ? j[0] : (j.pages?.[0] ?? j);
        if (p?.name) title = p.name;
        if (p?.kind) kind = p.kind;
      } catch {}
    }
  }

  async function submit(e: SubmitEvent) {
    e.preventDefault();
    if (!pipelineId || !title.trim()) return;
    busy = true;
    try {
      localStorage.setItem(LAST_PIPELINE, pipelineId);
    } catch {}
    try {
      const run = await api.createRun({
        pipelineId,
        title: title.trim(),
        brief: issue,
        model,
        variant,
        deferred,
        batchId: batchId || undefined,
        ...(question ? {} : { subject: { name: title.trim(), ...(kind ? { kind } : {}), ...(address.trim() ? { address: address.trim() } : {}) } }),
        ...(start === "slug" && slug.trim() ? { slug: slug.trim() } : {}),
        ...(start === "bundle" && seed.trim() ? { seed } : {}),
        ...(sources.trim() ? { sources: sources.split(/\s+/).filter(Boolean) } : {}),
      } as Parameters<typeof api.createRun>[0]);
      router.go(`/runs/${run.id}`);
    } catch (err) {
      toasts.error(err);
    } finally {
      busy = false;
    }
  }
</script>

<div class="page narrow">
  <a class="back small" href="/"><Icon name="back" size={14} /> Articles</a>
  <h1>{question ? "Ask a question" : "New article"}</h1>
  {#if question}
    <p class="muted lead">Who owned it, when did it close, what stood here in 1930, which of two people is the one in the photograph. A researcher searches the library, the web and the Decaynet site, and posts a sourced answer; the answer and its sources go into the <a href="/library">library</a>, so later articles start from them.</p>
  {:else}
    <p class="muted lead">Any subject: a building, a business, a person, an event, a photograph. Name it and say what's known. The pipeline's agents research it and write a Decaynet page bundle; for many subjects at once, make a <a href="/batches/new">batch</a>.</p>
  {/if}

  {#if questionPipeline}
    <div class="seg modes" role="radiogroup" aria-label="What to do">
      <label class:on={!question}><input type="radio" checked={!question} onchange={() => mode(false)} /> <Icon name="file" size={14} /> Write an article</label>
      <label class:on={question}><input type="radio" checked={question} onchange={() => mode(true)} /> <Icon name="question" size={14} /> Ask a question</label>
    </div>
  {/if}

  <form class="card card-pad form" onsubmit={submit}>
    <label class="field">
      Pipeline
      <select bind:value={pipelineId} required>
        {#each pipelines as p}
          <option value={p.id} disabled={!p.valid}>{p.name}{p.valid ? "" : ` (${p.errors} errors)`}</option>
        {/each}
      </select>
      {#if selected?.description}<span class="hint">{selected.description}</span>{/if}
    </label>

    <label class="field">
      {question ? "Question" : "Subject"}
      <input
        type="text"
        bind:value={title}
        placeholder={question ? "When did the Palace Theater on Broadway close?" : "Palace Theater · Gary Works · Tom Lee · the 1919 steel strike"}
        required
        maxlength="200"
      />
    </label>
    {#if !question}
    <div class="two">
      <label class="field">
        Kind
        <select bind:value={kind}>
          <option value="">Let the agents decide</option>
          {#each vocab.kinds as k (k.id)}<option value={k.id}>{k.label}</option>{/each}
        </select>
      </label>
      <label class="field">
        Address <span class="hint">a place's, or where the subject was</span>
        <input type="text" bind:value={address} placeholder="791 Broadway, Gary" />
      </label>
    </div>

    <div class="field">
      Start from
      <div class="seg" role="radiogroup">
        <label><input type="radio" bind:group={start} value="new" /> Nothing (a new page)</label>
        <label class:off={!site}><input type="radio" bind:group={start} value="slug" disabled={!site} /> A page on the site</label>
        <label><input type="radio" bind:group={start} value="bundle" /> A bundle I paste</label>
      </div>
      {#if start === "slug"}
        <input type="text" class="code" bind:value={slug} placeholder="palace-theater" />
        <span class="hint">Its current content (read from {site}) becomes the starting bundle; the agents rewrite it and keep its id and slug.</span>
      {:else if start === "bundle"}
        <textarea class="code" rows="6" bind:value={seed} placeholder={'{ "pages": [ { "name": "Palace Theater", "kind": "building", "shapes": [...] } ] }'}></textarea>
        <input type="file" accept=".json,application/json" onchange={loadFile} />
        {#if seedError}<span class="hint err-text">Not valid JSON: {seedError}</span>{/if}
      {:else if !site}
        <span class="hint">Set a Decaynet site in <a href="/settings">Settings</a> to start from one of its pages, and to give agents the streets and pages around the subject.</span>
      {/if}
    </div>
    {/if}

    <div class="field">
      <div class="row">
        <span class="grow">{question ? "Context" : "Brief"} {#if question}<span class="hint">optional: what you know already, where you've looked</span>{/if}</span>
        <button type="button" class="btn ghost sm" onclick={() => (preview = !preview)}>{preview ? "Write" : "Preview"}</button>
      </div>
      {#if preview}
        <div class="md preview">{@html md(issue || "_Nothing to preview._")}</div>
      {:else}
        <textarea
          bind:value={issue}
          rows="7"
          placeholder={"What's known so far, where to look, what's in doubt…\n\nMarkdown is supported."}
        ></textarea>
      {/if}
    </div>

    <label class="field">
      Sources for the agents <span class="hint">optional: library ids or URLs, one a line; URLs are read into the <a href="/library">library</a> first, and the agents start from all of them</span>
      <textarea class="code" rows="3" bind:value={sources} placeholder={"https://www.loc.gov/item/…\nsrc_…"}></textarea>
    </label>

    <div class="models">
      <ModelPicker
        label="Model for this run"
        value={model}
        {variant}
        inheritLabel="Pipeline's models"
        inheritRef={null}
        onchange={(m, v) => ((model = m), (variant = v))}
      />
      {#if plan.length}
        <ul class="who small">
          {#each plan as p (p.id)}
            <li>
              <span class="grow ellipsis"><b>{p.title}</b> <span class="muted">→ {p.m?.name ?? p.ref ?? "OpenCode decides"}</span></span>
              <span class="mono muted">{p.m ? priceLabel(p.m) : ""}</span>
              <span class="src muted">{p.source}</span>
            </li>
          {/each}
        </ul>
        <p class="small muted cap">
          {#if cap.usd}Stops at <b>${cap.usd}</b> spent ({cap.source}).{:else}<Icon name="warn" size={13} /> No cost cap. Set one in <a href="/settings">Settings</a> or the pipeline's limits.{/if}
          Stages that name their own model keep it.
        </p>
      {/if}
    </div>

    <div class="when">
      <label class="field">
        Batch
        <select bind:value={batchId}>
          <option value="">None</option>
          {#each batches as b (b.id)}<option value={b.id}>{b.name}</option>{/each}
        </select>
      </label>
      <label class="check"><input type="checkbox" bind:checked={deferred} /> Don't start yet: queue it, and create its folder only when you start it</label>
    </div>

    <div class="row actions">
      <a class="btn ghost" href="/">Cancel</a>
      <div class="grow"></div>
      <button class="btn primary" type="submit" disabled={busy || !pipelineId || !title.trim() || !!seedError}>
        {#if busy}<span class="spinner"></span>{:else}<Icon name={deferred ? "plus" : "play"} size={16} />{/if}
        {deferred ? "Queue it" : "Start"}
      </button>
    </div>
  </form>
</div>

<style>
  .narrow {
    max-width: 720px;
  }
  .two {
    display: grid;
    grid-template-columns: 1fr 1fr;
    gap: 12px;
  }
  @media (max-width: 560px) {
    .two {
      grid-template-columns: 1fr;
    }
  }
  .modes {
    margin-bottom: 12px;
  }
  .modes label {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    padding: 6px 12px;
    border: 1px solid var(--border);
    border-radius: var(--radius-sm);
    cursor: pointer;
  }
  .modes label.on {
    border-color: var(--accent);
    background: var(--accent-soft);
  }
  .modes input {
    position: absolute;
    opacity: 0;
    pointer-events: none;
  }
  .seg {
    display: flex;
    flex-wrap: wrap;
    gap: 6px 14px;
    font-weight: 500;
    color: var(--text);
  }
  .seg .off {
    opacity: 0.55;
  }
  .err-text {
    color: var(--fail);
  }
  .back {
    display: inline-flex;
    align-items: center;
    gap: 4px;
    margin-bottom: 8px;
  }
  .lead {
    margin: 6px 0 16px;
  }
  .form {
    display: grid;
    gap: 16px;
  }
  .field {
    display: grid;
    gap: 6px;
    font-size: 0.82rem;
    font-weight: 600;
    color: var(--text-2);
  }
  .preview {
    min-height: 120px;
    padding: 10px 12px;
    border: 1px solid var(--border);
    border-radius: var(--radius-sm);
    font-weight: 400;
    color: var(--text);
    font-size: 0.92rem;
  }
  .actions {
    padding-top: 4px;
  }
  .when {
    display: grid;
    gap: 8px;
  }
  .models {
    display: grid;
    gap: 8px;
  }
  .who {
    list-style: none;
    margin: 0;
    padding: 8px 10px;
    border: 1px solid var(--border);
    border-radius: var(--radius-sm);
    background: var(--surface-2);
    display: grid;
    gap: 4px;
  }
  .who li {
    display: flex;
    gap: 10px;
    align-items: baseline;
    min-width: 0;
  }
  .who .src {
    font-size: 0.72rem;
    white-space: nowrap;
  }
  .cap {
    margin: 0;
    display: flex;
    gap: 4px;
    align-items: center;
    flex-wrap: wrap;
  }
  @media (max-width: 560px) {
    .who li {
      flex-wrap: wrap;
      gap: 2px 8px;
    }
  }
</style>
