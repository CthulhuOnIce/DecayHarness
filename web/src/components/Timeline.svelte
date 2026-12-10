<script lang="ts">
  import type { Finding, LogEntry } from "$core/types";
  import { ago, md, outcomeClass } from "../lib/format";
  import type { GPipeline } from "../lib/graph-model";
  import Avatar from "./Avatar.svelte";
  import Icon from "./Icon.svelte";

  let {
    log,
    graph,
    now,
    openAsks = [],
    onrevision,
  }: { log: LogEntry[]; graph: GPipeline; now: number; openAsks?: string[]; onrevision?: (n: number) => void } = $props();

  const stageOf = (id: string | null) => (id ? graph.stages.find((s) => s.id === id) : undefined);
  const kindOf = (e: LogEntry) => {
    if (e.author === "human") return "human";
    if (e.author === "decayharness") return "decayharness";
    const s = stageOf(e.stage);
    if (s?.type === "command" || s?.type === "check" || s?.type === "lookup" || s?.type === "fill" || s?.type === "compose" || s?.type === "research") return "command";
    if (s?.role === "reviewer") return "reviewer";
    if (s?.role === "planner") return "planner";
    if (s?.role === "researcher") return "researcher";
    return "agent";
  };
  const verb = (e: LogEntry) =>
    ({
      issue: "wrote the brief",
      submission: "submitted the article",
      check: "checked the bundle",
      verdict: "reviewed",
      command: "ran a command",
      gate: e.outcome === "pass" ? "approved" : e.outcome === "fail" ? "requested changes" : "answered",
      comment: e.data?.forced ? "forced an outcome" : "commented",
      plan: e.visit && e.visit > 1 ? "revised the plan" : "proposed a plan",
      research: "answered the question",
      lookup: e.data?.research ? "researched it" : e.outcome === "found" ? "looked it up" : e.outcome === "empty" ? "looked it up, and found nothing" : "couldn't look it up",
      fill: e.outcome === "done" ? "filled in the article" : "had nothing new for the article",
      compose: e.outcome === "written" ? "wrote a skeleton article" : "left the article as it was",
      question: "paused to ask you",
      answer: "answered",
    })[e.kind as string] ?? e.kind;
  // A step with no agent says what it did in its own card: the route out of it, or a fill that changed nothing, is only noise.
  const QUIET = new Set(["lookup", "fill", "compose", "vars", "loop", "research"]);
  const quiet = (e: LogEntry) =>
    (e.kind === "transition" && QUIET.has(stageOf(e.stage)?.type ?? "")) || (e.kind === "fill" && e.outcome === "unchanged" && !e.data?.forced);
  const shown = $derived(log.filter((e) => !quiet(e)));
  const latestPlan = $derived([...log].reverse().find((e) => e.kind === "plan")?.id);
  const sevClass = (s: Finding["severity"]) => (s === "blocker" || s === "major" ? "fail" : s === "minor" ? "paused" : "");
</script>

