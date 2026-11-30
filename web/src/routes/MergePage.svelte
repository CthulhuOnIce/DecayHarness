<script lang="ts">
  import type { MergeEvent, MergeJob } from "$core/types";
  import { onDestroy, onMount, tick } from "svelte";
  import Icon from "../components/Icon.svelte";
  import ModelPicker from "../components/ModelPicker.svelte";
  import { api } from "../lib/api";
  import { ago, md, usd } from "../lib/format";
  import { live } from "../lib/live.svelte";
  import { models } from "../lib/models.svelte";
  import { router } from "../lib/router.svelte";
  import { copyText } from "../lib/clipboard";
  import { attempt, toasts } from "../lib/toast.svelte";

  let { id }: { id: string } = $props();

  let m = $state<MergeJob | null>(null);
  let events = $state<MergeEvent[]>([]);
  let streaming = $state("");
  let notFound = $state(false);
  let busy = $state(false);
  let agentModel = $state<string | undefined>();
  let agentVariant = $state<string | undefined>();
  let feed: HTMLDivElement | undefined = $state();

  async function load() {
    try {
      const d = await api.merge(id);
      m = d.merge;
      events = d.events;
      agentModel = d.merge.model;
      agentVariant = d.merge.variant;
      await scrollEnd();
    } catch (err) {
      if (/not found/i.test(String(err))) notFound = true;
      else toasts.error(err);
    }
  }
  onMount(() => {
    models.ensure();
    void load();
  });
  const off = live.subscribe((e) => {
    if (e.type === "merge" && e.merge.id === id) m = e.merge;
    else if (e.type === "merge-event" && e.event.mergeId === id && !events.some((x) => x.id === e.event.id)) {
      events.push(e.event);
      if (e.event.kind === "text") streaming = "";
      void scrollEnd();
    } else if (e.type === "delta" && e.runId === id && e.kind === "text") {
      streaming += e.text;
      void scrollEnd();
    }
  });
  const offRe = live.onReconnect(load);
  onDestroy(() => {
    off();
    offRe();
  });

  async function scrollEnd() {
    await tick();
    if (feed) feed.scrollTop = feed.scrollHeight;
  }

  async function act(fn: () => Promise<unknown>, ok?: string) {
    busy = true;
    const r = await attempt(fn, ok);
    busy = false;
    return r;
  }

  const current = $derived(m?.items.find((i) => i.status === "conflict" || i.status === "resolving"));
  const statusBadge = (s: string) =>
    s === "merged" || s === "up-to-date" || s === "applied" || s === "done"
      ? "succeeded"
      : s === "conflict"
        ? "waiting"
        : s === "resolving" || s === "running"
          ? "running"
          : s === "pending"
            ? ""
            : s;

  async function remove() {
    if (!m) return;
    const alsoBranch = confirm(`Delete this merge and its worktree?\n\nOK also deletes the branch ${m.branch}; Cancel keeps everything.`);
    if (!alsoBranch) return;
    if (await act(() => api.deleteMerge(id, true), "Merge deleted.")) router.go("/merges");
  }
  async function copy(text: string) {
    toasts.show((await copyText(text)) ? "Copied." : "Couldn't copy; select the text instead.");
  }
</script>

