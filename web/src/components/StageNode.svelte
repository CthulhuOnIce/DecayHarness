<script lang="ts">
  import { Handle, Position } from "@xyflow/svelte";
  import type { GStage } from "../lib/graph-model";
  import { outcomeColor, primary } from "../lib/graph-model";
  import Icon from "./Icon.svelte";

  export interface LiveInfo {
    current: boolean;
    visits: number;
    /** Visits counting toward max_visits (fewer than `visits` after a reset). */
    used?: number;
    /** Loop stages: "3/7" items done. */
    progress?: string;
    last: string | null;
    state?: string;
  }
  export interface StageNodeData {
    stage: GStage;
    isStart: boolean;
    diag: "error" | "warning" | null;
    live?: LiveInfo;
    editable: boolean;
    [key: string]: unknown;
  }

  let { data, selected }: { data: StageNodeData; selected?: boolean; [key: string]: unknown } = $props();
  const s = $derived(data.stage);
  const icon = $derived(
    s.type === "command" ? "terminal" : s.type === "lookup" ? "search" : s.type === "fill" ? "edit" : s.type === "compose" ? "file" : s.type === "research" ? "search" : s.type === "vars" ? "code" : s.type === "branch" ? "branch" : s.type === "gate" ? "gate" : s.type === "ask" ? "question" : s.type === "loop" ? "repeat" : s.type === "end" ? "flag" : s.role === "reviewer" ? "eye" : s.role === "planner" ? "plan" : s.role === "researcher" ? "search" : "bot",
  );
  const kind = $derived(s.type === "agent" ? (s.role ?? "worker") : s.type);
  const HEADER = 62;
  const ROW = 22;
</script>

<div
  class="node {kind}"
  class:selected
  class:current={data.live?.current}
  class:visited={data.live && data.live.visits > 0}
  class:err={data.diag === "error"}
  class:warn={data.diag === "warning"}
  style="min-height:{HEADER + s.outcomes.length * ROW + 8}px"
