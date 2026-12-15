<script lang="ts">
  /**
   * Text with what matched a search highlighted: the names and addresses in `marks`, found as
   * printed ("Smith Jno A", "712 Bway") or misread ("Srnith"), by the same matching the search used.
   * `spans` (character ranges) can be given instead, when the server worked them out.
   */
  import { markMatches } from "$core/names";

  let { text, marks = [], spans }: { text: string; marks?: string[]; spans?: [number, number][] } = $props();

  const parts = $derived.by(() => {
    const found = spans ?? (marks.some((m) => m.trim()) ? markMatches(text, marks.filter((m) => m.trim())) : []);
    const out: { t: string; hit: boolean }[] = [];
    let at = 0;
    for (const [s, e] of [...found].sort((a, b) => a[0] - b[0])) {
      if (s < at) continue;
      if (s > at) out.push({ t: text.slice(at, s), hit: false });
      out.push({ t: text.slice(s, e), hit: true });
      at = e;
    }
    if (at < text.length) out.push({ t: text.slice(at), hit: false });
    return out;
  });
</script>

{#each parts as p, i (i)}{#if p.hit}<mark class="hl">{p.t}</mark>{:else}{p.t}{/if}{/each}

<style>
  mark.hl {
    background: color-mix(in srgb, #ffd400 45%, transparent);
    color: inherit;
    border-radius: 3px;
    padding: 0 1px;
    box-shadow: inset 0 -1px 0 #e08a00;
  }
</style>
