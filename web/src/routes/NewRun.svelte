<script lang="ts">
  import { priceLabel } from "$core/models";
  import type { PipelineSummary, Sequence } from "$core/types";
  import { loadPipeline } from "$core/yamlio";
  import { onMount } from "svelte";
  import Icon from "../components/Icon.svelte";
  import ModelPicker from "../components/ModelPicker.svelte";
  import { api } from "../lib/api";
  import { md } from "../lib/format";
  import { stageOrder, toGraph } from "../lib/graph-model";
  import { models } from "../lib/models.svelte";
  import { router } from "../lib/router.svelte";
  import { toasts } from "../lib/toast.svelte";

  let { pipeline: initial, sequence: initialSeq, phase: initialPhase }: { pipeline?: string; sequence?: string; phase?: number } = $props();

  let pipelines = $state<PipelineSummary[]>([]);
  let pipelineId = $state("");
  let title = $state("");
  let issue = $state("");
  let repo = $state("");
  let preview = $state(false);
  let busy = $state(false);
  let deferred = $state(false);
  let sequences = $state<Sequence[]>([]);
  let seqId = $state("");
  let phase = $state(0);
  let model = $state<string | undefined>(undefined);
  let variant = $state<string | undefined>(undefined);
  let pipelineJs = $state<Record<string, any>>({});

  onMount(async () => {
    models.ensure();
    api.sequences().then((l) => {
      sequences = l.filter((x) => x.status !== "done" && x.status !== "cancelled");
      if (initialSeq && sequences.some((x) => x.id === initialSeq)) {
        seqId = initialSeq;
        phase = initialPhase ?? sequences.find((x) => x.id === initialSeq)!.current;
      }
    }, () => {});
    try {
      pipelines = await api.pipelines();
      pipelineId = initial && pipelines.some((p) => p.id === initial) ? initial : (pipelines.find((p) => p.valid)?.id ?? "");
    } catch (err) {
      toasts.error(err);
    }
    try {
      repo = localStorage.getItem("gauntlet.repo") ?? "";
    } catch {}
  });

  const selected = $derived(pipelines.find((p) => p.id === pipelineId));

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
        const source = own ? "stage" : model ? "this run" : pipelineModel ? "pipeline" : fb.source === "gauntlet" ? "Gauntlet default" : "OpenCode default";
        return { id: s.id, title: s.title, ref, source, m: models.find(ref) };
      });
  });
  const cap = $derived<{ usd?: number; source: string }>(
    pipelineJs.limits?.max_cost_usd
      ? { usd: pipelineJs.limits.max_cost_usd, source: "pipeline limit" }
      : models.settings.maxCostUsd
        ? { usd: models.settings.maxCostUsd, source: "Gauntlet default" }
        : { source: "none" },
  );

  async function submit(e: SubmitEvent) {
    e.preventDefault();
    if (!pipelineId || !title.trim()) return;
    busy = true;
    try {
      if (seqId) {
        const run = await api.addSequenceRun(seqId, { phase, pipelineId, title: title.trim(), issue, model, variant });
        router.go(run.status === "queued" ? `/sequences/${seqId}` : `/runs/${run.id}`);
        return;
      }
      const run = await api.createRun({ pipelineId, title: title.trim(), issue, repo: repo.trim() || undefined, model, variant, deferred });
      try {
        localStorage.setItem("gauntlet.repo", repo.trim());
      } catch {}
      router.go(`/runs/${run.id}`);
    } catch (err) {
      toasts.error(err);
    } finally {
      busy = false;
    }
  }
</script>

<div class="page narrow">
  <a class="back small" href="/"><Icon name="back" size={14} /> Runs</a>
  <h1>New run</h1>
  <p class="muted lead">Describe the work like an issue. It becomes the first entry on the run's pull request log.</p>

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
      Title
      <input type="text" bind:value={title} placeholder="Add rate limiting to the public API" required maxlength="200" />
    </label>

    <div class="field">
      <div class="row">
        <span class="grow">Issue</span>
        <button type="button" class="btn ghost sm" onclick={() => (preview = !preview)}>{preview ? "Write" : "Preview"}</button>
      </div>
      {#if preview}
        <div class="md preview">{@html md(issue || "_Nothing to preview._")}</div>
      {:else}
        <textarea
          bind:value={issue}
          rows="10"
          placeholder={"What should be built or fixed? Acceptance criteria, constraints, links…\n\nMarkdown is supported."}
        ></textarea>
      {/if}
    </div>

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
        Sequence
        <select bind:value={seqId}>
          <option value="">None: a standalone run</option>
          {#each sequences as sq}<option value={sq.id}>{sq.name} → {sq.target}</option>{/each}
        </select>
      </label>
      {#if seqId}
        {@const sq = sequences.find((x) => x.id === seqId)}
        <label class="field">
          Phase
          <select bind:value={phase}>
            {#each sq?.phases ?? [] as ph, i}<option value={i} disabled={ph.status !== "pending" && ph.status !== "running"}>{i + 1}. {ph.name}{ph.status !== "pending" ? ` (${ph.status})` : ""}</option>{/each}
          </select>
          <span class="hint">It stays queued (no worktree) until its phase starts, then branches from <code>{sq?.target}</code> as it is then.</span>
        </label>
      {:else}
        <label class="check"><input type="checkbox" bind:checked={deferred} /> Don't start yet: queue it, and create its worktree only when you start it</label>
      {/if}
    </div>

    <details>
      <summary class="small muted">Repository</summary>
      <label class="field" style="margin-top:8px">
        Path on the server
        <input type="text" class="code" bind:value={repo} placeholder="Default: the server's --repo or the pipeline's workspace.dir" />
        <span class="hint">Each run gets its own git worktree and branch from this repository.</span>
      </label>
    </details>

    <div class="row actions">
      <a class="btn ghost" href="/">Cancel</a>
      <div class="grow"></div>
      <button class="btn primary" type="submit" disabled={busy || !pipelineId || !title.trim()}>
        {#if busy}<span class="spinner"></span>{:else}<Icon name={seqId || deferred ? "plus" : "play"} size={16} />{/if}
        {seqId ? "Add to sequence" : deferred ? "Queue run" : "Start run"}
      </button>
    </div>
  </form>
</div>

<style>
  .narrow {
    max-width: 720px;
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
  details summary {
    cursor: pointer;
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
