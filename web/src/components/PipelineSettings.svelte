<script lang="ts">
  import type { GPipeline } from "../lib/graph-model";
  import { models } from "../lib/models.svelte";
  import ModelPicker from "./ModelPicker.svelte";

  let {
    js,
    graph,
    onset,
  }: {
    js: Record<string, any>;
    graph: GPipeline;
    onset: (path: string[], value: unknown) => void;
  } = $props();

  const ws = $derived(js.workspace ?? {});
  const oc = $derived(js.opencode ?? {});
  const lim = $derived(js.limits ?? {});
  const vars = $derived<Record<string, string>>(js.vars ?? {});
  const num = (v: string) => (v.trim() === "" ? undefined : Number(v));
  const varsText = $derived(Object.entries(vars).map(([k, v]) => `${k}=${v}`).join("\n"));

  function setVars(text: string) {
    const out: Record<string, string> = {};
    for (const line of text.split("\n")) {
      const i = line.indexOf("=");
      if (i > 0) out[line.slice(0, i).trim()] = line.slice(i + 1).trim();
    }
    onset(["vars"], Object.keys(out).length ? out : undefined);
  }
</script>

<div class="settings">
  <section>
    <h3>Pipeline</h3>
    <label class="field">Name<input type="text" value={js.name ?? ""} onchange={(e) => onset(["name"], e.currentTarget.value)} /></label>
    <label class="field">
      Description
      <textarea rows="2" value={js.description ?? ""} onchange={(e) => onset(["description"], e.currentTarget.value || undefined)}></textarea>
    </label>
    <label class="field">
      Start stage
      <select value={js.start ?? ""} onchange={(e) => onset(["start"], e.currentTarget.value || undefined)}>
        <option value="">First listed ({graph.stages[0]?.id ?? "—"})</option>
        {#each graph.stages as s}<option value={s.id}>{s.title} ({s.id})</option>{/each}
      </select>
    </label>
  </section>

  <section>
    <h3>Workspace</h3>
    <label class="check"><input type="checkbox" checked={ws.worktree ?? true} onchange={(e) => onset(["workspace", "worktree"], e.currentTarget.checked ? undefined : false)} /> Give each run its own git worktree and branch</label>
    <label class="check"><input type="checkbox" checked={ws.auto_commit ?? true} onchange={(e) => onset(["workspace", "auto_commit"], e.currentTarget.checked ? undefined : false)} /> Commit after each worker submission</label>
    <div class="grid2">
      <label class="field">Base ref<input type="text" class="code" value={ws.base ?? ""} placeholder="HEAD" onchange={(e) => onset(["workspace", "base"], e.currentTarget.value.trim() || undefined)} /></label>
      <label class="field">Branch prefix<input type="text" class="code" value={ws.branch_prefix ?? ""} placeholder="gauntlet/" onchange={(e) => onset(["workspace", "branch_prefix"], e.currentTarget.value.trim() || undefined)} /></label>
    </div>
    <label class="field">
      Repository <span class="hint">default for runs of this pipeline; relative to where the server runs</span>
      <input type="text" class="code" value={ws.dir ?? ""} placeholder="server --repo" onchange={(e) => onset(["workspace", "dir"], e.currentTarget.value.trim() || undefined)} />
    </label>
  </section>

  <section>
    <h3>OpenCode defaults</h3>
    <ModelPicker
      label="Default model for this pipeline"
      value={oc.model}
      variant={oc.variant}
      inheritLabel={models.settings.defaultModel ? "Gauntlet default" : "OpenCode's default"}
      inheritRef={models.fallback().ref}
      onchange={(m, v) => {
        onset(["opencode", "model"], m);
        onset(["opencode", "variant"], v);
      }}
    />
    <label class="field">Agent<input type="text" class="code" value={oc.agent ?? ""} placeholder="build" onchange={(e) => onset(["opencode", "agent"], e.currentTarget.value.trim() || undefined)} /></label>
    <label class="field">
      Agent context
      <select value={js.defaults?.context ?? "persistent"} onchange={(e) => onset(["defaults", "context"], e.currentTarget.value === "persistent" ? undefined : e.currentTarget.value)}>
        <option value="persistent">Persistent: one session per stage for the whole run</option>
        <option value="fresh">Fresh: a new session every visit</option>
      </select>
    </label>
  </section>

  <section>
    <h3>Limits</h3>
    <div class="grid2">
      <label class="field">Max steps<input type="number" min="1" value={lim.max_steps ?? ""} placeholder="60" onchange={(e) => onset(["limits", "max_steps"], num(e.currentTarget.value))} /></label>
      <label class="field">Max cost (USD)<input type="number" min="0" step="0.5" value={lim.max_cost_usd ?? ""} placeholder="none" onchange={(e) => onset(["limits", "max_cost_usd"], num(e.currentTarget.value))} /></label>
    </div>
  </section>

  <section>
    <h3>Variables</h3>
    <label class="field">
      <span class="hint">name=value per line; use as ${"{name}"} in prompts and commands</span>
      <textarea class="code" rows="4" value={varsText} onchange={(e) => setVars(e.currentTarget.value)}></textarea>
    </label>
  </section>
</div>

<style>
  .settings {
    display: grid;
    gap: 22px;
    max-width: 720px;
  }
  section {
    display: grid;
    gap: 10px;
  }
  h3 {
    font-size: 0.8rem;
    text-transform: uppercase;
    letter-spacing: 0.06em;
    color: var(--text-3);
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
</style>
