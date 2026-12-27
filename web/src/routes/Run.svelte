<script lang="ts">
  import type { RunDetail } from "$core/types";
  import { loadPipeline } from "$core/yamlio";
  import { onDestroy, onMount, tick, untrack } from "svelte";
  import AgentsPanel from "../components/AgentsPanel.svelte";
  import UsageTable from "../components/UsageTable.svelte";
  import AskCard from "../components/AskCard.svelte";
  import ArticleView from "../components/ArticleView.svelte";
  import BundleTab from "../components/BundleTab.svelte";
  import PageEditor from "../components/PageEditor.svelte";
  import { DEFAULT_VOCABULARY, type Vocabulary } from "$core/vocabulary";
  import type { ApplyOptions, PageForm } from "$core/edit";
  import Icon from "../components/Icon.svelte";
  import QueuedEditor from "../components/QueuedEditor.svelte";
  import ResearchPanel from "../components/ResearchPanel.svelte";
  import RecoverPanel, { type RecoverMode } from "../components/RecoverPanel.svelte";
  import type { LiveInfo } from "../components/StageNode.svelte";
  import Timeline from "../components/Timeline.svelte";
  import { type ArticleFiles, type RecoverOptions, api } from "../lib/api";
  import type { Place } from "$core/place";
  import { ago, duration, outcomeClass, usd } from "../lib/format";
  import { isQuestionPipeline, stageOrder, toGraph } from "../lib/graph-model";
  import { md } from "../lib/format";
  import { live } from "../lib/live.svelte";
  import { router } from "../lib/router.svelte";
  import { copyText } from "../lib/clipboard";
  import { attempt, toasts } from "../lib/toast.svelte";

  let { id, initialTab }: { id: string; initialTab?: string } = $props();

  type Tab = "conversation" | "article" | "research" | "bundle" | "answer" | "agents" | "graph";
  const TABS: Tab[] = ["conversation", "article", "research", "bundle", "answer", "agents", "graph"];
  let d = $state<RunDetail | null>(null);
  /** RESEARCH.md, shown if the Research tab fails to render. */
  let researchFallback = $state<string | null>(null);
  let notFound = $state(false);
  // "activity" opens the conversation; the old tab names still work in links.
  const startTab = untrack(() => (initialTab === "activity" ? "conversation" : initialTab));
  let tab = $state<Tab>((TABS.includes(startTab as Tab) ? startTab : "conversation") as Tab);
  let focus = $state<string | null>(null);
  /** The article (folder now, or a revision) and where it is. */
  let files = $state<ArticleFiles | null>(null);
  let rev = $state<number | undefined>(undefined);
  let place = $state<Place | null>(null);
  let site = $state<string | null>(null);
  let loadingArticle = false;
  let articleStale = $state(true);
  let editing = $state(false);
  let saving = $state(false);
  let vocab = $state<Vocabulary>(DEFAULT_VOCABULARY);
  async function startEditing() {
    vocab = await api.vocabulary().catch(() => DEFAULT_VOCABULARY);
    editing = true;
  }
  async function saveDetails(index: number, form: PageForm, opts: ApplyOptions, note: string) {
    saving = true;
    const res = await attempt(() => api.editPage(id, { page: index, ...form, keepOldName: opts.keepOldName, replaceEdited: opts.replaceEdited, note }));
    saving = false;
    if (res) {
      toasts.show(res.changed.length ? `Saved ${res.changed.join(", ")} as a new revision.${res.notes.length ? ` ${res.notes.join(" ")}` : ""}` : "Nothing changed.");
      editing = false;
      articleStale = true;
      void loadArticle();
    }
  }
  let comment = $state("");
  let posting = $state(false);
  let menu = $state(false);
  let exportMenu = $state(false);

  async function copyMarkdown() {
    exportMenu = false;
    try {
      const res = await fetch(`/api/runs/${id}/export.md`);
      if (!res.ok) throw new Error(`export failed (${res.status})`);
      toasts.show((await copyText(await res.text())) ? "Conversation copied as markdown." : "Couldn't copy. Use Download instead.");
    } catch (err) {
      toasts.error(err);
    }
  }
  let now = $state(Date.now());

  const run = $derived(d?.run);
  const pipelineJs = $derived(run ? ((loadPipeline(run.pipelineYaml).doc.toJS() ?? {}) as Record<string, any>) : {});
  const graph = $derived(toGraph(pipelineJs));
  /** A question (Research question): it ends in an answer, not an article. */
  const question = $derived(isQuestionPipeline(pipelineJs));
  const answers = $derived((d?.log ?? []).filter((e) => e.kind === "research"));
  const order = $derived(stageOrder(graph));
  const active = $derived(run && (run.status === "running" || run.status === "waiting" || run.status === "paused"));
  const openAsks = $derived(d?.asks.filter((a) => !a.resolved) ?? []);
  const plan = $derived(d ? [...d.log].reverse().find((e) => e.kind === "plan") : undefined);
  let showPlan = $state(false);
  const loops = $derived(Object.entries(run?.meta?.loops ?? {}).filter(([, l]) => l.items.length));
  let showItems = $state(true);
  const currentStage = $derived(run && active ? run.stage : null);
  const check = $derived(run?.meta?.lastCheck);
  let starting = $state(false);
  async function startNow() {
    starting = true;
    await attempt(() => api.startRun(id, !!run?.meta?.autoStart), "Started.");
    starting = false;
  }

  const liveInfo = $derived.by(() => {
    const m: Record<string, LiveInfo> = {};
    if (!d) return m;
    for (const s of graph.stages) {
      const vs = d.visits.filter((v) => v.stage === s.id);
      const last = [...vs].reverse().find((v) => v.outcome);
      const visits = vs.filter((v) => v.outcome).length;
      const ls = run?.meta?.loops?.[s.id];
      m[s.id] = {
        current: currentStage === s.id,
        visits,
        used: visits - (run?.meta?.visitBase?.[s.id] ?? 0),
        last: last?.outcome ?? null,
        ...(ls ? { progress: `${ls.items.filter((i) => i.status === "done").length}/${ls.items.length}` } : {}),
      };
    }
    if (run && !active && run.stage) m[run.stage] = { ...m[run.stage], last: run.status === "succeeded" ? "success" : run.status };
    return m;
  });
  const edgeCounts = $derived.by(() => {
    const c: Record<string, number> = {};
    for (const e of d?.log ?? []) if (e.kind === "transition" && e.stage && e.outcome) c[`${e.stage}:${e.outcome}`] = (c[`${e.stage}:${e.outcome}`] ?? 0) + 1;
    return c;
  });
  const forceOptions = $derived(currentStage ? Object.keys(graph.stages.find((s) => s.id === currentStage)?.on ?? {}) : []);

  let tabChosen = untrack(() => TABS.includes(startTab as Tab));
  async function load() {
    try {
      d = await api.run(id);
      // A finished article opens on the article; one being written, on the conversation.
      if (!tabChosen && d) {
        tabChosen = true;
        if (isQuestionPipeline((loadPipeline(d.run.pipelineYaml).doc.toJS() ?? {}) as Record<string, any>)) {
          if (d.log.some((e) => e.kind === "research")) tab = "answer";
        } else if (d.run.status === "succeeded" || (d.revisions.length && !["running", "waiting", "queued"].includes(d.run.status))) tab = "article";
      }
    } catch (err) {
      if (/not found/i.test(String(err))) notFound = true;
      else toasts.error(err);
    }
  }
  async function loadArticle() {
    if (loadingArticle) return;
    loadingArticle = true;
    articleStale = false;
    try {
      // The map comes on its own: the article never waits on the site.
      if (!place) api.place(id).then((p) => (place = p), () => {});
      if (site === null) api.settings().then((s) => (site = s.decaynetUrl ?? ""), () => (site = ""));
      files = await api.article(id, rev);
    } catch (err) {
      toasts.error(err);
    } finally {
      loadingArticle = false;
    }
  }
  async function replace() {
    place = await api.place(id, true).catch((err) => (toasts.error(err), place));
  }

  onMount(() => {
    void load();
    const t = setInterval(() => (now = Date.now()), 15_000);
    return () => clearInterval(t);
  });

  const offLive = live.subscribe((e) => {
    if (!d) return;
    switch (e.type) {
      case "run":
        if (e.run.id === id) d.run = e.run;
        break;
      case "log":
        if (e.entry.runId === id && !d.log.some((x) => x.id === e.entry.id)) {
          d.log.push(e.entry);
          if (e.entry.kind === "revision" || e.entry.kind === "check") {
            articleStale = true;
            if ((tab === "article" || tab === "bundle") && rev === undefined) void loadArticle();
          }
        }
        break;
      case "visit":
        if (e.visit.runId === id) {
          const i = d.visits.findIndex((v) => v.id === e.visit.id);
          if (i >= 0) d.visits[i] = e.visit;
          else d.visits.push(e.visit);
        }
        break;
      case "session":
        if (e.session.runId === id) {
          const i = d.sessions.findIndex((s) => s.sessionId === e.session.sessionId);
          if (i >= 0) d.sessions[i] = e.session;
          else d.sessions.push(e.session);
        }
        break;
      case "ask":
        if (e.ask.runId === id) {
          const i = d.asks.findIndex((a) => a.id === e.ask.id);
          if (i >= 0) d.asks[i] = e.ask;
          else d.asks.push(e.ask);
        }
        break;
    }
  });
  const offRe = live.onReconnect(load);
  onDestroy(() => {
    offLive();
    offRe();
  });

  let lastRev: number | undefined = undefined;
  $effect(() => {
    if (rev !== lastRev) {
      lastRev = rev;
      articleStale = true;
    }
    if ((tab === "article" || tab === "bundle") && (articleStale || !files)) void loadArticle();
  });

  async function jumpToAsk() {
    setTab("conversation");
    await tick();
    document.getElementById(`ask-${openAsks[0]?.id}`)?.scrollIntoView({ behavior: "smooth", block: "start" });
  }
  /** The three tabs: what it made, what happened, what was found. Each groups its views. */
  type Group = "article" | "activity" | "research";
  const groupOf = (t: Tab): Group => (t === "article" || t === "bundle" || t === "answer" ? "article" : t === "research" ? "research" : "activity");
  const group = $derived(groupOf(tab));
  /** The view each tab was last on. */
  let lastIn = $state<Record<Group, Tab>>({ article: "article", activity: "conversation", research: "research" });
  $effect(() => {
    lastIn[groupOf(tab)] = tab;
  });
  function setGroup(g: Group) {
    setTab(g === "article" && question ? (lastIn.article === "bundle" ? "answer" : lastIn.article === "article" ? "answer" : lastIn.article) : lastIn[g]);
  }
  function setTab(t: Tab) {
    tabChosen = true;
    tab = t;
    const url = new URL(location.href);
    url.searchParams.set("tab", t);
    history.replaceState(null, "", url);
  }

  async function postComment(e: SubmitEvent) {
    e.preventDefault();
    if (!comment.trim()) return;
    posting = true;
    if (await attempt(() => api.comment(id, comment.trim()))) comment = "";
    posting = false;
  }

  async function force(outcome: string) {
    menu = false;
    const why = prompt(`End "${currentStage}" with outcome "${outcome}". Comment for the conversation:`, "");
    if (why === null) return;
    await attempt(() => api.force(id, outcome, why), `Forced ${outcome}.`);
  }

  /** Retry, re-run or switch model: which panel is open. */
  let recover = $state<RecoverMode | null>(null);
  let recoverModes = $state<RecoverMode[]>([]);
  let recovering = $state(false);
  const stopped = $derived(run?.status === "failed" || run?.status === "cancelled");
  const ownModels = $derived(Object.values((pipelineJs.stages ?? {}) as Record<string, { model?: unknown } | null>).some((s) => !!s?.model));
  function openRecover(mode: RecoverMode, modes: RecoverMode[]) {
    menu = false;
    recoverModes = modes;
    recover = mode;
  }
  async function quickRetry() {
    recovering = true;
    await attempt(() => api.retry(id), "Retrying.");
    recovering = false;
  }
  async function doRecover(action: "retry" | "rerun" | "model", opts: RecoverOptions) {
    recovering = true;
    if (action === "rerun") {
      const fresh = await attempt(() => api.rerun(id, opts), "Re-running as a new run.");
      if (fresh) {
        recover = null;
        router.go(`/runs/${fresh.id}`);
      }
    } else if (action === "model") {
      if (await attempt(() => api.switchModel(id, { model: opts.model ?? null, variant: opts.variant, allStages: opts.allStages }), "Model switched.")) recover = null;
    } else if (await attempt(() => api.retry(id, opts), "Retrying.")) recover = null;
    recovering = false;
  }

  async function del() {
    if (!run) return;
    const files = run.workspace && confirm(`Delete this run.\n\nAlso delete its article folder?\n${run.workspace}\n\nOK deletes the folder too; Cancel keeps it.`);
    if (!confirm("Delete the run's conversation and revisions?")) return;
    if (await attempt(() => api.deleteRun(id, !!files), files ? "Run and folder deleted." : "Run deleted; the folder is kept.")) router.go(run.batchId ? `/batches/${run.batchId}` : "/");
  }

  async function copy(text: string) {
    toasts.show((await copyText(text)) ? "Copied." : "Couldn't copy; select the text instead.");
  }
