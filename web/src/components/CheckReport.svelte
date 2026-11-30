<script lang="ts">
  /** A bundle check: the verdict, the numbers, and every finding. */
  import type { CheckReport } from "$core/checks";

  let { report, compact = false }: { report: Omit<CheckReport, "bundle"> | null; compact?: boolean } = $props();
  let showMinor = $state(false);
  const serious = $derived((report?.findings ?? []).filter((f) => f.severity === "blocker" || f.severity === "major"));
  const rest = $derived((report?.findings ?? []).filter((f) => f.severity === "minor" || f.severity === "nit"));
</script>

{#if report}
  <div class="report" class:compact>
    <div class="head">
      <span class="verdict {report.ok ? 'pass' : 'fail'}">{report.ok ? "Passes" : "Fails"}</span>
      <span class="small muted">
        {report.stats.pages} page{report.stats.pages === 1 ? "" : "s"} · {report.stats.words} words · {report.stats.sources} sources from {report.stats.domains} domain{report.stats.domains === 1 ? "" : "s"} ·
        {report.stats.cites} citations{report.stats.unresolved ? ` (${report.stats.unresolved} unresolved)` : ""}{report.rules.images !== "off" ? ` · ${report.stats.images} image${report.stats.images === 1 ? "" : "s"}` : ""}
      </span>
      <span class="grow"></span>
      {#each ["blocker", "major", "minor", "nit"] as const as k (k)}
        {#if report.counts[k]}<span class="sev {k}">{report.counts[k]} {k}</span>{/if}
      {/each}
    </div>
    {#if serious.length}
      <ul class="findings">
        {#each serious as f, i (i)}{@render finding(f)}{/each}
      </ul>
    {/if}
    {#if rest.length}
      <button class="btn ghost sm" onclick={() => (showMinor = !showMinor)}>{showMinor ? "Hide" : "Show"} {rest.length} minor finding{rest.length === 1 ? "" : "s"}</button>
      {#if showMinor}
        <ul class="findings">
          {#each rest as f, i (i)}{@render finding(f)}{/each}
        </ul>
      {/if}
    {/if}
    {#if !report.findings.length}<p class="small muted">No findings: Decaynet can import it as it is.</p>{/if}
  </div>
{/if}

{#snippet finding(f: (typeof report & {})["findings"][number])}
  <li>
    <span class="sev {f.severity}">{f.severity}</span>
    <span>{f.issue}</span>
    {#if f.path}<code class="path">{f.path}</code>{/if}
    {#if f.suggestion}<div class="small muted sugg">{f.suggestion}</div>{/if}
  </li>
{/snippet}

<style>
  .report {
    display: grid;
    gap: 8px;
  }
  .head {
    display: flex;
    gap: 8px;
    align-items: center;
    flex-wrap: wrap;
  }
  .verdict {
    font-weight: 700;
    padding: 2px 10px;
    border-radius: 999px;
    font-size: 0.85rem;
  }
  .verdict.pass {
    background: var(--pass-soft);
    color: var(--pass);
  }
  .verdict.fail {
    background: var(--fail-soft);
    color: var(--fail);
  }
  .findings {
    list-style: none;
    margin: 0;
    padding: 0;
    display: grid;
    gap: 6px;
  }
  .findings li {
    font-size: 0.88rem;
    overflow-wrap: anywhere;
  }
  .sev {
    display: inline-block;
    font-size: 0.7rem;
    font-weight: 700;
    text-transform: uppercase;
    letter-spacing: 0.03em;
    padding: 1px 6px;
    border-radius: 4px;
    margin-right: 4px;
  }
  .sev.blocker,
  .sev.major {
    background: var(--fail-soft);
    color: var(--fail);
  }
  .sev.minor {
    background: var(--warn-soft);
    color: var(--warn);
  }
  .sev.nit {
    background: var(--bg-sunk);
    color: var(--text-3);
  }
  .path {
    font-size: 0.75rem;
    margin-left: 4px;
  }
  .sugg {
    margin-left: 4px;
    margin-top: 2px;
  }
</style>
