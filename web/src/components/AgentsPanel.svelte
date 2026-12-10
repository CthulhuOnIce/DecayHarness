<script lang="ts">
  import type { Activity, AgentSession, ServerEvent, Visit } from "$core/types";
  import { onDestroy, tick, untrack } from "svelte";
  import { api } from "../lib/api";
  import { md, tokens, usd } from "../lib/format";
  import { type GPipeline, stageOrder } from "../lib/graph-model";
  import { live } from "../lib/live.svelte";
  import Icon from "./Icon.svelte";

  let {
    runId,
    graph,
    sessions,
    visits,
    currentStage,
    focus = $bindable(null),
  }: {
    runId: string;
    graph: GPipeline;
    sessions: AgentSession[];
    visits: Visit[];
    currentStage: string | null;
    /** "stage" or "stage/sessionId" */
    focus?: string | null;
  } = $props();

  interface Pick {
    stage: string;
    session: string | null;
  }

  // Stages that have something to show, in pipeline order.
  const entries = $derived.by(() => {
    const order = stageOrder(graph);
    const ran = new Set(visits.map((v) => v.stage));
    return order
      .filter((id) => graph.stages.find((s) => s.id === id)?.type !== "gate")
      .filter((id) => ran.has(id) || sessions.some((s) => s.stage === id))
      .map((id) => {
        const st = graph.stages.find((s) => s.id === id)!;
        const top = sessions.filter((s) => s.stage === id && !s.parentId);
        return {
          id,
          title: st?.title ?? id,
          type: st?.type ?? "agent",
          role: st?.role,
          sessions: top.map((t) => ({ s: t, subs: sessions.filter((x) => x.parentId === t.sessionId) })),
          runs: visits.filter((v) => v.stage === id).length,
        };
      });
  });

  function parseFocus(f: string | null): Pick | null {
    if (!f) return null;
    const [stage, session] = f.split("/");
    return { stage, session: session ?? null };
  }

  // Default to the active stage's newest session.
  const pick = $derived.by<Pick | null>(() => {
    const p = parseFocus(focus);
    if (p) return p;
    const stage = currentStage && entries.some((e) => e.id === currentStage) ? currentStage : entries.at(-1)?.id;
    if (!stage) return null;
    const e = entries.find((x) => x.id === stage);
    return { stage, session: e?.sessions.at(-1)?.s.sessionId ?? null };
  });

  // Follow the active agent: when a new stage visit starts and the agent you
  // were watching has finished, switch back to whatever is running now.
  let lastRound = untrack(() => visits.length);
  $effect(() => {
    const n = visits.length;
    const cur = currentStage;
    untrack(() => {
      if (n === lastRound) return;
      lastRound = n;
      const p = parseFocus(focus);
      if (!p) return;
      const sess = p.session ? sessions.find((s) => s.sessionId === p.session) : undefined;
      const working = sess ? sess.state === "busy" || sess.state === "retry" : p.stage === cur;
      if (!working) focus = null;
    });
  });

  let items = $state<Activity[]>([]);
  let loading = $state(false);
  let streaming = $state<{ text: string; kind: "text" | "reasoning" } | null>(null);
  let feed: HTMLDivElement | undefined = $state();
  let follow = $state(true);
  let loadedKey = "";

  function matches(a: { stage: string; sessionId: string | null }, p: Pick) {
    if (a.stage !== p.stage) return false;
    if (p.session === null) return a.sessionId === null || !sessions.some((s) => s.sessionId === a.sessionId);
    return a.sessionId === p.session;
  }

  async function load(p: Pick) {
    const key = `${p.stage}/${p.session}`;
    loadedKey = key;
    loading = true;
    streaming = null;
    try {
      const res = await api.activity(runId, { stage: p.stage, session: p.session ?? undefined, limit: 600 });
      if (loadedKey !== key) return;
      items = p.session ? res : res.filter((a) => matches(a, p));
    } finally {
      if (loadedKey === key) loading = false;
    }
    await scrollEnd(true);
  }

  $effect(() => {
    if (pick) void load(pick);
  });

  const off = live.subscribe((e: ServerEvent) => {
    const p = pick;
    if (!p) return;
    if (e.type === "activity" && e.activity.runId === runId && matches(e.activity, p)) {
      items.push(e.activity);
      if (e.activity.kind === "text" || e.activity.kind === "reasoning") streaming = null;
      void scrollEnd();
    } else if (e.type === "delta" && e.runId === runId && e.stage === p.stage && e.sessionId === p.session) {
      streaming = streaming && streaming.kind === e.kind ? { kind: e.kind, text: streaming.text + e.text } : { kind: e.kind, text: e.text };
      void scrollEnd();
    }
  });
  onDestroy(off);

  async function scrollEnd(force = false) {
    await tick();
    if (feed && (follow || force)) feed.scrollTop = feed.scrollHeight;
  }
  function onScroll() {
    if (!feed) return;
    follow = feed.scrollHeight - feed.scrollTop - feed.clientHeight < 80;
  }

  function choose(stage: string, session: string | null) {
    focus = session ? `${stage}/${session}` : stage;
  }

  const summarize = (input: unknown): string => {
    if (!input || typeof input !== "object") return "";
    const o = input as Record<string, unknown>;
    const v = o.path ?? o.filePath ?? o.file ?? o.command ?? o.pattern ?? o.query ?? o.url ?? o.verdict ?? o.description;
    return typeof v === "string" ? v : "";
  };

  // Merge consecutive command output chunks.
  const view = $derived.by(() => {
    const out: Activity[] = [];
    for (const a of items) {
      const prev = out.at(-1);
      if (a.kind === "output" && prev?.kind === "output") out[out.length - 1] = { ...prev, body: prev.body + a.body };
      else out.push(a);
    }
    return out;
  });
  const selectedSession = $derived(pick?.session ? sessions.find((s) => s.sessionId === pick.session) : undefined);
