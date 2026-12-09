<script lang="ts">
  import type { Ask, AskForm } from "$core/types";
  import { api } from "../lib/api";
  import { md } from "../lib/format";
  import { attempt } from "../lib/toast.svelte";
  import Icon from "./Icon.svelte";

  let { ask, paused = false, stageTitle }: { ask: Ask; paused?: boolean; stageTitle?: string } = $props();
  let comment = $state("");
  let busy = $state(false);

  // A stage asking a person: a box, a list to tick, a button for each way on.
  const form = $derived(ask.data?.form as AskForm | undefined);
  let text = $state("");
  let ticked = $state<string[]>([]);
  let filled = $state("");
  $effect(() => {
    // Fill the form once per ask (it starts with the stage's defaults).
    if (form && filled !== ask.id) {
      filled = ask.id;
      text = form.input?.value ?? "";
      ticked = [...(form.pick?.ticked ?? [])];
    }
  });
  const missing = $derived(!!form?.input?.required && !text.trim());
  const tooFew = $derived(!!form?.pick && ticked.length < form.pick.min);
  async function respond(choice: string) {
    if (!form) return;
    busy = true;
    const label = form.choices.find((c) => c.id === choice)?.label ?? choice;
    await attempt(
      () => api.gate(ask.id, true, comment.trim(), { choice, ...(form!.input ? { text } : {}), ...(form!.pick ? { picked: ticked } : {}) }),
      `${label}.`,
    );
    busy = false;
  }
  function toggle(v: string, on: boolean) {
    ticked = on ? [...ticked.filter((x) => x !== v), v] : ticked.filter((x) => x !== v);
  }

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
        {form
          ? `${stageTitle ?? ask.stage} asks you`
          : ask.kind === "gate"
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
  {:else if form}
    {#if form.input}
      <label class="field">
        {#if form.input.label}<span class="small">{form.input.label}</span>{/if}
        <textarea bind:value={text} rows={form.input.split === "lines" ? Math.min(8, Math.max(2, text.split("\n").length + 1)) : 2} placeholder={form.input.placeholder ?? (form.input.split === "lines" ? "One a line" : "")}
          onkeydown={(e) => {
            // Ctrl/Cmd+Enter: the main button.
            if (e.key === "Enter" && (e.ctrlKey || e.metaKey) && !busy && !paused && !missing && !tooFew) respond(form!.choices[0]!.id);
          }}></textarea>
      </label>
    {/if}
    {#if form.pick}
      <fieldset class="pick">
        <legend class="small">
          {form.pick.label ?? "Tick the ones to use"}
          <span class="muted">({ticked.length} of {form.pick.options.length})</span>
          <button type="button" class="linklike small" onclick={() => (ticked = [...form!.pick!.options])}>all</button>
          <button type="button" class="linklike small" onclick={() => (ticked = [])}>none</button>
        </legend>
        {#each form.pick.options as o (o)}
          <label class="small opt"><input type="checkbox" checked={ticked.includes(o)} onchange={(e) => toggle(o, e.currentTarget.checked)} /> {o}</label>
        {/each}
        {#if !form.pick.options.length}<span class="small muted">Nothing to choose from.</span>{/if}
      </fieldset>
    {/if}
    {#if paused}<p class="small muted">Resume the run to answer.</p>{/if}
    {#if missing}<p class="small muted">{form.input?.label ?? "The box"} needs filling in.</p>{/if}
    {#if tooFew}<p class="small muted">Tick at least {form.pick?.min}.</p>{/if}
    <div class="row actions">
      {#each [...form.choices].reverse() as c, i (c.id)}
        {@const main = i === form.choices.length - 1}
        <button class="btn" class:primary={main} class:ghost={!main} disabled={busy || paused || (main && (missing || tooFew))} onclick={() => respond(c.id)}>{c.label}</button>
      {/each}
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
  .field {
    display: grid;
    gap: 4px;
  }
  .pick {
    border: 1px solid var(--border);
    border-radius: 8px;
    padding: 6px 10px 8px;
    display: flex;
    flex-wrap: wrap;
    gap: 4px 14px;
    max-height: 240px;
    overflow: auto;
  }
  .pick legend {
    padding: 0 4px;
  }
  .linklike {
    background: none;
    border: 0;
    padding: 0 0 0 6px;
    color: var(--accent);
    cursor: pointer;
    text-decoration: underline;
  }
  .opt {
    display: inline-flex;
    align-items: center;
    gap: 5px;
  }
  .actions {
    justify-content: flex-end;
    flex-wrap: wrap;
  }
  .body {
    font-size: 0.92rem;
  }
</style>
