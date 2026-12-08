<script lang="ts">
  /**
   * What a stage writes into the article without an agent: page fields,
   * timeline rows and tags, every value a template. Shared by fill stages and
   * by lookups and commands that save.
   */
  import { FILL_FIELDS, FILL_SECTIONS } from "$core/hydrate";
  import { factsToText, rowsToText, textToFacts, textToRows } from "../lib/fill-rows";

  let {
    spec,
    set,
    vars = "",
  }: {
    spec: Record<string, any>;
    set: (field: string, value: unknown) => void;
    /** The variables this stage offers, for the hint. */
    vars?: string;
  } = $props();

  const fields = $derived((spec.set ?? {}) as Record<string, unknown>);
  const shown = $derived(Object.keys(fields).length > 0 || FILL_SECTIONS.some((s) => spec[s]) || (spec.tags ?? []).length > 0);
  let open = $state(false);

  const PLACEHOLDER: Record<string, string> = {
    names: "${data.historicalName}\nname = Palace Theatre; type = historic; from = 1925",
    conditions: "status = demolished; from = ${data.demolishedOn}\nclosed",
    addresses: "${subject.address}\nraw = 791 Broadway; from = 1925",
    facts: "architect = ${data.architect}\nfloors = ${json.floors}",
    links: "predicate = located_in; target = ${region.city}",
  };
  const HELP: Record<string, string> = {
    names: "A name a line, or name = …; type = …; from = …",
    conditions: "A status a line (the site's condition ids), or status = …; from = …; until = …",
    addresses: "An address a line, or raw = …; from = …",
    facts: "key = value a line, or key = …; value = …; from = …; source = … for dated rows",
    links: "predicate = …; target = … (the page at the other end)",
  };

  function setField(k: string, v: string) {
    const next = { ...fields, [k]: v.trim() || undefined };
    for (const [key, val] of Object.entries(next)) if (val === undefined) delete next[key];
    set("set", Object.keys(next).length ? next : undefined);
  }
</script>

<fieldset class="field fill">
  <legend>Write into the page <span class="hint">empty templates and rows missing their main field are left out</span></legend>
  {#if shown || open}
    <div class="fields">
      {#each FILL_FIELDS as f (f)}
        <label class="field">
          <span class="code small">{f}</span>
          <input type="text" class="code" value={fields[f] ?? ""} placeholder={f === "from" ? "${data.built}" : f === "kind" ? "${subject.kind}" : ""} onchange={(e) => setField(f, e.currentTarget.value)} />
        </label>
      {/each}
    </div>
    {#each FILL_SECTIONS as s (s)}
      <label class="field">
        {s} <span class="hint">{HELP[s]}</span>
        <textarea
          class="code"
          rows="2"
          value={s === "facts" ? factsToText(spec.facts) : rowsToText(spec[s])}
          placeholder={PLACEHOLDER[s]}
          onchange={(e) => set(s, s === "facts" ? textToFacts(e.currentTarget.value) : textToRows(e.currentTarget.value))}
        ></textarea>
      </label>
    {/each}
    <div class="grid2">
      <label class="field">
        tags <span class="hint">comma-separated</span>
        <input
          type="text"
          class="code"
          value={(spec.tags ?? []).join(", ")}
          onchange={(e) => {
            const t = e.currentTarget.value.split(",").map((x) => x.trim()).filter(Boolean);
            set("tags", t.length ? t : undefined);
          }}
        />
      </label>
      <label class="check over">
        <input type="checkbox" checked={spec.overwrite === true} onchange={(e) => set("overwrite", e.currentTarget.checked || undefined)} />
        Replace values the page already has
      </label>
    </div>
    <span class="hint">
      Templates: {vars ? `${vars}, ` : ""}${"{subject.name}"}, ${"{subject.address}"}, ${"{subject.kind}"}, ${"{region.city}"}, ${"{page.from}"}, ${"{year}"}, an earlier stage's
      ${"{stage_id.field}"}, and ${'{a|b|"fallback"}'} for the first with a value.
    </span>
  {:else}
    <button type="button" class="btn ghost sm add" onclick={() => (open = true)}>Add fields and rows</button>
  {/if}
</fieldset>

<style>
  .fill {
    border: 0;
    padding: 0;
    margin: 0;
    display: grid;
    gap: 8px;
  }
  .fill legend {
    padding: 0;
    margin-bottom: 6px;
    font-size: 0.82rem;
    font-weight: 600;
    color: var(--text-2);
  }
  .fill legend .hint {
    font-weight: 400;
    color: var(--text-3);
  }
  .fields {
    display: grid;
    grid-template-columns: repeat(auto-fill, minmax(140px, 1fr));
    gap: 6px 10px;
  }
  .grid2 {
    display: grid;
    grid-template-columns: 1fr 1fr;
    gap: 10px;
  }
  .over {
    align-self: end;
    min-height: 36px;
  }
  .add {
    justify-self: start;
  }
</style>