{#if notFound}
  <div class="page empty"><h1>Merge not found</h1><p><a href="/merges">Back to merges</a></p></div>
{:else if !m}
  <div class="page empty"><div class="spinner" style="margin:auto"></div></div>
{:else}
  <div class="page">
    <a class="back small" href="/merges"><Icon name="back" size={14} /> Merges</a>
    <header class="head">
      <div class="row wrap">
        <h1 class="grow">Merge into <code>{m.target}</code></h1>
        {#if m.status === "running" || m.status === "conflict" || m.status === "resolving"}
          <button class="btn sm danger" disabled={busy} onclick={() => confirm("Cancel this merge? The worktree is kept.") && act(() => api.mergeCancel(id), "Cancelled.")}><Icon name="stop" size={14} /> Cancel</button>
        {:else}
          <button class="btn sm ghost danger" onclick={remove} title="Delete" aria-label="Delete merge"><Icon name="trash" size={14} /></button>
        {/if}
      </div>
      <div class="meta row wrap small">
        <span class="badge {statusBadge(m.status)}"><span class="dot {statusBadge(m.status)}"></span>{m.status}</span>
        <button class="chip" onclick={() => copy(m!.branch)} title="Copy branch"><Icon name="branch" size={13} /> <code>{m.branch}</code></button>
        <button class="chip" onclick={() => copy(m!.workspace)} title="Copy worktree path"><Icon name="file" size={13} /> <code>{m.workspace}</code></button>
        {#if m.costUsd}<span class="muted">{usd(m.costUsd)}</span>{/if}
        <span class="muted">started {ago(m.created)}</span>
      </div>
      {#if m.error}<div class="err small"><Icon name="warn" size={14} /> {m.error}</div>{/if}
    </header>

    <div class="layout">
      <section>
        <ol class="steps card">
          <li class="step base">
            <span class="num"><Icon name="flag" size={12} /></span>
            <div class="grow"><b>{m.target}</b> <span class="muted small">at {m.base.slice(0, 7)}</span></div>
          </li>
          {#each m.items as it, i (it.branch)}
            <li class="step {it.status}">
              <span class="num">{i + 1}</span>
              <div class="grow names">
                <div class="row wrap">
                  {#if it.runId}<a href="/runs/{it.runId}"><b>{it.title}</b></a>{:else}<b>{it.title}</b>{/if}
                  <span class="badge {statusBadge(it.status)}">{it.status}</span>
                  {#if it.resolvedBy}<span class="badge">resolved by {it.resolvedBy === "agent" ? "agent" : "you"}</span>{/if}
                </div>
                <span class="mono small muted ellipsis">{it.branch}{it.commit ? ` · ${it.commit.slice(0, 7)}` : ""}</span>
                {#if it.conflicts.length && (it.status === "conflict" || it.status === "resolving" || it.resolvedBy)}
                  <ul class="files">
                    {#each it.conflicts as f}<li><code>{f}</code></li>{/each}
                  </ul>
                {/if}
                {#if it.error}<div class="small err-text">{it.error}</div>{/if}
              </div>
            </li>
          {/each}
        </ol>

        {#if m.status === "conflict" && current}
          <div class="action card">
            <div class="row"><Icon name="warn" size={18} /><b class="grow">Conflict merging {current.title}</b></div>
            <p class="small">{current.conflicts.length} file{current.conflicts.length > 1 ? "s" : ""} conflict with what's already merged. Choose how to resolve them:</p>
            <div class="choice">
              <ModelPicker
                label="Merge agent model"
                value={agentModel}
                variant={agentVariant}
                inheritLabel={models.settings.defaultModel ? "Gauntlet default" : "OpenCode's default"}
                inheritRef={models.fallback().ref}
                onchange={(mm, v) => ((agentModel = mm), (agentVariant = v))}
              />
              <button class="btn primary" disabled={busy} onclick={() => act(() => api.mergeAgent(id, agentModel, agentVariant))}>
                <Icon name="bot" size={16} /> Resolve with agent
              </button>
            </div>
            <div class="manual small">
              <p>Or resolve by hand in <button class="link mono" onclick={() => copy(m!.workspace)}>{m.workspace}</button>, then:</p>
              <div class="row wrap">
                <button class="btn sm" disabled={busy} onclick={() => act(() => api.mergeContinue(id), "Resolution committed.")}><Icon name="check" size={14} /> I resolved it, continue</button>
                <button class="btn sm ghost" disabled={busy} onclick={() => act(() => api.mergeSkip(id), "Skipped.")}>Skip this branch</button>
              </div>
            </div>
          </div>
        {:else if m.status === "done"}
          <div class="action card ok">
            <div class="row"><Icon name="check" size={18} /><b class="grow">Ready to apply</b></div>
            <p class="small">
              <code>{m.branch}</code> has every merged branch. Apply fast-forwards <code>{m.target}</code> to it (it refuses if
              <code>{m.target}</code> moved or has uncommitted changes in its checkout).
            </p>
            <div class="row"><button class="btn pass" disabled={busy} onclick={() => act(() => api.mergeApply(id), `${m!.target} updated.`)}><Icon name="branch" size={16} /> Apply to {m.target}</button></div>
          </div>
        {:else if m.status === "applied"}
          <div class="action card ok">
            <div class="row"><Icon name="check" size={18} /><b class="grow"><code>{m.target}</code> was fast-forwarded to the merge result.</b></div>
          </div>
        {/if}
      </section>

      <section class="feed card" aria-live="polite">
        <header class="feed-head row">
          <b class="grow">Activity</b>
          {#if m.status === "resolving"}<span class="badge running"><span class="dot running"></span>merge agent working</span>{/if}
        </header>
        <div class="scroll" bind:this={feed}>
          {#each events as e (e.id)}
            {#if e.kind === "prompt"}
              <details class="ev box">
                <summary><Icon name="send" size={13} /> Gauntlet → merge agent · {e.title}</summary>
                <div class="md small">{@html md(e.body)}</div>
              </details>
            {:else if e.kind === "tool"}
              <details class="ev box">
                <summary><Icon name="code" size={13} /> <b class="mono">{e.title}</b> <span class="muted mono small">{String((e.data?.input as Record<string, unknown> | undefined)?.path ?? "")}</span></summary>
                {#if e.body}<pre>{e.body}</pre>{/if}
              </details>
            {:else if e.kind === "text"}
              <div class="ev md">{@html md(e.body)}</div>
            {:else if e.kind === "reasoning"}
              <details class="ev box"><summary class="muted">Thinking</summary><div class="small muted pre">{e.body}</div></details>
            {:else}
              <div class="ev line {e.kind}">
                <Icon name={e.kind === "error" ? "warn" : e.kind === "git" ? "branch" : "info"} size={14} />
                <div class="grow">
                  {#if e.title}<b>{e.title}</b>{/if}
                  {#if e.body}<div class="md small">{@html md(e.body)}</div>{/if}
                </div>
                <span class="small muted when">{ago(e.ts)}</span>
              </div>
            {/if}
          {/each}
          {#if streaming}<div class="ev md">{@html md(streaming)}<span class="caret"></span></div>{/if}
        </div>
      </section>
    </div>
  </div>
{/if}

<style>
  .back {
    display: inline-flex;
    align-items: center;
    gap: 4px;
    margin-bottom: 6px;
  }
  .head {
    display: grid;
    gap: 8px;
    margin-bottom: 14px;
  }
  .meta {
    gap: 8px;
  }
  .chip {
    display: inline-flex;
    align-items: center;
    gap: 4px;
    max-width: 100%;
    border: 1px solid var(--border);
    background: var(--surface);
    border-radius: 999px;
    padding: 1px 8px;
    color: var(--text-2);
    cursor: copy;
    font-size: 0.8rem;
    min-width: 0;
  }
  .chip code {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .err {
    display: flex;
    gap: 6px;
    align-items: center;
    color: var(--fail);
    background: var(--fail-soft);
    padding: 6px 10px;
    border-radius: var(--radius-sm);
  }
  .err-text {
    color: var(--fail);
  }
  .layout {
    display: grid;
    grid-template-columns: minmax(0, 1fr) minmax(0, 1.1fr);
    gap: 14px;
    align-items: start;
  }
  section {
    display: grid;
    gap: 12px;
    min-width: 0;
  }
  .steps {
    list-style: none;
    margin: 0;
    padding: 6px 0;
  }
  .step {
    display: flex;
    gap: 12px;
    padding: 10px 14px;
    position: relative;
  }
  .step + .step::before {
    content: "";
    position: absolute;
    left: 25px;
    top: -10px;
    height: 20px;
    width: 2px;
    background: var(--border);
  }
  .num {
    display: grid;
    place-items: center;
    flex: none;
    width: 24px;
    height: 24px;
    border-radius: 50%;
    background: var(--bg-sunk);
    color: var(--text-2);
    font: 700 0.75rem var(--sans);
  }
  .step.merged .num,
  .step.up-to-date .num {
    background: var(--pass-soft);
    color: var(--pass);
  }
  .step.conflict .num {
    background: var(--wait-soft);
    color: var(--wait);
  }
  .step.resolving .num {
    background: var(--info-soft);
    color: var(--info);
  }
  .step.failed .num,
  .step.skipped .num {
    background: var(--fail-soft);
    color: var(--fail);
  }
  .names {
    display: grid;
    gap: 2px;
    min-width: 0;
  }
  .names .row {
    gap: 6px;
  }
  .files {
    margin: 4px 0 0;
    padding-left: 1.2em;
    font-size: 0.82rem;
  }
  .action {
    display: grid;
    gap: 10px;
    padding: 14px 16px;
    border: 1.5px solid color-mix(in srgb, var(--wait) 55%, var(--border));
    box-shadow: 0 0 0 4px color-mix(in srgb, var(--wait) 10%, transparent);
  }
  .action.ok {
    border-color: color-mix(in srgb, var(--pass) 50%, var(--border));
    box-shadow: none;
  }
  .action p {
    margin: 0;
  }
  .choice {
    display: grid;
    gap: 8px;
  }
  .manual {
    padding-top: 10px;
    border-top: 1px solid var(--border);
    display: grid;
    gap: 6px;
  }
  .link {
    border: 0;
    background: none;
    padding: 0;
    color: var(--accent-text);
    cursor: copy;
    overflow-wrap: anywhere;
    text-align: left;
  }
  .feed {
    display: flex;
    flex-direction: column;
    height: 70vh;
  }
  .feed-head {
    padding: 10px 14px;
    border-bottom: 1px solid var(--border);
  }
  .scroll {
    flex: 1;
    overflow-y: auto;
    padding: 12px 14px 20px;
    display: grid;
    align-content: start;
    gap: 8px;
  }
  .ev.box {
    border: 1px solid var(--border);
    border-radius: var(--radius-sm);
    background: var(--surface-2);
  }
  .ev.box summary {
    display: flex;
    gap: 6px;
    align-items: center;
    padding: 6px 10px;
    cursor: pointer;
    font-size: 0.84rem;
    list-style: none;
  }
  .ev.box > :not(summary) {
    padding: 0 10px 10px;
  }
  .ev pre,
  .pre {
    margin: 0;
    white-space: pre-wrap;
    font-size: 0.76rem;
  }
  .ev.line {
    display: flex;
    gap: 8px;
    align-items: flex-start;
    font-size: 0.88rem;
  }
  .ev.line.error {
    color: var(--fail);
  }
  .ev.line.git :global(svg) {
    color: var(--accent-text);
  }
  .ev.line .md :global(p) {
    margin: 2px 0;
  }
  .when {
    white-space: nowrap;
  }
  .caret {
    display: inline-block;
    width: 7px;
    height: 1em;
    background: var(--accent);
    vertical-align: text-bottom;
    animation: pulse 1s steps(2) infinite;
  }
  @media (max-width: 900px) {
    .layout {
      grid-template-columns: minmax(0, 1fr);
    }
    .feed {
      height: 60vh;
    }
  }
</style>
