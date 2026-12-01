<script lang="ts">
  import type { Diagnostic } from "$core/graph";
  import { INCLUDE, STAGE_ID } from "$core/schema";
  import { COMMON_PARAMS, SOURCE_CATALOG, sourceInfo } from "$core/lookups";
  import { type GPipeline, type GStage, loopBodyOf, outcomeColor, primary } from "../lib/graph-model";
  import Icon from "./Icon.svelte";
  import ModelPicker from "./ModelPicker.svelte";

  let {
    stage,
    graph,
    diagnostics = [],
    onfield,
    onrename,
    onroute,
    onremove,
    onstart,
    compact = false,
    inherit = { label: "OpenCode default", ref: null },
  }: {
    stage: GStage;
    graph: GPipeline;
    diagnostics?: Diagnostic[];
    onfield: (field: string, value: unknown) => void;
    onrename: (to: string) => void;
    onroute: (outcome: string, to: string | null) => void;
    onremove: () => void;
    onstart: () => void;
    compact?: boolean;
    /** What this stage's model is when it sets none. */
    inherit?: { label: string; ref: string | null };
  } = $props();

  const r = $derived(stage.raw as Record<string, any>);
  const others = $derived(graph.stages.map((s) => s.id));
  const mine = $derived(diagnostics.filter((d) => d.stage === stage.id));
  let idDraft = $state("");
  $effect(() => {
    idDraft = stage.id;
  });
  const idValid = $derived(STAGE_ID.test(idDraft) && (idDraft === stage.id || !others.includes(idDraft)));

  const num = (v: string) => (v.trim() === "" ? undefined : Number(v));
  const runIsList = $derived(Array.isArray(r.run));
  const permValue = $derived(Array.isArray(r.permissions) ? "custom" : (r.permissions ?? ""));
  const roleDefault = $derived(stage.role === "worker" ? "full access" : "read-only");
  const include = $derived<string[]>(Array.isArray(r.include) ? r.include : [...INCLUDE]);

  function toggleInclude(k: string, on: boolean) {
    const next = on ? [...new Set([...include, k])] : include.filter((x) => x !== k);
    const all: string[] = [...INCLUDE];
    onfield("include", all.every((x) => next.includes(x)) ? undefined : all.filter((x) => next.includes(x)));
  }

  function setType(t: string) {
    onfield("type", t);
    if (t !== "agent") {
      for (const f of ["role", "verdicts", "permissions", "context", "nudges", "include", "agent", "model", "ask_human", "max_questions"]) if (f in r) onfield(f, undefined);
    }
    if (t !== "loop") for (const f of ["items", "sessions", "max_items", "item_briefs"]) if (f in r) onfield(f, undefined);
    if (t !== "loop" && t !== "agent") for (const f of ["briefs_for", "model", "variant"]) if (f in r) onfield(f, undefined);
    if (t === "command" && !r.run) onfield("run", "python validate.py ${bundle}");
    if (t !== "check") for (const f of ["rules", "fail_on"]) if (f in r) onfield(f, undefined);
    if (t !== "lookup") for (const f of ["source", "args", "each"]) if (f in r) onfield(f, undefined);
    if (t === "lookup" && !r.source) onfield("source", "indiana_aerials");
    if (t === "agent" && !r.prompt) onfield("prompt", "Describe what this agent should do.\n");
    if (t === "end") onfield("on", undefined);
  }
</script>

