<script lang="ts" module>
  export type RecoverMode = "retry" | "start" | "rerun" | "model";
</script>

<script lang="ts">
  /**
   * Bring back failed or cancelled runs: continue where they stopped, start
   * them over, write them again as fresh runs, or only switch their model.
   */
  import type { RecoverOptions } from "../lib/api";
  import Icon from "./Icon.svelte";
  import ModelPicker from "./ModelPicker.svelte";

  let {
    count = 1,
    modes = ["retry", "start", "rerun", "model"],
    initial = "retry",
    busy = false,
    ownModels = true,
    onsubmit,
    oncancel,
  }: {
    /** How many runs this applies to (for the labels). */
    count?: number;
    modes?: RecoverMode[];
    initial?: RecoverMode;
    busy?: boolean;
    /** Whether any stage names its own model (offers "every stage" when it does). */
    ownModels?: boolean;
    onsubmit: (action: "retry" | "rerun" | "model", opts: RecoverOptions) => void;
    oncancel: () => void;
  } = $props();

  const LABEL: Record<RecoverMode, string> = { retry: "Continue", start: "From the start", rerun: "Fresh run", model: "Only the model" };
  // svelte-ignore state_referenced_locally
  let mode = $state<RecoverMode>(modes.includes(initial) ? initial : modes[0]!);
  // svelte-ignore state_referenced_locally
  let switching = $state(initial === "model");
  let model = $state<string | undefined>(undefined);
  let variant = $state<string | undefined>(undefined);
  let allStages = $state(false);
  const changesModel = $derived(mode === "model" || switching);

  const them = $derived(count === 1 ? "it" : "them");
  const explain = $derived(
    mode === "retry"
      ? `Pick ${them} up at the stage where ${count === 1 ? "it" : "each"} stopped (for a run that reached a failure end, the stage that sent it there), keeping the article, its revisions and the conversation. Step, cost and visit limits start over.`
      : mode === "start"
        ? `Keep the article, its revisions and the conversation, but go back to the first stage. Limits start over.`
        : mode === "rerun"
          ? `A new run of the same article${count === 1 ? "" : "s"}: the same subject, brief, starting bundle and sources, on the pipeline as it is now. In a batch, the new run takes the old one's place.`
          : `Switch the model without starting anything. Its agents start fresh sessions on it the next time ${count === 1 ? "it runs" : "they run"}.`,
  );
  const go = $derived(
    mode === "model"
      ? `Switch ${count === 1 ? "model" : `${count} runs`}`
      : `${mode === "rerun" ? "Re-run" : "Retry"}${count === 1 ? "" : ` ${count}`}${changesModel ? ` on ${model ? (model.split("/").pop() ?? model) : "the pipeline's models"}` : ""}`,
  );

  function submit() {
    const m: RecoverOptions = changesModel ? { model: model ?? null, variant: variant ?? null, allStages: !!model && allStages } : {};
    if (mode === "model") onsubmit("model", m);
    else if (mode === "rerun") onsubmit("rerun", m);
    else onsubmit("retry", { ...m, fromStart: mode === "start" });
  }
</script>

<div class="recover card card-pad">
  {#if modes.length > 1}
    <div class="seg" role="tablist" aria-label="How to bring {them} back">
      {#each modes as m (m)}
        <button role="tab" aria-selected={mode === m} onclick={() => (mode = m)}>{LABEL[m]}</button>
      {/each}
    </div>
  {/if}
  <p class="small muted explain">{explain}</p>
  {#if mode !== "model"}
    <label class="check"><input type="checkbox" bind:checked={switching} /> On another model</label>
  {/if}
  {#if changesModel}
    <ModelPicker label="Model" value={model} {variant} inheritLabel="The pipeline's models" inheritRef={null} onchange={(m, v) => ((model = m), (variant = v))} />
    {#if ownModels && model}
      <label class="check"><input type="checkbox" bind:checked={allStages} /> Also for stages that name their own model</label>
    {/if}
  {/if}
  <div class="row actions">
    <button class="btn ghost sm" onclick={oncancel}>Cancel</button>
    <div class="grow"></div>
    <button class="btn primary sm" disabled={busy} onclick={submit}>
      <Icon name={mode === "model" ? "bot" : mode === "rerun" ? "repeat" : "play"} size={14} />
      {busy ? "Working…" : go}
    </button>
  </div>
</div>

<style>
  .recover {
    display: grid;
    gap: 10px;
    margin-top: 10px;
  }
  .explain {
    margin: 0;
  }
  .actions {
    gap: 8px;
    align-items: center;
  }
  .seg {
    display: inline-flex;
    justify-self: start;
    background: var(--bg-sunk);
    border-radius: var(--radius-sm);
    padding: 2px;
    max-width: 100%;
    overflow-x: auto;
  }
  .seg button {
    border: 0;
    background: none;
    padding: 6px 12px;
    border-radius: 5px;
    font: 600 0.84rem var(--sans);
    color: var(--text-3);
    cursor: pointer;
    min-height: 32px;
    white-space: nowrap;
  }
  .seg button[aria-selected="true"] {
    background: var(--surface);
    color: var(--text);
    box-shadow: var(--shadow);
  }
</style>
