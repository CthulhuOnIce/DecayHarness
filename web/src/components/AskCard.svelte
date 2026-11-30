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
  async function permission(allow: boolean) {
    busy = true;
    await attempt(() => api.permission(ask.id, allow), allow ? "Allowed once." : "Denied.");
    busy = false;
  }
</script>

<section class="ask card">
  <header class="row">
    <span class="ico"><Icon name={ask.kind === "gate" ? "gate" : ask.kind === "question" ? "question" : "warn"} size={18} /></span>
    <div class="grow">
      <div class="small muted">
        {ask.kind === "gate"
          ? "Waiting for your approval"
          : ask.kind === "question"
            ? `${stageTitle ?? ask.stage} paused to ask you`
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
  {:else if ask.kind === "gate"}
    <textarea bind:value={comment} rows="2" placeholder="Optional comment (shown to the agents in the conversation)"></textarea>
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
</style>
