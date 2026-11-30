<script lang="ts">
  import type { Ask } from "$core/types";
  import { api } from "../lib/api";
  import { md } from "../lib/format";
  import { attempt } from "../lib/toast.svelte";
  import Icon from "./Icon.svelte";

  let { ask, paused = false, stageTitle }: { ask: Ask; paused?: boolean; stageTitle?: string } = $props();
  let comment = $state("");
  let busy = $state(false);

  async function gate(approve: boolean) {
    busy = true;
    await attempt(() => api.gate(ask.id, approve, comment.trim()), approve ? "Approved." : "Changes requested.");
    busy = false;
  }
  async function answer(text: string) {
    if (!text.trim()) return;
    busy = true;
    await attempt(() => api.answer(ask.id, text.trim()), "Answer sent.");
    busy = false;
  }
  const JUDGEMENT = "No preference: use your best judgement, and state the assumption in your summary.";
  const options = $derived(((ask.data?.options as string[] | undefined) ?? []).filter(Boolean));
  async function workspace(choice: "switch" | "stash" | "recheck" | "cancel") {
    if (choice === "cancel" && !confirm("Cancel this merge?")) return;
    busy = true;
    await attempt(() => api.answerWorkspace(ask.id, choice), choice === "recheck" ? "Checking again…" : choice === "cancel" ? "Cancelled." : undefined);
    busy = false;
  }
  const ws = $derived(ask.data as { current?: string | null; target?: string; dirty?: string[]; suggested?: "stash" | "switch" } | undefined);
  async function permission(allow: boolean) {
    busy = true;
    await attempt(() => api.permission(ask.id, allow), allow ? "Allowed once." : "Denied.");
    busy = false;
  }
</script>

<section class="ask card">
  <header class="row">
    <span class="ico"><Icon name={ask.kind === "gate" ? "gate" : ask.kind === "question" ? "question" : ask.kind === "workspace" ? "branch" : "warn"} size={18} /></span>
    <div class="grow">
      <div class="small muted">
        {ask.kind === "gate"
          ? "Waiting for your approval"
          : ask.kind === "question"
            ? `${stageTitle ?? ask.stage} paused to ask you`
            : ask.kind === "workspace"
              ? "The merge can't start yet"
              : "An agent asks for permission"}
      </div>
      <b>{ask.kind === "question" ? "Question" : ask.title}</b>
    </div>
  </header>
  <div class="md body">{@html md(ask.body)}</div>
  {#if ask.kind === "question"}
    {#if ask.data?.context}
      <details class="small"><summary>Context</summary><div class="md">{@html md(String(ask.data.context))}</div></details>
    {/if}
    {#if options.length}
      <div class="row wrap options">
        {#each options as o}
          <button class="btn sm" disabled={busy} onclick={() => answer(o)}>{o}</button>
        {/each}
      </div>
    {/if}
    <textarea bind:value={comment} rows="3" placeholder="Your answer. The agent continues as soon as you send it."></textarea>
    {#if paused}<p class="small muted">The run is paused; your answer is delivered when you resume it.</p>{/if}
    <div class="row actions">
      <button class="btn ghost" disabled={busy} onclick={() => answer(JUDGEMENT)} title={JUDGEMENT}>Use your judgement</button>
      <button class="btn primary" disabled={busy || !comment.trim()} onclick={() => answer(comment)}><Icon name="send" size={16} /> Answer</button>
    </div>
  {:else if ask.kind === "workspace"}
    {#if ws?.dirty?.length}
      <details class="small">
        <summary>{ws.dirty.length} changed file{ws.dirty.length === 1 ? "" : "s"}</summary>
        <ul class="mono files">{#each ws.dirty as f}<li>{f}</li>{/each}</ul>
      </details>
    {/if}
    <div class="row actions">
      <button class="btn ghost danger" disabled={busy} onclick={() => workspace("cancel")}><Icon name="stop" size={16} /> Cancel merge</button>
      <button class="btn" disabled={busy} onclick={() => workspace("recheck")}>I fixed it, check again</button>
      {#if ws?.suggested === "stash"}
        <button class="btn primary" disabled={busy} onclick={() => workspace("stash")}><Icon name="branch" size={16} /> Stash changes and switch to {ws.target}</button>
      {:else}
        <button class="btn primary" disabled={busy} onclick={() => workspace("switch")}><Icon name="branch" size={16} /> Switch to {ws?.target}</button>
      {/if}
    </div>
  {:else if ask.kind === "gate"}
    <textarea bind:value={comment} rows="2" placeholder="Optional comment (shown to the agents on the PR log)"></textarea>
    {#if paused}<p class="small muted">Resume the run to answer this gate.</p>{/if}
    <div class="row actions">
      <button class="btn danger" disabled={busy || paused} onclick={() => gate(false)}><Icon name="x" size={16} /> Request changes</button>
      <button class="btn pass" disabled={busy || paused} onclick={() => gate(true)}><Icon name="check" size={16} /> Approve</button>
    </div>
  {:else}
    <div class="row actions">
      <button class="btn danger" disabled={busy} onclick={() => permission(false)}><Icon name="x" size={16} /> Deny</button>
      <button class="btn primary" disabled={busy} onclick={() => permission(true)}><Icon name="check" size={16} /> Allow once</button>
    </div>
  {/if}
</section>

<style>
  .ask {
    border: 1.5px solid color-mix(in srgb, var(--wait) 55%, var(--border));
    padding: 14px 16px;
    display: grid;
    gap: 10px;
    box-shadow: 0 0 0 4px color-mix(in srgb, var(--wait) 10%, transparent);
  }
  header {
    gap: 10px;
  }
  .ico {
    display: grid;
    place-items: center;
    width: 34px;
    height: 34px;
    border-radius: 50%;
    background: var(--wait-soft);
    color: var(--wait);
  }
  .options {
    gap: 6px;
  }
  .actions {
    justify-content: flex-end;
    flex-wrap: wrap;
  }
  .body {
    font-size: 0.92rem;
  }
  .files {
    margin: 6px 0 0;
    padding-left: 1.2em;
    font-size: 0.8rem;
    max-height: 160px;
    overflow: auto;
  }
</style>