<ol class="timeline">
  {#each shown as e (e.id)}
    {#if e.kind === "transition"}
      <li class="mini">
        <span class="node-ico route" style="--c:var(--{outcomeClass(e.outcome) === 'fail' ? 'fail' : outcomeClass(e.outcome) === 'pass' ? 'pass' : 'warn'})"><Icon name="chevron" size={12} stroke={3} /></span>
        <span class="small"><span class="badge {outcomeClass(e.outcome)}">{e.outcome}</span> <span class="muted">→</span> <b>{stageOf((e.data?.to as string) ?? null)?.title ?? e.data?.to}</b></span>
        <span class="small muted when">{ago(e.ts, now)}</span>
      </li>
    {:else if e.kind === "question" && openAsks.includes(String(e.data?.askId))}
      <li class="mini waiting-q">
        <span class="node-ico"><Icon name="question" size={13} /></span>
        <span class="small"><b>{stageOf(e.stage)?.title ?? e.author}</b> paused to ask you a question · <a href="#ask-{e.data?.askId}">answer below ↓</a></span>
        <span class="small muted when">{ago(e.ts, now)}</span>
      </li>
    {:else if e.kind === "revision"}
      {@const nl = e.body.indexOf("\n")}
      <li class="mini rev">
        <span class="node-ico"><Icon name="commit" size={13} /></span>
        <div class="small grow">
          <a href="?tab=article" onclick={(ev) => (ev.preventDefault(), onrevision?.(Number(e.data?.n)))}><b>{nl > 0 ? e.body.slice(0, nl) : e.body}</b></a>
          {#if nl > 0}<details><summary class="muted">{e.data?.words} words · {e.data?.sources} sources · {e.data?.images} images</summary><div class="md">{@html md(e.body.slice(nl + 1))}</div></details>{/if}
        </div>
        <span class="small muted when">{ago(e.ts, now)}</span>
      </li>
    {:else if e.kind === "system"}
      <li class="mini sys" class:bad={e.outcome === "failure" || e.outcome === "error"} class:good={e.outcome === "success"}>
        <span class="node-ico"><Icon name={e.outcome === "success" ? "check" : e.outcome === "failure" || e.outcome === "error" || e.outcome === "exhausted" ? "warn" : "info"} size={13} /></span>
        <div class="small md grow">{@html md(e.body)}</div>
        <span class="small muted when">{ago(e.ts, now)}</span>
      </li>
    {:else}
      <li class="entry">
        <Avatar name={e.author} kind={kindOf(e)} />
        <article id="log-{e.id}" class="card bubble {e.kind}" class:pass={outcomeClass(e.outcome) === "pass" && e.kind === "verdict"} class:fail={outcomeClass(e.outcome) === "fail" && (e.kind === "verdict" || e.kind === "command" || e.kind === "check")}>
          <header>
            <b>{stageOf(e.stage)?.title ?? e.author}</b>
            <span class="muted">{verb(e)}</span>
            <!-- A step with no agent is run once per subject in a loop: its "round" counts subjects, not retries. -->
            {#if e.visit && e.visit > 1 && !["lookup", "fill", "compose", "vars", "branch"].includes(e.kind)}<span class="muted small">· round {e.visit}</span>{/if}
            <span class="grow"></span>
            {#if e.outcome && e.kind !== "issue"}<span class="badge {outcomeClass(e.outcome)}">{e.outcome}</span>{/if}
            <span class="small muted" title={new Date(e.ts).toLocaleString()}>{ago(e.ts, now)}</span>
          </header>
          <div class="body md">
            {#if e.kind === "command"}
              {@const nl = e.body.indexOf("\n")}
              <p>{@html md(nl > 0 ? e.body.slice(0, nl) : e.body).replace(/^<p>|<\/p>\s*$/g, "")}</p>
              {#if nl > 0}
                <details open={e.outcome !== "pass"}>
                  <summary>Output</summary>
                  {@html md(e.body.slice(nl + 1))}
                </details>
              {/if}
            {:else if e.kind === "plan"}
              {#if e.data?.summary}<p class="lead">{e.data.summary}</p>{/if}
              <details open={e.id === latestPlan}>
                <summary>Plan{(e.data?.steps as string[] | undefined)?.length ? ` · ${(e.data?.steps as string[]).length} steps` : ""}</summary>
                {@html md(e.body)}
              </details>
              {@const briefs = Object.entries((e.data?.briefs as Record<string, string> | undefined) ?? {})}
              {#if briefs.length}
                <details>
                  <summary>Briefs for {briefs.length} stage{briefs.length > 1 ? "s" : ""}</summary>
                  <ul class="briefs">
                    {#each briefs as [sid, b]}
                      <li><b>{stageOf(sid)?.title ?? sid}</b> <code>{sid}</code><div>{@html md(b)}</div></li>
                    {/each}
                  </ul>
                </details>
              {/if}
            {:else if e.kind === "research"}
              {#if e.data?.confidence}<span class="badge conf {e.data.confidence}">{e.data.confidence} confidence</span>{/if}
              {@html md(e.body)}
            {:else if e.kind === "question"}
              {@html md(e.body)}
              {#if e.data?.context}
                <details><summary>Context</summary>{@html md(String(e.data.context))}</details>
              {/if}
              {#if (e.data?.options as string[] | undefined)?.length}
                <div class="opts">{#each e.data?.options as string[] as o}<span class="opt">{o}</span>{/each}</div>
              {/if}
            {:else if e.kind === "answer"}
              {#if e.data?.question}<blockquote>{@html md(String(e.data.question))}</blockquote>{/if}
              {@html md(e.body)}
            {:else}
              {@html md(e.body)}
            {/if}
          </div>
          {#if (e.data?.findings as Finding[] | undefined)?.length}
            <ul class="findings">
              {#each e.data?.findings as Finding[] as f}
                <li>
                  <span class="badge {sevClass(f.severity)}">{f.severity}</span>
                  <div class="grow">
                    {#if f.path}<code class="loc">{f.path}</code>{:else if f.file}<code class="loc">{f.file}{f.line ? `:${f.line}` : ""}</code>{/if}
                    <span class="md inline">{@html md(f.issue)}</span>
                    {#if f.suggestion}<div class="sugg small"><b>Suggestion:</b> {f.suggestion}</div>{/if}
                  </div>
                </li>
              {/each}
            </ul>
          {/if}
        </article>
      </li>
    {/if}
  {/each}
</ol>

<style>
  .timeline {
    list-style: none;
    margin: 0;
    padding: 0;
    position: relative;
    min-width: 0;
  }
  .timeline::before {
    content: "";
    position: absolute;
    left: 15px;
    top: 0;
    bottom: 0;
    width: 2px;
    background: var(--border);
  }
  .entry {
    position: relative;
    display: flex;
    gap: 12px;
    padding: 8px 0;
    min-width: 0;
  }
  .bubble {
    flex: 1;
    min-width: 0;
    overflow: hidden;
  }
  .bubble header {
    display: flex;
    align-items: center;
    flex-wrap: wrap;
    gap: 6px;
    padding: 8px 14px;
    background: var(--surface-2);
    border-bottom: 1px solid var(--border);
    font-size: 0.88rem;
  }
  .bubble.pass {
    border-color: color-mix(in srgb, var(--pass) 45%, var(--border));
  }
  .bubble.pass header {
    background: var(--pass-soft);
  }
  .bubble.fail {
    border-color: color-mix(in srgb, var(--fail) 45%, var(--border));
  }
  .bubble.fail header {
    background: var(--fail-soft);
  }
  .bubble.question {
    border-color: color-mix(in srgb, var(--wait) 50%, var(--border));
  }
  .bubble.question header {
    background: var(--wait-soft);
  }
  .bubble.research {
    border-color: color-mix(in srgb, var(--info) 45%, var(--border));
  }
  .bubble.research header {
    background: var(--info-soft);
  }
  .conf {
    float: right;
    margin: 0 0 6px 8px;
  }
  .conf.high {
    background: var(--pass-soft);
    color: var(--pass);
  }
  .conf.low {
    background: var(--warn-soft);
    color: var(--warn);
  }
  .bubble.plan {
    border-color: color-mix(in srgb, var(--accent) 45%, var(--border));
  }
  .bubble.plan header {
    background: var(--accent-soft);
  }
  .lead {
    font-weight: 600;
  }
  .briefs {
    list-style: none;
    padding: 0;
    display: grid;
    gap: 8px;
  }
  .briefs li {
    padding: 8px 10px;
    border: 1px solid var(--border);
    border-radius: var(--radius-sm);
    background: var(--surface-2);
  }
  .briefs li code {
    font-size: 0.75rem;
    color: var(--text-3);
  }
  .opts {
    display: flex;
    flex-wrap: wrap;
    gap: 6px;
  }
  .opt {
    padding: 2px 10px;
    border-radius: 999px;
    border: 1px solid color-mix(in srgb, var(--wait) 40%, var(--border));
    color: var(--wait);
    font-size: 0.82rem;
    font-weight: 600;
  }
  .bubble.issue {
    border-color: color-mix(in srgb, var(--accent) 40%, var(--border));
  }
  .body {
    padding: 12px 14px;
    font-size: 0.93rem;
  }
  .findings {
    list-style: none;
    margin: 0;
    padding: 0 14px 12px;
    display: grid;
    gap: 8px;
  }
  .findings li {
    display: flex;
    gap: 8px;
    align-items: flex-start;
    padding: 8px 10px;
    background: var(--surface-2);
    border: 1px solid var(--border);
    border-radius: var(--radius-sm);
    font-size: 0.88rem;
  }
  .loc {
    display: inline-block;
    margin-right: 6px;
    color: var(--accent-text);
  }
  .md.inline :global(p) {
    display: inline;
  }
  .sugg {
    margin-top: 4px;
    color: var(--text-2);
  }
  .mini {
    position: relative;
    display: flex;
    align-items: center;
    gap: 10px;
    padding: 6px 0 6px 4px;
    min-height: 34px;
  }
  .node-ico {
    position: relative;
    z-index: 1;
    display: grid;
    place-items: center;
    width: 24px;
    height: 24px;
    border-radius: 50%;
    background: var(--bg-sunk);
    border: 2px solid var(--bg);
    color: var(--text-3);
    flex: none;
  }
  .node-ico.route {
    background: color-mix(in srgb, var(--c) 18%, var(--bg));
    color: var(--c);
  }
  .mini .when {
    margin-left: auto;
    white-space: nowrap;
  }
  .mini.sys .md :global(p) {
    margin: 0;
  }
  .mini.sys.bad .node-ico {
    color: var(--fail);
    background: var(--fail-soft);
  }
  .mini.sys.good .node-ico {
    color: var(--pass);
    background: var(--pass-soft);
  }
  .mini.waiting-q .node-ico {
    color: var(--wait);
    background: var(--wait-soft);
  }
  .mini.sys.bad {
    color: var(--fail);
  }
  .diffstat {
    font-family: var(--mono);
    white-space: nowrap;
  }
  .add {
    color: var(--pass);
  }
  .del {
    color: var(--fail);
  }
</style>