</script>

{#if notFound}
  <div class="page empty"><h1>Run not found</h1><p><a href="/">Back to runs</a></p></div>
{:else if !d || !run}
  <div class="page empty"><div class="spinner" style="margin:auto"></div></div>
{:else}
  <div class="page">
    {#if run.batchId}
      <a class="back small" href="/batches/{run.batchId}"><Icon name="back" size={14} /> {d.batch?.name ?? "Batch"}</a>
    {:else}
      <a class="back small" href="/"><Icon name="back" size={14} /> Articles</a>
    {/if}
    <header class="head">
      <div class="title-row">
        <h1 class="grow">{run.title}</h1>
        <div class="controls row">
          {#if run.workspace && !question}
            <a class="btn sm" href="/api/runs/{id}/bundle.json" download title="Download the article as a Decaynet bundle (bundle.json)"><Icon name="download" size={14} /><span class="hide-sm">Download</span></a>
          {/if}
          <div class="menu-wrap">
            <button class="btn sm" onclick={() => (exportMenu = !exportMenu)} aria-expanded={exportMenu} title="Download the article or the conversation">
              <Icon name="file" size={14} /><span class="hide-sm">Export</span>
            </button>
            {#if exportMenu}
              <div class="menu card">
                {#if run.workspace}
                  <a href="/api/runs/{id}/bundle.json" download onclick={() => (exportMenu = false)}><Icon name="file" size={14} /> The article (bundle.json)</a>
                  <a href="/api/runs/{id}/images.md" download onclick={() => (exportMenu = false)}><Icon name="file" size={14} /> Its images (images.md)</a>
                {/if}
                <a href="/api/runs/{id}/export.md" download onclick={() => (exportMenu = false)}><Icon name="file" size={14} /> Conversation (.md)</a>
                <a href="/api/runs/{id}/export.md?bundle=1" download onclick={() => (exportMenu = false)}><Icon name="code" size={14} /> Conversation with the bundle</a>
                <button onclick={copyMarkdown}><Icon name="copy" size={14} /> Copy as markdown</button>
                <a href="/api/runs/{id}/export.md?inline=1" target="_blank" rel="noopener" onclick={() => (exportMenu = false)}><Icon name="eye" size={14} /> Open as text</a>
              </div>
            {/if}
          </div>
          {#if run.status === "running" || run.status === "waiting"}
            <button class="btn sm" onclick={() => attempt(() => api.pause(id), "Will pause after this stage.")} title="Pause after the current stage"><Icon name="pause" size={14} /><span class="hide-sm">Pause</span></button>
          {:else if run.status === "paused"}
            <button class="btn sm primary" onclick={() => attempt(() => api.resume(id))}><Icon name="play" size={14} /> Resume</button>
          {/if}
          {#if run.status === "queued"}
            <button class="btn sm primary" disabled={starting} onclick={startNow}><Icon name="play" size={14} /> {run.meta?.autoStart ? "Start now" : "Start"}</button>
            <button class="btn sm ghost danger" onclick={() => confirm("Cancel this run?") && attempt(() => api.cancel(id), "Cancelled.")} title="Cancel" aria-label="Cancel run"><Icon name="stop" size={14} /></button>
          {:else if active}
            <div class="menu-wrap">
              <button class="btn sm icon" onclick={() => (menu = !menu)} aria-label="More actions" aria-expanded={menu}><Icon name="dots" /></button>
              {#if menu}
                <div class="menu card">
                  {#if run.status !== "paused"}
                    <button onclick={() => ((menu = false), attempt(() => api.pause(id, true), "Interrupted; the stage re-runs on resume."))}><Icon name="pause" size={14} /> Interrupt now</button>
                  {/if}
                  {#if forceOptions.length}
                    <div class="menu-label">Force outcome of {currentStage}</div>
                    {#each forceOptions as o}<button onclick={() => force(o)}><span class="badge {outcomeClass(o)}">{o}</span></button>{/each}
                  {/if}
                  <button onclick={() => openRecover("model", ["model"])}><Icon name="bot" size={14} /> Switch model…</button>
                  <button class="danger" onclick={() => ((menu = false), confirm("Cancel this run?") && attempt(() => api.cancel(id), "Cancelled."))}><Icon name="stop" size={14} /> Cancel run</button>
                </div>
              {/if}
            </div>
          {:else}
            {#if stopped}
              <button class="btn sm primary" disabled={recovering} onclick={quickRetry} title="Pick it up where it stopped, keeping the article and the conversation"><Icon name="play" size={14} /> Retry</button>
            {/if}
            <div class="menu-wrap">
              <button class="btn sm icon" onclick={() => (menu = !menu)} aria-label="More actions" aria-expanded={menu}><Icon name="dots" /></button>
              {#if menu}
                <div class="menu card">
                  {#if stopped}
                    <button onclick={() => openRecover("retry", ["retry", "start", "rerun", "model"])}><Icon name="bot" size={14} /> Retry on another model…</button>
                    <button onclick={() => openRecover("start", ["retry", "start", "rerun", "model"])}><Icon name="play" size={14} /> Retry from the start…</button>
                    <button onclick={() => openRecover("model", ["retry", "start", "rerun", "model"])}><Icon name="edit" size={14} /> Switch model only…</button>
                  {/if}
                  <button onclick={() => openRecover("rerun", stopped ? ["retry", "start", "rerun", "model"] : ["rerun"])}><Icon name="repeat" size={14} /> Fresh run of this article…</button>
                  <button class="danger" onclick={() => ((menu = false), del())}><Icon name="trash" size={14} /> Delete run…</button>
                </div>
              {/if}
            </div>
          {/if}
        </div>
      </div>
      <div class="meta row wrap small">
        <span class="badge {run.status}"><span class="dot {run.status === 'running' ? 'running' : run.status}"></span>{run.status}</span>
        <span class="muted">{run.pipelineName}</span>
        {#each (d.subjects ?? []).slice(0, 3) as s (s.id)}
          <a class="chip" href="/subjects/{s.id}" title="Everything known about {s.label}, across runs"><Icon name="flag" size={13} /> {s.label}</a>
        {/each}
        {#if (d.subjects?.length ?? 0) > 3}<span class="muted">+{d.subjects!.length - 3} subjects</span>{/if}
        {#if run.meta?.overrides?.model}<span class="muted mono" title="The model this run's agents use{run.meta.overrides.allStages ? ', every stage' : ''}">{run.meta.overrides.model}{run.meta.overrides.variant ? ` · ${run.meta.overrides.variant}` : ""}</span>{/if}
        {#if run.meta?.retries}<span class="muted">retried {run.meta.retries}×</span>{/if}
        {#if run.workspace}
          <button class="chip" onclick={() => copy(run.workspace)} title="Copy the article folder's path"><Icon name="file" size={13} /> <code>{run.workspace.split(/[\\/]/).pop()}</code></button>
        {/if}
        {#if check}
          <button class="chip" onclick={() => setTab("bundle")} title="The latest check of the bundle">
            <span class="badge {check.ok ? 'succeeded' : 'failed'}">{check.ok ? "check passes" : "check fails"}</span>
            {check.words} words · {check.sources} sources{check.counts.blocker + check.counts.major ? ` · ${check.counts.blocker + check.counts.major} serious` : ""}
          </button>
        {/if}
        <span class="muted">{run.steps} steps</span>
        {#if run.costUsd}<span class="muted">{usd(run.costUsd)}</span>{/if}
        <span class="muted" title={new Date(run.created).toLocaleString()}>{run.status === "queued" ? `queued ${ago(run.created, now)}` : active ? `started ${ago(run.created, now)}` : `took ${duration(run.updated - run.created)}`}</span>
      </div>
      {#if run.error}<div class="err small"><Icon name="warn" size={14} /> {run.error}</div>{/if}
      {#if recover}
        {#key recover}
          <RecoverPanel modes={recoverModes} initial={recover} busy={recovering} {ownModels} onsubmit={doRecover} oncancel={() => (recover = null)} />
        {/key}
      {/if}
      {#if run.status === "queued"}
        <div class="queued-note small">
          <Icon name="pause" size={14} />
          <span class="grow">
            {#if run.meta?.autoStart}
              Waiting for a free slot (Settings › Runs at once). It starts on its own when one comes free; <b>Start now</b> starts it anyway.
            {:else}
              Queued. Nothing has been created yet: the article folder is made when you start it{run.meta?.seed ? ", from the starting bundle" : ""}.
            {/if}
          </span>
        </div>
        <QueuedEditor {run} status={d.pipelineStatus} onsaved={load} />
      {/if}
    </header>

    {#if openAsks.length}
      <button class="jump" onclick={jumpToAsk}>
        <Icon name={openAsks[0].kind === "gate" ? "gate" : openAsks[0].kind === "question" ? "question" : "warn"} size={16} />
        <span class="grow ellipsis">
          {openAsks[0].data?.form ? "Waiting for your answer" : openAsks[0].kind === "gate" ? "Waiting for your approval" : openAsks[0].kind === "question" ? "An agent is asking you something" : "An agent needs permission"}{openAsks.length > 1 ? ` (+${openAsks.length - 1} more)` : ""}
        </span>
        <span class="go">Answer ↓</span>
      </button>
    {/if}

    <nav class="strip" aria-label="Stages">
      {#each order as sid, i (sid)}
        {@const s = graph.stages.find((x) => x.id === sid)!}
        {@const li = liveInfo[sid]}
        {#if i > 0}<span class="sep" aria-hidden="true"></span>{/if}
        <button
          class="chip-stage {outcomeClass(li?.last)}"
          class:current={li?.current}
          class:idle={!li?.visits && !li?.current}
          onclick={() => {
            focus = sid;
            setTab(s.type === "agent" || s.type === "command" || s.type === "check" || s.type === "lookup" || s.type === "fill" || s.type === "compose" || s.type === "vars" || s.type === "branch" || s.type === "research" ? "agents" : "graph");
          }}
          title="{s.title}: {li?.visits ?? 0} runs{li?.last ? `, last ${li.last}` : ''}"
        >
          <span class="dot {li?.current ? (run.status === 'waiting' ? 'waiting' : 'running') : ''}"></span>
          <span class="ellipsis">{s.title}</span>
          {#if li?.visits}<span class="n">×{li.visits}</span>{/if}
        </button>
      {/each}
    </nav>

    <div class="tabs main-tabs" role="tablist">
      <button role="tab" aria-selected={group === "article"} onclick={() => setGroup("article")}>
        {question ? "Answer" : "Article"}{#if question && answers.length}<span class="count">{answers.length}</span>{:else if !question && d.revisions.length}<span class="count">{d.revisions.length}</span>{/if}
      </button>
      <button role="tab" aria-selected={group === "activity"} onclick={() => setGroup("activity")}>Activity<span class="count">{d.log.filter((e) => e.kind !== "transition" && e.kind !== "revision").length}</span></button>
      {#if !question}
        <button role="tab" aria-selected={group === "research"} onclick={() => setGroup("research")}>Research</button>
      {/if}
    </div>
    {#if group === "article" && !question}
      <div class="views" role="tablist" aria-label="Article views">
        <button role="tab" aria-selected={tab === "article"} onclick={() => setTab("article")}>Preview</button>
        <button role="tab" aria-selected={tab === "bundle"} onclick={() => setTab("bundle")}>Bundle & revisions</button>
      </div>
    {:else if group === "activity"}
      <div class="views" role="tablist" aria-label="Activity views">
        <button role="tab" aria-selected={tab === "conversation"} onclick={() => setTab("conversation")}>Conversation</button>
        <button role="tab" aria-selected={tab === "agents"} onclick={() => setTab("agents")}>Steps & agents{#if d.sessions.length}<span class="count">{d.sessions.length}</span>{/if}</button>
        <button role="tab" aria-selected={tab === "graph"} onclick={() => setTab("graph")}>Graph</button>
      </div>
    {/if}

    <div class="tab-body">
      {#if tab === "conversation"}
        <div class="convo">
          {#if plan}
            <details class="plan-card card" bind:open={showPlan}>
              <summary>
                <Icon name="plan" size={16} />
                <span class="grow ellipsis"><b>Current plan</b> · {plan.data?.summary ?? plan.author}</span>
                <span class="small muted">{(plan.data?.steps as string[] | undefined)?.length ?? 0} steps · {Object.keys((plan.data?.briefs as object | undefined) ?? {}).length} briefs</span>
              </summary>
              <div class="plan-body">
                <ol class="steps">
                  {#each (plan.data?.steps as string[] | undefined) ?? [] as st}<li>{st}</li>{/each}
                </ol>
                <a class="small" href="#log-{plan.id}" onclick={() => (showPlan = false)}>Full plan and briefs in the conversation ↓</a>
              </div>
            </details>
          {/if}
          {#each loops as [lid, l] (lid)}
            {@const doneN = l.items.filter((i) => i.status === "done").length}
            <details class="plan-card items-card card" bind:open={showItems}>
              <summary>
                <Icon name="repeat" size={16} />
                <span class="grow ellipsis"><b>{graph.stages.find((s) => s.id === lid)?.title ?? lid}</b>{#if l.current !== null} · item {l.items[l.current]?.n}: {l.items[l.current]?.text.split("\n")[0]}{/if}</span>
                <span class="small muted">{doneN}/{l.items.length} done</span>
              </summary>
              <ol class="items">
                {#each l.items as it (it.n)}
                  <li class={it.status}>
                    <span class="mark" aria-hidden="true">{it.status === "done" ? "✓" : it.status === "active" ? "▶" : ""}</span>
                    <span class="grow">
                      <span class="txt">{@html md(it.text.split("\n")[0]).replace(/^<p>|<\/p>\s*$/g, "")}</span>
                      {#if it.source === "fix"}<span class="badge waiting">fix{it.by ? ` · ${graph.stages.find((s) => s.id === it.by)?.title ?? it.by}` : ""}</span>{/if}
                      {#if it.briefs}
                        <details class="ibriefs">
                          <summary class="small muted">Instructions ({it.briefsBy === "agent" ? "briefing agent" : "plan"})</summary>
                          <ul class="small">
                            {#each Object.entries(it.briefs) as [sid, text]}<li><b>{graph.stages.find((s) => s.id === sid)?.title ?? sid}:</b> {text}</li>{/each}
                          </ul>
                        </details>
                      {/if}
                    </span>
                  </li>
                {/each}
              </ol>
            </details>
          {/each}
          <Timeline log={d.log} {graph} {now} openAsks={openAsks.map((a) => a.id)} onrevision={(n) => ((rev = n), setTab("article"))} />
          {#each openAsks as a (a.id)}
            <div class="ask-wrap" id="ask-{a.id}"><AskCard ask={a} paused={run.status === "paused"} stageTitle={graph.stages.find((s) => s.id === a.stage)?.title} /></div>
          {/each}
          {#if active && run.status !== "paused" && !openAsks.length}
            <div class="working small muted">
              <span class="dot running"></span>
              {graph.stages.find((s) => s.id === run.stage)?.title ?? run.stage} is working…
              <button class="btn ghost sm" onclick={() => ((focus = run.stage), setTab("agents"))}>Watch</button>
            </div>
          {/if}
          <form class="composer card" onsubmit={postComment}>
            <textarea bind:value={comment} rows="3" placeholder="Leave a note for the writers. Every agent sees it on its next turn."></textarea>
            <div class="row">
              <span class="small muted grow">Markdown supported</span>
              <button class="btn primary sm" disabled={posting || !comment.trim()}><Icon name="send" size={14} /> Comment</button>
            </div>
          </form>
        </div>
      {:else if tab === "agents"}
        <UsageTable sessions={d.sessions} titles={Object.fromEntries(graph.stages.map((s) => [s.id, s.title ?? s.id]))} />
        <AgentsPanel runId={id} {graph} sessions={d.sessions} visits={d.visits} {currentStage} bind:focus />
      {:else if tab === "graph"}
        <div class="graph-box">
          {#await import("../components/GraphView.svelte")}
            <div class="empty"><div class="spinner" style="margin:auto"></div></div>
          {:then { default: GraphView }}
            <GraphView {graph} live={liveInfo} {edgeCounts} selected={currentStage} onselect={(s) => s && ((focus = s), setTab("agents"))} />
          {:catch err}
            <div class="empty">
              <p>The graph didn't load: {err instanceof Error ? err.message : String(err)}</p>
              <button class="btn" onclick={() => location.reload()}>Reload</button>
            </div>
          {/await}
        </div>
      {:else if tab === "article"}
        {#if !files}
          <div class="empty"><div class="spinner" style="margin:auto"></div></div>
        {:else if files.source === "none"}
          <div class="card card-pad"><p class="muted">No article yet: the run hasn't started.</p></div>
        {:else}
          <div class="article-bar row wrap small">
            <label>
              Version
              <select bind:value={rev}>
                <option value={undefined}>{files.source === "seed" ? "Starting bundle" : "Now"}</option>
                {#each [...d.revisions].reverse() as r (r.n)}<option value={r.n}>Revision {r.n} · {r.words} words</option>{/each}
              </select>
            </label>
            {#if files.report}
              <button class="chip" onclick={() => setTab("bundle")}><span class="badge {files.report.ok ? 'succeeded' : 'failed'}">{files.report.ok ? "passes" : "fails"}</span> {files.report.counts.blocker + files.report.counts.major} serious · {files.report.counts.minor} minor</button>
            {/if}
            <span class="grow"></span>
            {#if run.workspace && !editing}<button class="btn ghost sm" onclick={replace} title="Place the subject again from the bundle as it is now">Refresh the map</button>{/if}
            {#if files.source === "folder" && rev === undefined && !editing}
              <button class="btn sm" onclick={startEditing} title="Edit the name, summary, lifespan and timelines"><Icon name="edit" size={14} /> Edit details</button>
            {/if}
            <a class="btn sm" href="/api/runs/{id}/bundle.json{rev !== undefined ? `?rev=${rev}` : ''}" download><Icon name="download" size={14} /> Download</a>
          </div>
          {#if editing}
            {#if run.status === "running"}<p class="small muted">An agent is working on this article: your edit becomes a revision it sees on its next turn.</p>{/if}
            <PageEditor bundle={files.bundle} vocabulary={vocab} busy={saving} onsave={saveDetails} oncancel={() => (editing = false)} />
          {:else}
            <ArticleView bundle={files.bundle} images={files.images} {place} site={site || null} />
          {/if}
        {/if}
      {:else if tab === "answer"}
        <div class="answers">
          {#each [...answers].reverse() as a (a.id)}
            <article class="card card-pad answer">
              <div class="row wrap small answer-head">
                <span class="grow"><b>{a.author}</b> · {ago(a.ts)}</span>
                {#if a.data?.confidence}<span class="badge conf {a.data.confidence}">{a.data.confidence} confidence</span>{/if}
              </div>
              <h2 class="q">{run.title}</h2>
              <div class="md">{@html md(a.body)}</div>
            </article>
          {:else}
            <div class="card card-pad"><p class="muted">{active || run.status === "queued" ? "The researcher hasn't answered yet." : "No answer was posted."}</p></div>
          {/each}
          {#if answers.length}
            <p class="small muted">The answer and its sources are in the <a href="/library?q={encodeURIComponent(run.title)}">library</a>, where every later article's agents can find them. <a href="/new?pipeline={encodeURIComponent(run.pipelineId)}">Ask another question</a>.</p>
          {/if}
        </div>
      {:else if tab === "research"}
        <svelte:boundary onerror={(e) => { console.error(e); void api.researchMarkdown(id).then((t) => (researchFallback = t)).catch(() => (researchFallback = "")); }}>
          <ResearchPanel runId={id} onchanged={() => (articleStale = true)} />
          {#snippet failed(error, reset)}
            <div class="card card-pad">
              <div class="row wrap gap" style="justify-content:space-between;align-items:center">
                <strong>The Research tab hit a problem, so here is the same research as one page.</strong>
                <button class="btn sm" onclick={() => { researchFallback = null; reset(); }}>Try again</button>
              </div>
              <p class="muted small">{(error as Error)?.message ?? String(error)}</p>
            </div>
            <article class="card card-pad md onepage" style="margin-top:12px">
              {#if researchFallback === null}<div class="spinner" style="margin:auto"></div>
              {:else if researchFallback}{@html md(researchFallback)}
              {:else}<p class="muted">The readback couldn't be loaded either. RESEARCH.md is in the article folder.</p>{/if}
            </article>
          {/snippet}
        </svelte:boundary>
      {:else if tab === "bundle"}
        <BundleTab {run} {files} revisions={d.revisions} bind:rev onsaved={load} />
      {/if}
    </div>
  </div>
{/if}

<style>
  .views {
    display: flex;
    gap: 4px;
    padding: 8px 0 2px;
    overflow-x: auto;
    scrollbar-width: none;
  }
  .views button {
    flex: none;
    border: 1px solid var(--border);
    background: var(--surface);
    color: var(--text-2);
    border-radius: 999px;
    padding: 5px 12px;
    font: 600 0.82rem var(--sans);
    min-height: 34px;
  }
  .views button[aria-selected="true"] {
    background: var(--accent-soft);
    color: var(--accent-text);
    border-color: transparent;
  }
  .views .count {
    margin-left: 4px;
    opacity: 0.7;
  }
  .answers {
    display: grid;
    gap: 12px;
  }
  .answer .q {
    font-size: 1.1rem;
    margin: 6px 0 10px;
  }
  .answer-head .conf.high {
    background: var(--pass-soft);
    color: var(--pass);
  }
  .answer-head .conf.low {
    background: var(--warn-soft);
    color: var(--warn);
  }
  .back {
    display: inline-flex;
    align-items: center;
    gap: 4px;
    margin-bottom: 6px;
  }
  .head {
    display: grid;
    gap: 8px;
    margin-bottom: 12px;
  }
  .title-row {
    display: flex;
    align-items: flex-start;
    gap: 12px;
  }
  .title-row h1 {
    overflow-wrap: anywhere;
  }
  .meta {
    gap: 8px;
  }
  .chip {
    display: inline-flex;
    align-items: center;
    gap: 4px;
    border: 1px solid var(--border);
    background: var(--surface);
    border-radius: 999px;
    padding: 1px 8px;
    color: var(--text-2);
    cursor: pointer;
    max-width: 100%;
    font-size: 0.8rem;
  }
  .chip code {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .err {
    display: flex;
    align-items: center;
    gap: 6px;
    color: var(--fail);
    background: var(--fail-soft);
    padding: 6px 10px;
    border-radius: var(--radius-sm);
  }
  .queued-note {
    display: flex;
    gap: 8px;
    align-items: flex-start;
    margin-top: 10px;
    padding: 10px 12px;
    border-radius: var(--radius-sm);
    background: var(--surface-2);
    border: 1px dashed var(--border-strong, var(--border));
  }
  .article-bar {
    gap: 10px;
    margin-bottom: 10px;
    align-items: center;
  }
  .article-bar label {
    display: flex;
    align-items: center;
    gap: 6px;
  }
  .article-bar select {
    width: auto;
    min-height: 32px;
  }
  .err-text {
    color: var(--fail);
  }
  .menu-wrap {
    position: relative;
  }
  .menu {
    position: absolute;
    right: 0;
    top: 40px;
    z-index: 10;
    display: grid;
    min-width: 220px;
    padding: 4px;
    box-shadow: var(--shadow-lg);
  }
  .menu button {
    display: flex;
    align-items: center;
    gap: 8px;
    border: 0;
    background: none;
    text-align: left;
    padding: 8px 10px;
    border-radius: var(--radius-sm);
    font: 0.88rem var(--sans);
    color: var(--text);
    cursor: pointer;
    min-height: 36px;
  }
  .menu a {
    display: flex;
    align-items: center;
    gap: 8px;
    padding: 8px 10px;
    border-radius: var(--radius-sm);
    font: 0.88rem var(--sans);
    color: var(--text);
    min-height: 36px;
  }
  .menu a:hover {
    background: var(--surface-2);
    text-decoration: none;
  }
  .menu button:hover {
    background: var(--surface-2);
  }
  .menu .danger {
    color: var(--fail);
  }
  .menu-label {
    font-size: 0.72rem;
    text-transform: uppercase;
    letter-spacing: 0.05em;
    color: var(--text-3);
    padding: 8px 10px 2px;
  }
  @media (max-width: 640px) {
    /* On a phone the steps are in Activity: the strip only takes room. */
    nav.strip {
      display: none;
    }
  }
  .strip {
    display: flex;
    align-items: center;
    gap: 0;
    overflow-x: auto;
    padding: 4px 2px 12px;
    scrollbar-width: thin;
  }
  .sep {
    flex: 0 0 14px;
    height: 2px;
    background: var(--border);
  }
  .chip-stage {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    flex: none;
    max-width: 200px;
    padding: 6px 10px;
    border-radius: 999px;
    border: 1px solid var(--border);
    background: var(--surface);
    color: var(--text);
    font: 600 0.82rem var(--sans);
    cursor: pointer;
    min-height: 34px;
  }
  .chip-stage.idle {
    color: var(--text-3);
    background: transparent;
    border-style: dashed;
  }
  .chip-stage.pass {
    border-color: color-mix(in srgb, var(--pass) 50%, var(--border));
  }
  .chip-stage.pass .dot {
    background: var(--pass);
  }
  .chip-stage.fail {
    border-color: color-mix(in srgb, var(--fail) 50%, var(--border));
  }
  .chip-stage.fail .dot {
    background: var(--fail);
  }
  .chip-stage.exhausted .dot {
    background: var(--warn);
  }
  .chip-stage.current {
    border-color: var(--info);
    background: var(--info-soft);
    box-shadow: 0 0 0 3px color-mix(in srgb, var(--info) 15%, transparent);
  }
  .chip-stage .n {
    font: 600 0.75rem var(--mono);
    color: var(--text-3);
  }
  .tab-body {
    padding-top: 14px;
  }
  .convo {
    max-width: 860px;
    display: grid;
    grid-template-columns: minmax(0, 1fr);
    gap: 10px;
  }
  .plan-card summary {
    display: flex;
    align-items: center;
    gap: 8px;
    padding: 10px 14px;
    cursor: pointer;
    list-style: none;
    min-height: 44px;
    color: var(--accent-text);
  }
  .plan-card summary::-webkit-details-marker {
    display: none;
  }
  .plan-card {
    border-color: color-mix(in srgb, var(--accent) 40%, var(--border));
  }
  .items {
    list-style: none;
    margin: 0;
    padding: 6px 14px 12px;
    border-top: 1px solid var(--border);
    display: grid;
    gap: 2px;
    font-size: 0.9rem;
  }
  .items li {
    display: flex;
    gap: 8px;
    align-items: baseline;
    padding: 4px 0;
  }
  .items .mark {
    width: 16px;
    flex: none;
    text-align: center;
    color: var(--text-3);
  }
  .items li.done {
    color: var(--text-3);
  }
  .items li.done .mark {
    color: var(--pass);
  }
  .items li.active {
    font-weight: 600;
  }
  .items li.active .mark {
    color: var(--accent-text);
  }
  .items .txt {
    margin-right: 6px;
  }
  .ibriefs summary {
    cursor: pointer;
    font-weight: 400;
  }
  .ibriefs ul {
    margin: 4px 0 2px;
    padding-left: 1.1em;
    font-weight: 400;
    color: var(--text-2);
  }
  .items-card {
    margin-top: -4px;
  }
  .plan-body {
    padding: 0 14px 12px;
    border-top: 1px solid var(--border);
  }
  .steps {
    margin: 10px 0;
    padding-left: 1.4em;
    display: grid;
    gap: 4px;
    font-size: 0.92rem;
  }
  .ask-wrap {
    scroll-margin-top: 70px;
    padding-left: 44px;
  }
  .working {
    display: flex;
    align-items: center;
    gap: 8px;
    padding-left: 8px;
  }
  .composer {
    display: grid;
    gap: 8px;
    padding: 10px;
    margin-top: 6px;
  }
  .composer textarea {
    border: 0;
    padding: 6px;
    min-height: 64px;
  }
  .composer textarea:focus {
    outline: none;
  }
  .graph-box {
    height: 70vh;
    border: 1px solid var(--border);
    border-radius: var(--radius);
    overflow: hidden;
  }
  .jump {
    width: 100%;
    border: 0;
    cursor: pointer;
    text-align: left;
    font-family: var(--sans);
    display: flex;
    align-items: center;
    gap: 8px;
    margin: 0 0 12px;
    padding: 10px 14px;
    min-height: 44px;
    border-radius: var(--radius);
    background: var(--wait-soft);
    color: var(--wait);
    font-weight: 600;
    font-size: 0.9rem;
  }
  .jump:hover {
    text-decoration: none;
    filter: brightness(0.98);
  }
  .jump .go {
    white-space: nowrap;
  }
  @media (max-width: 640px) {
    .hide-sm {
      display: none;
    }
    .plan-card summary {
      flex-wrap: wrap;
    }
    .plan-card summary > .grow {
      flex-basis: calc(100% - 30px);
    }
    .plan-card summary > .small {
      padding-left: 24px;
    }
    .graph-box {
      height: 60vh;
    }
    .ask-wrap {
      padding-left: 0;
    }
    .title-row h1 {
      font-size: 1.15rem;
    }
  }
</style>