<div class="form" class:compact>
  {#if mine.length}
    <ul class="diags">
      {#each mine as d}
        <li class={d.severity}><Icon name={d.severity === "error" ? "warn" : "info"} size={14} /> {d.message}</li>
      {/each}
    </ul>
  {/if}

  <div class="grid2">
    <label class="field">
      Title
      <input type="text" value={r.title ?? ""} placeholder={stage.id} onchange={(e) => onfield("title", e.currentTarget.value.trim() || undefined)} />
    </label>
    <label class="field">
      ID
      <input
        type="text"
        class="code"
        bind:value={idDraft}
        aria-invalid={!idValid}
        onchange={() => idValid && idDraft !== stage.id && onrename(idDraft)}
      />
      {#if !idValid}<span class="hint err">lowercase, digits, - or _; must be unique</span>{/if}
    </label>
  </div>

  <div class="grid2">
    <label class="field">
      Type
      <select value={stage.type} onchange={(e) => setType(e.currentTarget.value)}>
        <option value="agent">Agent</option>
        <option value="check">Bundle check</option>
        <option value="lookup">Lookup (no agent)</option>
        <option value="command">Command</option>
        <option value="gate">Human gate</option>
        <option value="loop">Loop (one item at a time)</option>
        <option value="end">End</option>
      </select>
    </label>
    {#if stage.type === "agent"}
      <label class="field">
        Role
        <select value={stage.role} onchange={(e) => onfield("role", e.currentTarget.value)}>
          <option value="planner">Planner (plans and briefs the others)</option>
          <option value="researcher">Researcher (answers a question)</option>
          <option value="worker">Writer (writes the bundle)</option>
          <option value="reviewer">Reviewer (gives verdicts)</option>
        </select>
      </label>
    {:else if stage.type === "end"}
      <label class="field">
        Result
        <select value={r.status ?? "success"} onchange={(e) => onfield("status", e.currentTarget.value === "success" ? undefined : e.currentTarget.value)}>
          <option value="success">Success</option>
          <option value="failure">Failure</option>
        </select>
      </label>
    {/if}
  </div>

  {#if stage.type === "agent"}
    <label class="field">
      Prompt
      <textarea class="code" rows={compact ? 6 : 9} value={r.prompt ?? ""} onchange={(e) => onfield("prompt", e.currentTarget.value)}></textarea>
      <span class="hint">Use ${"{var}"} for pipeline vars. The subject's brief, the conversation, the bundle, the format card, the guides and PLACE.md are added automatically.</span>
    </label>

    {#if stage.role === "reviewer"}
      <label class="field">
        Verdicts
        <input
          type="text"
          class="code"
          value={(Array.isArray(r.verdicts) ? r.verdicts : ["pass", "fail"]).join(", ")}
          onchange={(e) => {
            const v = e.currentTarget.value.split(/[,\s]+/).map((x) => x.trim().toLowerCase()).filter(Boolean);
            onfield("verdicts", v.length === 2 && v[0] === "pass" && v[1] === "fail" ? undefined : v);
          }}
        />
        <span class="hint">Each verdict is an outcome you can route, e.g. pass, fail, needs_docs</span>
      </label>
    {/if}

    <div class="grid2">
      <label class="field">
        Permissions
        <select value={permValue} disabled={permValue === "custom"} onchange={(e) => onfield("permissions", e.currentTarget.value || undefined)}>
          <option value="">Role default ({roleDefault})</option>
          <option value="full">Full access</option>
          <option value="read_only">Read-only (no edit, no shell)</option>
          <option value="no_shell">No shell</option>
          <option value="no_edit">No edits</option>
          {#if permValue === "custom"}<option value="custom">Custom rules (edit in YAML)</option>{/if}
        </select>
      </label>
      <label class="field">
        Context
        <select value={r.context ?? ""} onchange={(e) => onfield("context", e.currentTarget.value || undefined)}>
          <option value="">Pipeline default</option>
          <option value="persistent">Persistent session</option>
          <option value="fresh">Fresh each visit</option>
        </select>
      </label>
    </div>

    <ModelPicker
      value={r.model}
      variant={r.variant}
      inheritLabel={inherit.label}
      inheritRef={inherit.ref}
      onchange={(m, v) => {
        onfield("model", m);
        onfield("variant", v);
      }}
    />
    <div class="grid2">
      <label class="field">
        OpenCode agent
        <input type="text" class="code" value={r.agent ?? ""} placeholder="default" onchange={(e) => onfield("agent", e.currentTarget.value.trim() || undefined)} />
      </label>
    </div>

    <div class="grid2">
      <label class="field">
        Nudges <span class="hint">reminders before giving up</span>
        <input type="number" min="0" max="20" value={r.nudges ?? ""} placeholder="3" onchange={(e) => onfield("nudges", num(e.currentTarget.value))} />
      </label>
      <fieldset class="field inc">
        <legend>Each turn includes</legend>
        <div class="row wrap">
          {#each INCLUDE as k}
            <label class="check"><input type="checkbox" checked={include.includes(k)} onchange={(e) => toggleInclude(k, e.currentTarget.checked)} /> {k}</label>
          {/each}
        </div>
      </fieldset>
    </div>

    <div class="grid2">
      <label class="check ask">
        <input type="checkbox" checked={r.ask_human ?? true} onchange={(e) => onfield("ask_human", e.currentTarget.checked ? undefined : false)} />
        Can pause to ask the human
      </label>
      {#if r.ask_human ?? true}
        <label class="field">
          Max questions <span class="hint">per round</span>
          <input type="number" min="1" max="50" value={r.max_questions ?? ""} placeholder="5" onchange={(e) => onfield("max_questions", num(e.currentTarget.value))} />
        </label>
      {/if}
    </div>
    {#if stage.role === "planner"}
      {@const agents = graph.stages.filter((s) => s.type === "agent" && s.id !== stage.id)}
      <p class="hint planner-hint">
        The planner sees every later stage (roles, instructions, routes) and the run's history, and can brief each agent individually. For a loop fed by its plan,
        it can also write each step's instructions for the loop's stages.
      </p>
      <fieldset class="field inc">
        <legend>Writes instructions for <span class="hint">{Array.isArray(r.briefs_for) ? "only the ticked stages" : "every agent stage"}</span></legend>
        <div class="row wrap">
          {#each agents as a}
            <label class="check">
              <input
                type="checkbox"
                checked={!Array.isArray(r.briefs_for) || r.briefs_for.includes(a.id)}
                onchange={(e) => {
                  const cur: string[] = Array.isArray(r.briefs_for) ? [...r.briefs_for] : agents.map((x) => x.id);
                  const next = e.currentTarget.checked ? [...new Set([...cur, a.id])] : cur.filter((x) => x !== a.id);
                  onfield("briefs_for", next.length === agents.length ? undefined : next);
                }}
              />
              {a.title}
            </label>
          {/each}
        </div>
      </fieldset>
      <label class="field narrow-field">
        Max steps <span class="hint">in its plan</span>
        <input type="number" min="1" max="50" value={r.max_plan_steps ?? ""} placeholder="no limit" onchange={(e) => onfield("max_plan_steps", num(e.currentTarget.value))} />
      </label>
    {/if}
  {:else if stage.type === "command"}
    <label class="field">
      <span class="row"><span class="grow">Command</span>
        <button type="button" class="btn ghost sm" onclick={() => onfield("run", runIsList ? (r.run as string[]).join(" ") : String(r.run ?? "").split(/\s+/).filter(Boolean))}>
          {runIsList ? "Use shell string" : "Use argument list"}
        </button>
      </span>
      {#if runIsList}
        <textarea class="code" rows="3" value={(r.run as string[]).join("\n")} onchange={(e) => onfield("run", e.currentTarget.value.split("\n").map((x) => x.trim()).filter(Boolean))}></textarea>
        <span class="hint">One argument per line, no shell.</span>
      {:else}
        <input type="text" class="code" value={r.run ?? ""} onchange={(e) => onfield("run", e.currentTarget.value)} />
        <span class="hint">Runs through the shell in the article folder. Exit 0 = pass. ${"{bundle}"} and ${"{images}"} are the files' paths.</span>
      {/if}
    </label>
  {:else if stage.type === "lookup"}
    {@const info = sourceInfo(String(r.source ?? ""))}
    {@const args = (r.args ?? {}) as Record<string, unknown>}
    <p class="small muted loop-help">Looks something up with no agent. What it finds goes into DOSSIER.md, the conversation and the source library, for the agents after it. Routes: <b>found</b>, <b>empty</b>, <b>error</b>.</p>
    <div class="grid2">
      <label class="field">Source
        <select value={r.source ?? ""} onchange={(e) => onfield("source", e.currentTarget.value)}>
          {#each SOURCE_CATALOG as s (s.id)}<option value={s.id}>{s.title}</option>{/each}
        </select>
      </label>
      <label class="field">For
        <select value={r.each ?? "subject"} onchange={(e) => onfield("each", e.currentTarget.value === "subject" ? undefined : e.currentTarget.value)}>
          <option value="subject">Each subject of the run</option>
          <option value="run">The run, once</option>
        </select>
      </label>
    </div>
    {#if info}
      <p class="small muted">
        {info.description}
        Needs {info.needs.map((n) => (n === "place" ? "a place" : "words")).join(" or ")}{info.coverage ? `; covers ${info.coverage}` : ""}.{#if info.key} Needs a {info.key} key (Settings › Sources).{/if}
      </p>
    {/if}
    <label class="field">
      Arguments <span class="hint">one per line, name = value; left out, the subject's name and place are used</span>
      <textarea
        class="code"
        rows="4"
        value={Object.entries(args).map(([k, v]) => `${k} = ${v}`).join("\n")}
        placeholder={"from = 1950\nradius = 100\nq = \"${subject.name}\" ${region}"}
        onchange={(e) => {
          const next: Record<string, string | number | boolean> = {};
          for (const line of e.currentTarget.value.split("\n")) {
            const m = /^\s*([A-Za-z_][\w]*)\s*[=:]\s*(.*?)\s*$/.exec(line);
            if (!m || m[2] === "") continue;
            next[m[1]!] = /^-?\d+(\.\d+)?$/.test(m[2]!) ? Number(m[2]) : m[2] === "true" ? true : m[2] === "false" ? false : m[2]!;
          }
          onfield("args", Object.keys(next).length ? next : undefined);
        }}
      ></textarea>
      <span class="hint">
        {Object.keys({ ...COMMON_PARAMS, ...(info?.params ?? {}) }).join(", ")}. Variables: ${"{subject.name}"}, ${"{subject.address}"}, ${"{subject.kind}"}, ${"{run.title}"}, ${"{region}"}, ${"{region.city}"}, ${"{region.state}"} (Settings › Sources).
      </span>
    </label>
  {:else if stage.type === "check"}
    {@const rules = (r.rules ?? {}) as Record<string, any>}
    {@const setRule = (k: string, v: unknown) => onfield("rules", Object.fromEntries(Object.entries({ ...rules, [k]: v }).filter(([, x]) => x !== undefined && x !== "")))}
    <p class="small muted loop-help">Checks bundle.json and images.md against the site's vocabulary, citations, dates and condition timelines, plus the rules below. Fails send the findings back like a reviewer's.</p>
    <div class="grid2">
      <label class="field">Fails on
        <select value={r.fail_on ?? "major"} onchange={(e) => onfield("fail_on", e.currentTarget.value === "major" ? undefined : e.currentTarget.value)}>
          <option value="blocker">Blockers only</option>
          <option value="major">Major and worse</option>
          <option value="minor">Minor and worse</option>
          <option value="nit">Anything</option>
        </select>
      </label>
      <label class="field">Words per article
        <input type="number" min="0" step="50" value={rules.min_words ?? ""} placeholder="250" onchange={(e) => setRule("min_words", num(e.currentTarget.value))} />
      </label>
      <label class="field">Sources
        <input type="number" min="0" value={rules.min_sources ?? ""} placeholder="2" onchange={(e) => setRule("min_sources", num(e.currentTarget.value))} />
      </label>
      <label class="field">Independent web domains
        <input type="number" min="0" value={rules.min_domains ?? ""} placeholder="2" onchange={(e) => setRule("min_domains", num(e.currentTarget.value))} />
      </label>
      <label class="field">Images
        <select value={rules.images ?? "optional"} onchange={(e) => setRule("images", e.currentTarget.value === "optional" ? undefined : e.currentTarget.value)}>
          <option value="optional">Checked if present</option>
          <option value="required">At least one</option>
          <option value="off">Not checked</option>
        </select>
      </label>
      <label class="field">Required source kinds <span class="hint">comma-separated</span>
        <input type="text" class="code" value={(rules.require_source_kinds ?? []).join(", ")} placeholder="map, directory, public_record" onchange={(e) => setRule("require_source_kinds", e.currentTarget.value.split(",").map((x) => x.trim()).filter(Boolean).length ? e.currentTarget.value.split(",").map((x) => x.trim()).filter(Boolean) : undefined)} />
      </label>
    </div>
    <fieldset class="field inc">
      <legend>Keep from the starting bundle</legend>
      <div class="row wrap">
        {#each ["id", "slug", "name", "kind", "shapes", "links", "addresses"] as f (f)}
          <label class="check">
            <input type="checkbox" checked={(rules.preserve ?? []).includes(f)} onchange={(e) => { const cur: string[] = rules.preserve ?? []; const next = e.currentTarget.checked ? [...cur, f] : cur.filter((x) => x !== f); setRule("preserve", next.length ? next : undefined); }} />
            {f}
          </label>
        {/each}
      </div>
    </fieldset>
    <div class="row wrap">
      <label class="check"><input type="checkbox" checked={rules.require_names === true} onchange={(e) => setRule("require_names", e.currentTarget.checked || undefined)} /> Needs a name timeline</label>
      <label class="check"><input type="checkbox" checked={rules.ids_only === true} onchange={(e) => setRule("ids_only", e.currentTarget.checked || undefined)} /> Vocabulary ids only (labels are findings)</label>
    </div>
  {:else if stage.type === "loop"}
    {@const body = loopBodyOf(graph, stage.id)}
    <p class="small muted loop-help">
      Runs {#if body.length}<b>{body.map((b) => graph.stages.find((x) => x.id === b)?.title ?? b).join(" → ")}</b>{:else}the stages its <b>next</b> route leads to{/if}
      once per item, one item at a time. When they route back here, the item is done and the next one starts; <b>done</b> routes on after the last.
      A later reviewer (its <code>todos</code>) or a human rejecting with a comment can send work back here as fix items.
    </p>
    <div class="grid2">
      <label class="field">
        Items
        <select value={Array.isArray(r.items) ? "list" : r.items === "subjects" ? "subjects" : "plan"} onchange={(e) => onfield("items", e.currentTarget.value === "list" ? ["First item", "Second item"] : e.currentTarget.value === "subjects" ? "subjects" : undefined)}>
          <option value="plan">The plan's steps</option>
          <option value="subjects">The run's subjects (one page each)</option>
          <option value="list">A fixed list</option>
        </select>
      </label>
      <label class="field">
        Sessions
        <select value={r.sessions ?? "per_item"} onchange={(e) => onfield("sessions", e.currentTarget.value === "per_item" ? undefined : e.currentTarget.value)}>
          <option value="per_item">Fresh for every item</option>
          <option value="shared">Kept across items</option>
        </select>
      </label>
    </div>
    {#if Array.isArray(r.items)}
      <label class="field">
        Items <span class="hint">one per line, done in order</span>
        <textarea
          rows="5"
          value={(r.items as string[]).join("\n")}
          onchange={(e) => {
            const items = e.currentTarget.value.split("\n").map((x) => x.trim()).filter(Boolean);
            onfield("items", items.length ? items : undefined);
          }}
        ></textarea>
      </label>
    {:else if r.items === "subjects"}
      <span class="hint small">One item per subject of the run: with "Kept across items", one writer writes every page and remembers what it found.</span>
    {:else}
      <span class="hint small">Taken from the latest plan. A new plan (a re-plan) replaces the items not done yet.</span>
    {/if}
    {@const bodyAgents = body.filter((b) => graph.stages.find((x) => x.id === b)?.type === "agent")}
    {@const mode = (r.item_briefs as string | undefined) ?? "plan"}
    <label class="field">
      Per-item instructions
      <select value={mode} onchange={(e) => onfield("item_briefs", e.currentTarget.value === "plan" ? undefined : e.currentTarget.value)}>
        <option value="plan">From the plan: the planner writes each step's instructions (no extra agent)</option>
        <option value="agent">Briefing agent: writes them before each item (uses the plan's where given)</option>
        <option value="none">None: the stages get just the item</option>
      </select>
      <span class="hint">
        {#if mode === "plan"}
          Each stage below gets its own instructions for each step, written by the planner when it plans. Nothing extra runs. Steps it didn't brief get just the item.
        {:else if mode === "agent"}
          An extra read-only agent, the loop's <b>briefing agent</b>, runs before each item and writes each stage below its instructions for that item. It keeps one
          session for the whole loop and works from the plan, so it doesn't re-research. Items the planner already briefed skip it.
        {:else}
          No per-item instructions: each stage gets the item and its own prompt.
        {/if}
      </span>
    </label>
    {#if mode !== "none" && bodyAgents.length}
      <fieldset class="field inc">
        <legend>Stages that get per-item instructions</legend>
        <div class="row wrap">
          {#each bodyAgents as b}
            <label class="check">
              <input
                type="checkbox"
                checked={!Array.isArray(r.briefs_for) || r.briefs_for.includes(b)}
                onchange={(e) => {
                  const cur: string[] = Array.isArray(r.briefs_for) ? [...r.briefs_for] : [...bodyAgents];
                  const next = e.currentTarget.checked ? [...new Set([...cur, b])] : cur.filter((x) => x !== b);
                  onfield("briefs_for", next.length === bodyAgents.length ? undefined : next);
                }}
              />
              {graph.stages.find((x) => x.id === b)?.title ?? b}
            </label>
          {/each}
        </div>
      </fieldset>
    {/if}
    <label class="field">
      {#if mode === "agent"}
        Instructions for the briefing agent <span class="hint">it turns these into each item's instructions for each stage; the stages don't see this text</span>
      {:else}
        Note for every item <span class="hint">optional; the same text with every item. Use the plan or a briefing agent for instructions that differ per item</span>
      {/if}
      <textarea rows="3" value={r.prompt ?? ""} onchange={(e) => onfield("prompt", e.currentTarget.value.trim() || undefined)}></textarea>
    </label>
    {#if mode === "agent"}
      <ModelPicker
        label="Briefing agent's model"
        value={r.model}
        variant={r.variant}
        inheritLabel={inherit.label}
        inheritRef={inherit.ref}
        onchange={(m, v) => {
          onfield("model", m);
          onfield("variant", v);
        }}
      />
    {/if}
    <label class="field narrow-field">
      Max items <span class="hint">{r.items === "subjects" ? "fix items, on top of every subject" : "fix items included"}</span>
      <input type="number" min="1" max="500" value={r.max_items ?? ""} placeholder="30" onchange={(e) => onfield("max_items", num(e.currentTarget.value))} />
    </label>
  {:else if stage.type === "gate"}
    <label class="field">
      Prompt for the human
      <textarea rows="3" value={r.prompt ?? ""} onchange={(e) => onfield("prompt", e.currentTarget.value || undefined)}></textarea>
    </label>
  {/if}

  {#if stage.type !== "end"}
    <div class="grid2">
      <label class="field">
        Max visits <span class="hint">then "exhausted"</span>
        <input type="number" min="1" value={r.max_visits ?? ""} placeholder="unlimited" onchange={(e) => onfield("max_visits", num(e.currentTarget.value))} />
      </label>
      {#if stage.type !== "gate"}
        <label class="field">
          Timeout <span class="hint">minutes</span>
          <input type="number" min="1" value={r.timeout ?? ""} placeholder="none" onchange={(e) => onfield("timeout", num(e.currentTarget.value))} />
        </label>
      {/if}
    </div>
    {#if r.max_visits !== undefined || r.reset_on_exhausted}
      <label class="check reset">
        <input type="checkbox" checked={r.reset_on_exhausted === true} onchange={(e) => onfield("reset_on_exhausted", e.currentTarget.checked || undefined)} />
        <span>
          Start counting again once it's exhausted
          <span class="hint">After the "exhausted" route is taken, work that comes back here gets {r.max_visits ?? "its"} fresh visits instead of being exhausted again straight away.</span>
        </span>
      </label>
    {/if}

    <div class="routes">
      <div class="label">Routes</div>
      {#each stage.outcomes as o}
        <div class="route" class:minor={!primary(o)}>
          <span class="outcome" style="color:{outcomeColor(o)}">{o}</span>
          <span class="arrow">→</span>
          <select value={stage.on[o] ?? ""} onchange={(e) => onroute(o, e.currentTarget.value || null)}>
            <option value="">{primary(o) ? "— not routed (run fails) —" : "— not routed —"}</option>
            {#each others as id}<option value={id}>{graph.stages.find((s) => s.id === id)?.title ?? id} ({id})</option>{/each}
          </select>
        </div>
      {/each}
    </div>
  {/if}

  <div class="row actions">
    {#if graph.start !== stage.id}
      <button class="btn sm" onclick={onstart}><Icon name="flag" size={14} /> Make start</button>
    {/if}
    <div class="grow"></div>
    <button class="btn sm danger" onclick={onremove}><Icon name="trash" size={14} /> Delete stage</button>
  </div>
</div>

<style>
  .form {
    display: grid;
    gap: 14px;
  }
  .grid2 {
    display: grid;
    grid-template-columns: 1fr 1fr;
    gap: 10px;
  }
  @media (max-width: 420px) {
    .grid2 {
      grid-template-columns: 1fr;
    }
  }
  label.check.ask {
    align-self: end;
    min-height: 36px;
  }
  .planner-hint {
    margin: -4px 0 0;
    font-size: 0.82rem;
    color: var(--text-3);
  }
  .hint.err {
    color: var(--fail);
  }
  [aria-invalid="true"] {
    border-color: var(--fail);
  }
  fieldset.inc {
    border: 0;
    padding: 0;
    margin: 0;
  }
  fieldset.inc legend {
    padding: 0;
    margin-bottom: 6px;
    font-size: 0.82rem;
    font-weight: 600;
    color: var(--text-2);
  }
  fieldset.inc legend .hint {
    font-weight: 400;
    color: var(--text-3);
  }
  .routes {
    display: grid;
    gap: 6px;
  }
  .label {
    font-size: 0.82rem;
    font-weight: 600;
    color: var(--text-2);
  }
  .route {
    display: grid;
    grid-template-columns: 92px 14px 1fr;
    align-items: center;
    gap: 6px;
  }
  .route.minor .outcome {
    opacity: 0.75;
    font-weight: 500;
  }
  .outcome {
    font: 600 0.8rem var(--mono);
    overflow: hidden;
    text-overflow: ellipsis;
  }
  .arrow {
    color: var(--text-3);
  }
  .diags {
    list-style: none;
    margin: 0;
    padding: 0;
    display: grid;
    gap: 4px;
  }
  .diags li {
    display: flex;
    gap: 6px;
    align-items: flex-start;
    font-size: 0.82rem;
    padding: 6px 8px;
    border-radius: var(--radius-sm);
  }
  .diags .error {
    background: var(--fail-soft);
    color: var(--fail);
  }
  .diags .warning {
    background: var(--warn-soft);
    color: var(--warn);
  }
  .diags .info {
    background: var(--info-soft);
    color: var(--info);
  }
  .actions {
    padding-top: 4px;
    border-top: 1px solid var(--border);
    padding-top: 12px;
  }
  .reset {
    align-items: flex-start;
    font-size: 0.86rem;
    font-weight: 600;
    color: var(--text-2);
  }
  .reset input {
    margin-top: 2px;
  }
  .reset .hint {
    display: block;
    font-weight: 400;
    color: var(--text-3);
    font-size: 0.8rem;
  }
  .loop-help {
    margin: 0;
    line-height: 1.5;
  }
  .narrow-field {
    max-width: 160px;
  }
</style>