</script>

<div class="agents">
  <nav class="list card" aria-label="Agents">
    {#if !entries.length}
      <div class="small muted pad">No stage has run yet.</div>
    {/if}
    {#each entries as e (e.id)}
      <div class="stage">
        <div class="stage-title small">
          <Icon name={e.type === "command" ? "terminal" : e.type === "lookup" ? "search" : e.type === "fill" ? "edit" : e.type === "compose" ? "file" : e.type === "research" ? "search" : e.type === "vars" ? "code" : e.type === "branch" ? "branch" : e.type === "gate" ? "gate" : e.type === "ask" ? "question" : e.role === "reviewer" ? "eye" : e.role === "planner" ? "plan" : e.role === "researcher" ? "search" : "bot"} size={14} />
          <span class="grow ellipsis">{e.title}</span>
          {#if e.runs}<span class="muted mono">×{e.runs}</span>{/if}
          {#if currentStage === e.id}<span class="dot running"></span>{/if}
        </div>
        {#if e.type !== "agent"}
          <button class="sess" aria-current={pick?.stage === e.id && !pick.session} onclick={() => choose(e.id, null)}>
            <span class="grow">{e.type === "command" ? "Output" : e.type === "lookup" || e.type === "research" ? "Results" : e.type === "fill" ? "Filled in" : e.type === "compose" ? "Article" : e.type === "vars" ? "Variables" : "Activity"}</span>
          </button>
        {/if}
        {#each e.sessions as { s, subs } (s.sessionId)}
          <button class="sess" aria-current={pick?.session === s.sessionId} onclick={() => choose(e.id, s.sessionId)}>
            <span class="dot {s.state}"></span>
            <span class="grow ellipsis">{e.sessions.length > 1 ? `Session ${e.sessions.indexOf(e.sessions.find((x) => x.s === s)!) + 1}` : "Main session"}</span>
            {#if s.costUsd}<span class="muted mono small">{usd(s.costUsd)}</span>{/if}
          </button>
          {#each subs as sub (sub.sessionId)}
            <button class="sess sub" aria-current={pick?.session === sub.sessionId} onclick={() => choose(e.id, sub.sessionId)}>
              <span class="dot {sub.state}"></span>
              <span class="grow ellipsis">↳ {sub.title}</span>
            </button>
          {/each}
        {/each}
      </div>
    {/each}
  </nav>

  <section class="feed card" aria-live="polite">
    {#if pick}
      <header class="feed-head row">
        {#if focus}
          <button class="btn ghost sm follow" onclick={() => (focus = null)} title="Show whichever agent is working">Follow active</button>
        {:else}
          <span class="badge running follow" title="Switches automatically to the agent that is working">following</span>
        {/if}
        <b class="grow ellipsis">{graph.stages.find((s) => s.id === pick.stage)?.title ?? pick.stage}{selectedSession?.parentId ? ` · ${selectedSession.title}` : ""}</b>
        {#if selectedSession}
          <span class="small muted mono model" title={selectedSession.model ?? "OpenCode default"}>{selectedSession.model ?? "OpenCode default"}</span>
          <span class="small muted mono">{tokens(selectedSession.tokens)} tok · {usd(selectedSession.costUsd)}</span>
          <span class="badge {selectedSession.state}">{selectedSession.state}</span>
        {/if}
      </header>
      <div class="scroll" bind:this={feed} onscroll={onScroll}>
        {#if loading && !items.length}
          <div class="empty"><div class="spinner" style="margin:auto"></div></div>
        {:else if !view.length && !streaming}
          <div class="empty small">Nothing yet.</div>
        {/if}
        {#each view as a (a.id)}
          {#if a.kind === "prompt"}
            <details class="act prompt">
              <summary><Icon name="send" size={13} /> DecayHarness → agent · {a.title}</summary>
              <div class="md small">{@html md(a.body)}</div>
            </details>
          {:else if a.kind === "text"}
            <div class="act text md">{@html md(a.body)}</div>
          {:else if a.kind === "reasoning"}
            <details class="act reasoning">
              <summary>Thinking</summary>
              <div class="small">{a.body}</div>
            </details>
          {:else if a.kind === "tool"}
            <details class="act tool" class:failed={a.data?.failed}>
              <summary>
                <Icon name={a.title?.startsWith("decay_") ? "flag" : "code"} size={13} />
                <b class="mono">{a.title}</b>
                <span class="muted mono ellipsis arg">{summarize(a.data?.input)}</span>
              </summary>
              {#if a.data?.input && Object.keys(a.data.input as object).length}
                <pre class="io">{JSON.stringify(a.data.input, null, 2)}</pre>
              {/if}
              {#if a.body}<pre class="io out">{a.body}</pre>{/if}
            </details>
          {:else if a.kind === "output"}
            <pre class="act output">{a.body}</pre>
          {:else if a.kind === "error"}
            <div class="act error"><Icon name="warn" size={14} /> <b>{a.title}</b> {a.body}</div>
          {:else}
            <div class="act status small muted"><Icon name="info" size={13} /> {a.body}</div>
          {/if}
        {/each}
        {#if streaming}
          <div class="act {streaming.kind === 'text' ? 'text md' : 'reasoning-live small'}">
            {#if streaming.kind === "text"}{@html md(streaming.text)}{:else}{streaming.text}{/if}<span class="caret"></span>
          </div>
        {/if}
      </div>
      {#if !follow}
        <button class="btn sm jump" onclick={() => ((follow = true), scrollEnd(true))}><Icon name="down" size={14} /> Latest</button>
      {/if}
    {:else}
      <div class="empty">Select an agent.</div>
    {/if}
  </section>
</div>

<style>
  .agents {
    display: grid;
    grid-template-columns: 260px 1fr;
    gap: 12px;
    min-height: 60vh;
  }
  .list {
    padding: 6px;
    align-self: start;
    max-height: 75vh;
    overflow-y: auto;
  }
  .pad {
    padding: 10px;
  }
  .stage + .stage {
    margin-top: 6px;
    border-top: 1px solid var(--border);
    padding-top: 6px;
  }
  .stage-title {
    display: flex;
    align-items: center;
    gap: 6px;
    padding: 6px 8px 4px;
    font-weight: 700;
    color: var(--text-2);
  }
  .sess {
    display: flex;
    align-items: center;
    gap: 8px;
    width: 100%;
    border: 0;
    background: none;
    text-align: left;
    padding: 7px 8px 7px 14px;
    border-radius: var(--radius-sm);
    font: 0.86rem var(--sans);
    color: var(--text);
    cursor: pointer;
    min-height: 36px;
  }
  .sess.sub {
    padding-left: 26px;
    color: var(--text-2);
  }
  .sess:hover {
    background: var(--surface-2);
  }
  .sess[aria-current="true"] {
    background: var(--accent-soft);
    color: var(--accent-text);
  }
  .feed {
    position: relative;
    display: flex;
    flex-direction: column;
    min-width: 0;
    height: 75vh;
  }
  .feed-head .model {
    max-width: 30%;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .follow {
    flex: none;
  }
  .feed-head {
    padding: 10px 14px;
    border-bottom: 1px solid var(--border);
  }
  .scroll {
    flex: 1;
    overflow-y: auto;
    padding: 12px 14px 24px;
    display: grid;
    align-content: start;
    gap: 8px;
  }
  .act {
    min-width: 0;
  }
  .act.text {
    font-size: 0.92rem;
  }
  details.act {
    border: 1px solid var(--border);
    border-radius: var(--radius-sm);
    background: var(--surface-2);
  }
  details.act summary {
    display: flex;
    align-items: center;
    gap: 6px;
    padding: 6px 10px;
    cursor: pointer;
    font-size: 0.84rem;
    min-height: 32px;
    list-style: none;
  }
  details.act summary::-webkit-details-marker {
    display: none;
  }
  details.act > :not(summary) {
    padding: 0 10px 10px;
  }
  .prompt summary {
    color: var(--accent-text);
  }
  .reasoning summary {
    color: var(--text-3);
    font-style: italic;
  }
  .reasoning div,
  .reasoning-live {
    color: var(--text-3);
    white-space: pre-wrap;
  }
  .tool.failed {
    border-color: color-mix(in srgb, var(--fail) 40%, var(--border));
  }
  .arg {
    min-width: 0;
    flex: 1;
  }
  pre.io,
  pre.output {
    margin: 0;
    background: var(--code-bg);
    border: 1px solid var(--border);
    border-radius: var(--radius-sm);
    padding: 8px 10px;
    font-size: 0.76rem;
    overflow-x: auto;
    white-space: pre-wrap;
    word-break: break-word;
    max-height: 360px;
    overflow-y: auto;
  }
  pre.io.out {
    margin-top: 6px;
  }
  .error {
    color: var(--fail);
    font-size: 0.88rem;
    display: flex;
    gap: 6px;
    align-items: flex-start;
  }
  .status {
    display: flex;
    gap: 6px;
    align-items: center;
  }
  .caret {
    display: inline-block;
    width: 7px;
    height: 1em;
    background: var(--accent);
    vertical-align: text-bottom;
    margin-left: 2px;
    animation: pulse 1s steps(2) infinite;
  }
  .jump {
    position: absolute;
    bottom: 12px;
    left: 50%;
    transform: translateX(-50%);
    box-shadow: var(--shadow-lg);
  }
  @media (max-width: 760px) {
    .agents {
      grid-template-columns: 1fr;
    }
    .list {
      max-height: 38vh;
    }
    .feed {
      height: 70vh;
    }
  }
</style>
