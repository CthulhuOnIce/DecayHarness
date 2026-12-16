<script lang="ts">
  import type { BatchStyle, PipelineSummary } from "$core/types";
  import { onMount, untrack } from "svelte";
  import Icon from "../components/Icon.svelte";
  import ModelPicker from "../components/ModelPicker.svelte";
  import { type BatchDraft, type BatchGroup, api } from "../lib/api";
  import { models } from "../lib/models.svelte";
  import { router } from "../lib/router.svelte";
  import { toasts } from "../lib/toast.svelte";

  let { pipeline: initial, style: initialStyle }: { pipeline?: string; style?: string } = $props();

  let pipelines = $state<PipelineSummary[]>([]);
  const firstStyle = untrack(() => initialStyle);
  let style = $state<BatchStyle>((["parallel", "grouped", "together"].includes(firstStyle ?? "") ? firstStyle : "parallel") as BatchStyle);
  let pipelineId = $state("");
  let name = $state("");
  let source = $state<"subjects" | "bundle">("subjects");
  let subjects = $state("");
  let bundle = $state("");
  let instructions = $state("");
  let notes = $state("");
  let start = $state(true);
  let model = $state<string | undefined>(undefined);
  let variant = $state<string | undefined>(undefined);
  let drafts = $state<BatchDraft[] | null>(null);
  let groups = $state<BatchGroup[] | null>(null);
  let groupSize = $state(6);
  /** Moved by hand since the last preview: what's sent instead of the server's grouping. */
  let regrouped = $state(false);
  let previewTick = $state(0);
  let previewErr = $state("");
  let busy = $state(false);
  let maxConcurrent = $state(3);
  let sources = $state("");

  const DEFAULT_PIPELINE: Record<BatchStyle, string> = { parallel: "article", grouped: "group", together: "group" };

  onMount(async () => {
    models.ensure();
    api.info().then((i) => (maxConcurrent = i.maxConcurrent), () => {});
    try {
      const handed = sessionStorage.getItem("decayharness.batchBundle");
      if (handed) {
        sessionStorage.removeItem("decayharness.batchBundle");
        source = "bundle";
        bundle = handed;
      }
    } catch {}
    try {
      pipelines = await api.pipelines();
      pick();
    } catch (err) {
      toasts.error(err);
    }
  });
  /** The pipeline last used for a batch of this style. */
  const lastKey = (s: BatchStyle) => `decayharness.pipeline.batch.${s}`;
  function pick() {
    let last = "";
    try {
      last = localStorage.getItem(lastKey(style)) ?? "";
    } catch {}
    const want = initial && pipelines.some((p) => p.id === initial) ? initial : last && pipelines.some((p) => p.id === last && p.valid) ? last : DEFAULT_PIPELINE[style];
    pipelineId = pipelines.some((p) => p.id === want && p.valid) ? want : (pipelines.find((p) => p.valid)?.id ?? "");
  }
  let lastStyle = untrack(() => style);
  $effect(() => {
    if (style !== lastStyle) {
      lastStyle = style;
      initial = undefined;
      pick();
    }
  });

  let timer: ReturnType<typeof setTimeout> | null = null;
  $effect(() => {
    void previewTick;
    const body = { ...(source === "subjects" ? { subjects } : { bundle, instructions }), ...(style === "grouped" ? { groupSize } : {}) };
    if (timer) clearTimeout(timer);
    if (!(source === "subjects" ? subjects.trim() : bundle.trim())) {
      drafts = null;
      groups = null;
      previewErr = "";
      return;
    }
    timer = setTimeout(async () => {
      try {
        const res = await api.previewBatch(body);
        drafts = res.items;
        groups = res.groups ?? null;
        regrouped = false;
        previewErr = "";
      } catch (err) {
        drafts = null;
        previewErr = (err as Error).message;
      }
    }, 350);
  });

  async function loadFile(e: Event) {
    const f = (e.currentTarget as HTMLInputElement).files?.[0];
    if (!f) return;
    bundle = await f.text();
    if (!name.trim()) name = f.name.replace(/\.[^.]+$/, "");
  }

  async function submit(e: SubmitEvent) {
    e.preventDefault();
    busy = true;
    try {
      localStorage.setItem(lastKey(style), pipelineId);
    } catch {}
    try {
      const res = await api.createBatch({
        name: name.trim(),
        pipelineId,
        style,
        notes,
        model,
        variant,
        ...(source === "subjects" ? { subjects } : { bundle, instructions }),
        ...(sources.trim() ? { sources: sources.split(/\s+/).filter(Boolean) } : {}),
        ...(style === "grouped" ? { groupSize, ...(groups && regrouped ? { groups: groups.filter((g) => g.items.length).map((g) => ({ name: g.name, items: g.items })) } : {}) } : {}),
        start,
      });
      for (const err of res.errors) toasts.show(`Skipped: ${err}`);
      router.go(`/batches/${res.batch.id}`);
    } catch (err) {
      toasts.error(err);
    } finally {
      busy = false;
    }
  }
  const n = $derived(drafts?.length ?? 0);
  const canSubmit = $derived(!!pipelineId && !busy && n > 0);
  const groupCount = $derived(groups?.filter((g) => g.items.length).length ?? 0);
  function move(item: number, to: number) {
    if (!groups) return;
    const next = groups.map((g) => ({ ...g, items: g.items.filter((x) => x !== item) }));
    if (to === next.length) next.push({ name: drafts?.[item]?.title ?? "New group", items: [], reasons: ["made by hand"] });
    next[to]!.items = [...next[to]!.items, item].sort((a, b) => a - b);
    groups = next;
    regrouped = true;
  }
