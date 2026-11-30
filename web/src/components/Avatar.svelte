<script lang="ts">
  import { hue, initials } from "../lib/format";
  import Icon from "./Icon.svelte";

  let { name, kind = "agent", size = 32 }: { name: string; kind?: string; size?: number } = $props();
  const icon = $derived(kind === "human" ? null : kind === "decayharness" ? "runs" : kind === "command" ? "terminal" : kind === "reviewer" ? "eye" : kind === "planner" ? "plan" : kind === "researcher" ? "search" : kind === "gate" ? "gate" : null);
</script>

<span
  class="av"
  class:human={kind === "human"}
  class:sys={kind === "decayharness"}
  style="width:{size}px;height:{size}px;--h:{hue(name)}"
  aria-hidden="true"
>
  {#if icon}<Icon name={icon} size={Math.round(size * 0.5)} />{:else}{initials(name)}{/if}
</span>

<style>
  .av {
    display: grid;
    place-items: center;
    flex: none;
    border-radius: 50%;
    font: 700 0.72rem var(--sans);
    color: hsl(var(--h) 55% 32%);
    background: hsl(var(--h) 70% 90%);
    border: 1px solid hsl(var(--h) 40% 80%);
  }
  :global(:root[data-theme="dark"]) .av {
    color: hsl(var(--h) 70% 80%);
    background: hsl(var(--h) 35% 20%);
    border-color: hsl(var(--h) 30% 30%);
  }
  @media (prefers-color-scheme: dark) {
    :global(:root:not([data-theme="light"])) .av {
      color: hsl(var(--h) 70% 80%);
      background: hsl(var(--h) 35% 20%);
      border-color: hsl(var(--h) 30% 30%);
    }
  }
  .av.human {
    background: var(--accent);
    color: var(--on-accent);
    border-color: var(--accent);
  }
  .av.sys {
    background: var(--bg-sunk);
    color: var(--text-2);
    border-color: var(--border);
  }
</style>
