<script lang="ts">
  // What each stage's model requests used: requests, new input, cached input, output and cost.
  import type { AgentSession, TokenUsage } from "$core/types";
  import { tokens, usd } from "../lib/format";

  let { sessions, titles = {} }: { sessions: AgentSession[]; titles?: Record<string, string> } = $props();

  const zero = (): TokenUsage => ({ requests: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0 });
  const rows = $derived.by(() => {
    const by = new Map<string, { u: TokenUsage; cost: number; sessions: number }>();
    for (const s of sessions) {
      const r = by.get(s.stage) ?? { u: zero(), cost: 0, sessions: 0 };
      for (const k of Object.keys(r.u) as (keyof TokenUsage)[]) r.u[k] += s.usage?.[k] ?? 0;
      r.cost += s.costUsd;
      r.sessions++;
      by.set(s.stage, r);
    }
    return [...by].map(([stage, r]) => ({ stage, ...r }));
  });
  const total = $derived.by(() => {
    const u = zero();
    let cost = 0;
    for (const r of rows) {
      for (const k of Object.keys(u) as (keyof TokenUsage)[]) u[k] += r.u[k];
      cost += r.cost;
    }
    return { u, cost };
  });
  /** Share of the input that came from the cache. */
  const cached = (u: TokenUsage) => {
    const all = u.input + u.cacheRead + u.cacheWrite;
    return all ? `${Math.round((u.cacheRead / all) * 100)}%` : "–";
  };
  const known = $derived(sessions.some((s) => s.usage));
</script>

{#if rows.length}
  <div class="usage card">
    <table class="small">
      <thead>
        <tr><th>Step</th><th title="Model requests">Req.</th><th title="Input tokens not from the cache">Input</th><th title="Input tokens read from the cache">Cached</th><th>Output</th><th>Cost</th></tr>
      </thead>
      <tbody>
        {#each rows as r (r.stage)}
          <tr>
            <td class="ellipsis">{titles[r.stage] ?? r.stage}</td>
            <td class="mono">{r.u.requests || "–"}</td>
            <td class="mono">{tokens(r.u.input + r.u.cacheWrite)}</td>
            <td class="mono">{tokens(r.u.cacheRead)} <span class="muted">{cached(r.u)}</span></td>
            <td class="mono">{tokens(r.u.output)}</td>
            <td class="mono">{r.cost ? usd(r.cost) : "–"}</td>
          </tr>
        {/each}
      </tbody>
      {#if rows.length > 1}
        <tfoot>
          <tr>
            <td>Total</td>
            <td class="mono">{total.u.requests || "–"}</td>
            <td class="mono">{tokens(total.u.input + total.u.cacheWrite)}</td>
            <td class="mono">{tokens(total.u.cacheRead)} <span class="muted">{cached(total.u)}</span></td>
            <td class="mono">{tokens(total.u.output)}</td>
            <td class="mono">{total.cost ? usd(total.cost) : "–"}</td>
          </tr>
        </tfoot>
      {/if}
    </table>
    {#if !known}<p class="small muted note">Token counts are recorded for agent work from this version on.</p>{/if}
  </div>
{/if}

<style>
  .usage {
    padding: 0.5rem 0.75rem;
    overflow-x: auto;
    margin-bottom: 0.75rem;
  }
  table {
    width: 100%;
    border-collapse: collapse;
  }
  th,
  td {
    text-align: right;
    padding: 0.2rem 0.4rem;
    white-space: nowrap;
  }
  th:first-child,
  td:first-child {
    text-align: left;
    max-width: 14rem;
  }
  th {
    font-weight: 600;
    color: var(--text-2);
  }
  tfoot td {
    border-top: 1px solid var(--border);
    font-weight: 600;
  }
  .note {
    margin: 0.4rem 0 0;
  }
</style>