>
  <Handle type="target" position={Position.Left} id="in" style="top:{HEADER / 2}px" isConnectable={data.editable} />
  <div class="head">
    <span class="ico"><Icon name={icon} size={15} /></span>
    <div class="grow names">
      <div class="title">{s.title}</div>
      <div class="id">{s.id}</div>
    </div>
    {#if s.type === "loop" && data.live?.progress}
      <span class="visits" title="Items done">{data.live.progress}</span>
    {:else if data.live?.visits && s.type !== "loop"}
      {@const used = data.live.used ?? data.live.visits}
      <span class="visits" title={s.maxVisits ? `Ran ${data.live.visits} times; ${used} of ${s.maxVisits} count toward max_visits${s.resetOnExhausted ? " (starts over once exhausted)" : ""}` : "Times this stage ran"}>
        ×{data.live.visits}{s.maxVisits ? (used !== data.live.visits ? ` · ${used}/${s.maxVisits}` : `/${s.maxVisits}`) : ""}{s.resetOnExhausted ? " ↺" : ""}
      </span>
    {:else if s.maxVisits}
      <span class="visits muted" title={s.resetOnExhausted ? "max_visits, starting over once exhausted" : "max_visits"}>≤{s.maxVisits}{s.resetOnExhausted ? " ↺" : ""}</span>
    {/if}
  </div>
  <div class="tags">
    {#if data.isStart}<span class="tag start">start</span>{/if}
    <span class="tag">{kind}</span>
    {#if s.permissions && s.permissions !== "full"}<span class="tag perm">{s.permissions.replace("_", "-")}</span>{/if}
    {#if s.context === "fresh"}<span class="tag">fresh</span>{/if}
    {#if s.model}<span class="tag model" title={s.model}>{s.model.split("/").pop()}</span>{/if}
    {#if s.type === "end"}<span class="tag {s.status === 'failure' ? 'bad' : 'good'}">{s.status ?? "success"}</span>{/if}
    {#if s.type === "lookup" && s.run}<span class="tag" title="The source it looks things up in">{s.run}</span>{/if}
    {#if s.type === "loop"}<span class="tag loopy">{s.loopItems === "plan" ? "plan steps" : `${s.loopItems} items`}</span>{/if}
    {#if s.type === "loop" && s.raw.item_briefs === "agent"}<span class="tag loopy" title="A briefing agent writes each item's instructions">briefing agent</span>{/if}
    {#if s.inLoop}<span class="tag loopy" title="Runs once per item of {s.inLoop}">↻ {s.inLoop}</span>{/if}
    {#if data.live?.last}<span class="tag last" style="color:{outcomeColor(data.live.last)}">{data.live.last}</span>{/if}
  </div>
  {#each s.outcomes as o, i}
    <div class="out" class:minor={!primary(o)} class:routed={!!s.on[o]} style="top:{HEADER + i * ROW}px">
      <span>{o}</span>
    </div>
    <Handle
      type="source"
      position={Position.Right}
      id={o}
      style="top:{HEADER + i * ROW + ROW / 2}px; background:{outcomeColor(o)}"
      isConnectable={data.editable}
    />
  {/each}
</div>

<style>
  .node {
    position: relative;
    width: 230px;
    background: var(--surface);
    border: 1.5px solid var(--border-strong);
    border-radius: 10px;
    box-shadow: var(--shadow);
    font-size: 12px;
    color: var(--text);
  }
  .node.selected {
    border-color: var(--accent);
    box-shadow: 0 0 0 3px color-mix(in srgb, var(--accent) 25%, transparent);
  }
  .node.current {
    border-color: var(--info);
    box-shadow: 0 0 0 4px color-mix(in srgb, var(--info) 22%, transparent);
  }
  .node.err {
    border-color: var(--fail);
  }
  .node.warn:not(.selected):not(.current) {
    border-style: dashed;
    border-color: var(--warn);
  }
  .head {
    display: flex;
    align-items: center;
    gap: 8px;
    padding: 8px 10px 4px;
  }
  .ico {
    display: grid;
    place-items: center;
    width: 26px;
    height: 26px;
    border-radius: 7px;
    background: var(--bg-sunk);
    color: var(--text-2);
    flex: none;
  }
  .worker .ico {
    background: var(--info-soft);
    color: var(--info);
  }
  .reviewer .ico {
    background: var(--wait-soft);
    color: var(--wait);
  }
  .researcher .ico {
    background: var(--info-soft);
    color: var(--info);
  }
  .planner .ico {
    background: var(--accent-soft);
    color: var(--accent-text);
  }
  .lookup .ico {
    background: color-mix(in srgb, var(--info) 18%, transparent);
    color: var(--info);
  }
  .command .ico {
    background: var(--bg-sunk);
    color: var(--text);
  }
  .loop .ico {
    background: var(--accent-soft);
    color: var(--accent-text);
  }
  .tag.loopy {
    background: var(--accent-soft);
    color: var(--accent-text);
  }
  .gate .ico {
    background: var(--warn-soft);
    color: var(--warn);
  }
  .end .ico {
    background: var(--pass-soft);
    color: var(--pass);
  }
  .current .ico {
    animation: pulse 1.4s ease-in-out infinite;
  }
  .names {
    min-width: 0;
  }
  .title {
    font-weight: 700;
    font-size: 13px;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  .id {
    font-family: var(--mono);
    font-size: 10.5px;
    color: var(--text-3);
  }
  .visits {
    font: 600 11px var(--mono);
    color: var(--info);
  }
  .tags {
    display: flex;
    flex-wrap: wrap;
    gap: 4px;
    padding: 0 10px 6px 44px;
    height: 24px;
    overflow: hidden;
  }
  .tag {
    font-size: 10px;
    font-weight: 600;
    padding: 0 6px;
    border-radius: 999px;
    background: var(--bg-sunk);
    color: var(--text-3);
    line-height: 17px;
  }
  .tag.model {
    font-family: var(--mono);
    max-width: 110px;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  .tag.start {
    background: var(--accent-soft);
    color: var(--accent-text);
  }
  .tag.perm {
    background: var(--wait-soft);
    color: var(--wait);
  }
  .tag.good {
    background: var(--pass-soft);
    color: var(--pass);
  }
  .tag.bad {
    background: var(--fail-soft);
    color: var(--fail);
  }
  .tag.last {
    background: transparent;
    border: 1px solid currentColor;
    line-height: 15px;
  }
  .out {
    position: absolute;
    right: 12px;
    height: 22px;
    display: flex;
    align-items: center;
    font: 600 11px var(--mono);
    color: var(--text-2);
  }
  .out.minor {
    color: var(--text-3);
    font-weight: 400;
  }
  .out:not(.routed) {
    opacity: 0.6;
  }
  .node :global(.svelte-flow__handle) {
    width: 10px;
    height: 10px;
    border: 2px solid var(--surface);
  }
  .node :global(.svelte-flow__handle-left) {
    background: var(--text-3);
  }
</style>
