<script lang="ts">
  import type { DiffSummary } from "../lib/api";
  import Icon from "./Icon.svelte";

  let { diff, base, branch }: { diff: DiffSummary | null; base: string | null; branch: string | null } = $props();

  interface FilePatch {
    file: string;
    lines: string[];
  }

  const patches = $derived.by<Map<string, FilePatch>>(() => {
    const out = new Map<string, FilePatch>();
    if (!diff?.patch) return out;
    for (const chunk of diff.patch.split(/^(?=diff --git )/m)) {
      if (!chunk.startsWith("diff --git")) continue;
      const m = /^\+\+\+ b\/(.+)$/m.exec(chunk) ?? /^diff --git a\/.+ b\/(.+)$/m.exec(chunk);
      const file = m?.[1]?.trim() ?? "?";
      const lines = chunk.split("\n");
      const start = lines.findIndex((l) => l.startsWith("@@"));
      out.set(file, { file, lines: start >= 0 ? lines.slice(start) : [] });
    }
    return out;
  });
  let open = $state<Record<string, boolean>>({});
</script>

{#if !diff}
  <div class="empty"><div class="spinner" style="margin:auto"></div></div>
{:else if !diff.files.length}
  <div class="card empty">No changes against the base commit yet.</div>
{:else}
  <div class="summary row wrap small">
    <span><b>{diff.files.length}</b> files changed</span>
    <span class="add">+{diff.additions}</span>
    <span class="del">−{diff.deletions}</span>
    <span class="grow"></span>
    {#if branch}<span class="muted"><Icon name="branch" size={13} /> <code>{branch}</code>{base ? ` from ${base.slice(0, 7)}` : ""}</span>{/if}
  </div>
  <div class="files">
    {#each diff.files as f (f.file)}
      {@const p = patches.get(f.file)}
      <div class="file card">
        <button class="fhead" onclick={() => (open[f.file] = !(open[f.file] ?? diff.files.length <= 6))} aria-expanded={open[f.file] ?? diff.files.length <= 6}>
          <Icon name={(open[f.file] ?? diff.files.length <= 6) ? "down" : "chevron"} size={14} />
          <span class="badge {f.status === 'added' ? 'pass' : f.status === 'deleted' ? 'fail' : ''}">{f.status}</span>
          <code class="grow ellipsis">{f.file}</code>
          <span class="mono small"><span class="add">+{f.additions}</span> <span class="del">−{f.deletions}</span></span>
        </button>
        {#if (open[f.file] ?? diff.files.length <= 6) && p}
          <div class="patch">
            {#each p.lines as l}
              <div class="ln" class:a={l.startsWith("+")} class:d={l.startsWith("-")} class:h={l.startsWith("@@")}>{l || " "}</div>
            {/each}
          </div>
        {/if}
      </div>
    {/each}
  </div>
{/if}

<style>
  .summary {
    gap: 10px;
    padding: 4px 2px 10px;
  }
  .add {
    color: var(--pass);
    font-family: var(--mono);
  }
  .del {
    color: var(--fail);
    font-family: var(--mono);
  }
  .files {
    display: grid;
    gap: 10px;
  }
  .file {
    overflow: hidden;
  }
  .fhead {
    display: flex;
    align-items: center;
    gap: 8px;
    width: 100%;
    border: 0;
    background: var(--surface-2);
    padding: 8px 12px;
    text-align: left;
    color: var(--text);
    cursor: pointer;
    min-height: 40px;
    font: inherit;
  }
  .patch {
    overflow-x: auto;
    font: 0.76rem/1.5 var(--mono);
    border-top: 1px solid var(--border);
    max-height: 70vh;
    overflow-y: auto;
  }
  .ln {
    white-space: pre;
    padding: 0 12px;
    min-width: max-content;
  }
  .ln.a {
    background: var(--pass-soft);
  }
  .ln.d {
    background: var(--fail-soft);
  }
  .ln.h {
    background: var(--info-soft);
    color: var(--info);
  }
</style>