</script>

<div class="page narrow">
  <a class="back small" href="/batches"><Icon name="back" size={14} /> Batches</a>
  <h1>New batch</h1>

  <form class="card card-pad form" onsubmit={submit}>
    <div class="field">
      How it's written
      <div class="styles">
        <label class="style" class:on={style === "parallel"}>
          <input type="radio" bind:group={style} value="parallel" />
          <b>A run per article</b>
          <span>Each article gets its own writer and reviewers; up to {maxConcurrent} work at once (Settings › Runs at once), the rest wait for a slot.</span>
        </label>
        <label class="style" class:on={style === "grouped"}>
          <input type="radio" bind:group={style} value="grouped" />
          <b>Grouped: a writer per group</b>
          <span>For long lists. Articles that belong together (they link to each other, share a street, stand next door, share a name) are grouped; one writer takes each group, researches it once and links the pages up. Groups run in parallel.</span>
        </label>
        <label class="style" class:on={style === "together"}>
          <input type="radio" bind:group={style} value="together" />
          <b>One writer, every article</b>
          <span>One run, one bundle: the same agent writes every page one after another and keeps what it learned. Best for a handful of closely tied articles.</span>
        </label>
      </div>
    </div>

    <label class="field">
      Name
      <input type="text" bind:value={name} placeholder="Broadway, 700 block" maxlength="200" />
    </label>

    <label class="field">
      Pipeline
      <select bind:value={pipelineId} required>
        {#each pipelines as p}<option value={p.id} disabled={!p.valid}>{p.name}</option>{/each}
      </select>
      <span class="hint">{style === "parallel" ? "Each article runs it (Article, Quick stub, NWI rewrite…)." : style === "grouped" ? "Each group runs it once (Group of articles loops over the group's subjects)." : "It runs once for every article (Group of articles loops over the subjects)."}</span>
    </label>

    <div class="field">
      Articles
      <div class="seg" role="radiogroup">
        <label><input type="radio" bind:group={source} value="subjects" /> Subjects, one a line</label>
        <label><input type="radio" bind:group={source} value="bundle" /> Pages of an export (rewrite each)</label>
      </div>
      {#if source === "subjects"}
        <textarea
          class="code"
          rows="8"
          bind:value={subjects}
          placeholder={"Palace Theater | building | 791 Broadway | opened 1925\nHotel Gary | building | 4 W 6th Ave\nKresge Building | 737 Broadway\n# Name | kind | address | what's known (all but the name optional)"}
        ></textarea>
      {:else}
        <textarea class="code" rows="6" bind:value={bundle} placeholder={'A Decaynet export: { "sources": [...], "pages": [...] }'}></textarea>
        <input type="file" accept=".json,.jsonl,application/json" onchange={loadFile} />
        <textarea rows="3" bind:value={instructions} placeholder="Added to every page's brief: what to focus on in the rewrite."></textarea>
      {/if}
      {#if previewErr}<span class="hint err-text">{previewErr}</span>{/if}
      {#if style === "grouped" && drafts?.length}
        <div class="row wrap gap groupbar">
          <label class="small">Articles per writer <input type="number" min="1" max="50" bind:value={groupSize} /></label>
          <span class="small muted grow">{drafts.length} article{drafts.length === 1 ? "" : "s"} in {groupCount} group{groupCount === 1 ? "" : "s"}{regrouped ? " (changed by hand)" : ""}</span>
          {#if regrouped}<button type="button" class="btn ghost sm" onclick={() => previewTick++}>Undo my changes</button>{/if}
        </div>
      {/if}
      {#if style === "grouped" && drafts?.length && groups}
        <div class="groups">
          {#each groups as g, gi (gi)}
            {#if g.items.length}
              <div class="group">
                <div class="small"><b>{g.name}</b> · {g.items.length} article{g.items.length === 1 ? "" : "s"}</div>
                {#if g.reasons.length}<div class="small muted">{g.reasons.slice(0, 3).join("; ")}</div>{/if}
                <ul class="small">
                  {#each g.items as i (i)}
                    {@const d = drafts[i]}
                    <li class="row gap">
                      <span class="grow"><b>{d?.title}</b>{#if d?.subject?.kind} · {d.subject.kind}{/if}{#if d?.subject?.address} · {d.subject.address}{/if}</span>
                      <select aria-label="Move {d?.title} to another group" value={gi} onchange={(e) => move(i, Number(e.currentTarget.value))}>
                        {#each groups as h, hi (hi)}{#if h.items.length || hi === gi}<option value={hi}>{hi === gi ? "This group" : `→ ${h.name}`}</option>{/if}{/each}
                        <option value={groups.length}>→ a group of its own</option>
                      </select>
                    </li>
                  {/each}
                </ul>
              </div>
            {/if}
          {/each}
        </div>
      {:else if drafts?.length}
        <details class="preview" open={drafts.length <= 8}>
          <summary class="small">{drafts.length} article{drafts.length === 1 ? "" : "s"}{style === "together" ? ", written together in one run" : ""}</summary>
          <ol class="small">
            {#each drafts as d, i (i)}
              <li><b>{d.title}</b>{#if d.subject?.kind} · {d.subject.kind}{/if}{#if d.subject?.address} · {d.subject.address}{/if}{#if d.seeded} · <span class="muted">from its current page</span>{/if}</li>
            {/each}
          </ol>
        </details>
      {/if}
    </div>

    <label class="field">
      Notes for every article
      <textarea rows="3" bind:value={notes} placeholder="Shared instructions, added to every brief."></textarea>
    </label>

    <label class="field">
      Sources for the agents <span class="hint">optional: library ids or URLs, one a line; URLs are read into the <a href="/library">library</a> first, and every article's agents start from all of them</span>
      <textarea class="code" rows="3" bind:value={sources} placeholder={"https://www.loc.gov/item/…\nsrc_…"}></textarea>
    </label>

    <ModelPicker label="Model" value={model} {variant} inheritLabel="Pipeline's models" inheritRef={null} onchange={(m, v) => ((model = m), (variant = v))} />

    <label class="check"><input type="checkbox" bind:checked={start} /> Start now (otherwise the runs stay queued until you start the batch)</label>

    <div class="row actions">
      <a class="btn ghost" href="/batches">Cancel</a>
      <div class="grow"></div>
      <button class="btn primary" type="submit" disabled={!canSubmit}>
        {#if busy}<span class="spinner"></span>{:else}<Icon name={start ? "play" : "plus"} size={16} />{/if}
        {style === "parallel"
          ? `${start ? "Start" : "Queue"} ${n || ""} article${n === 1 ? "" : "s"}`
          : style === "grouped"
            ? `${start ? "Start" : "Queue"} ${groupCount || ""} writer${groupCount === 1 ? "" : "s"}`
            : start
              ? "Start"
              : "Queue"}
      </button>
    </div>
  </form>
</div>

<style>
  .narrow {
    max-width: 760px;
  }
  .back {
    display: inline-flex;
    align-items: center;
    gap: 4px;
    margin-bottom: 8px;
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
  .hint {
    font-weight: 400;
    color: var(--text-3);
  }
  .styles {
    display: grid;
    grid-template-columns: repeat(3, 1fr);
    gap: 8px;
  }
  @media (max-width: 680px) {
    .styles {
      grid-template-columns: 1fr;
    }
  }
  .style {
    display: grid;
    gap: 4px;
    padding: 10px;
    border: 1px solid var(--border);
    border-radius: var(--radius-sm);
    cursor: pointer;
    color: var(--text);
    font-weight: 400;
  }
  .style input {
    position: absolute;
    opacity: 0;
    pointer-events: none;
  }
  .style.on {
    border-color: var(--accent);
    background: var(--accent-soft);
  }
  .style span {
    font-size: 0.8rem;
    color: var(--text-2);
  }
  .seg {
    display: flex;
    gap: 6px 14px;
    flex-wrap: wrap;
    font-weight: 500;
    color: var(--text);
  }
  .preview ol {
    margin: 6px 0 0;
    max-height: 260px;
    overflow: auto;
  }
  .err-text {
    color: var(--fail);
  }
  .gap {
    gap: 8px;
  }
  .groupbar input {
    width: 64px;
    margin-left: 4px;
  }
  .groups {
    display: grid;
    gap: 8px;
    max-height: 480px;
    overflow: auto;
    font-weight: 400;
    color: var(--text);
  }
  .group {
    border: 1px solid var(--border);
    border-radius: var(--radius-sm);
    padding: 8px 10px;
  }
  .group ul {
    list-style: none;
    margin: 6px 0 0;
    padding: 0;
    display: grid;
    gap: 4px;
  }
  .group select {
    max-width: 180px;
    font-size: 0.78rem;
  }
  .actions {
    gap: 8px;
  }
</style>
