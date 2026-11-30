/**
 * Sequences: ordered phases of runs that land one phase at a time.
 *
 * A phase's runs start together (their worktrees branch from the target as it
 * is at that moment). When every run in the phase has succeeded, a merge run
 * merges their branches into the target in the repository. When that merge
 * succeeds, the next phase starts automatically, so later work always builds
 * on what earlier phases produced instead of going stale.
 */
import type { PushMode, Run, Sequence, SequenceDetail, ServerEvent } from "../core/types";
import { TERMINAL } from "../core/types";
import type { Bus } from "./bus";
import type { CreateMergeRun, CreateRun } from "./engine";
import type { Store } from "./store";

export interface SequenceDeps {
  store: Store;
  bus: Bus<ServerEvent>;
  newId: () => string;
  createRun: (input: CreateRun) => Promise<Run>;
  startRun: (runId: string) => Promise<Run>;
  createMergeRun: (input: CreateMergeRun) => Promise<Run>;
  cancelRun: (runId: string) => Promise<Run>;
  defaultRepo?: string;
}

export interface CreateSequence {
  name: string;
  repo?: string;
  target: string;
  phases?: string[];
  mergePipelineId?: string;
  push?: PushMode;
  model?: string;
  variant?: string;
}

export class SequenceManager {
  /** One evaluation at a time per sequence, so a phase never gets two merge runs. */
  private locks = new Map<string, Promise<void>>();

  constructor(private d: SequenceDeps) {
    d.bus.subscribe((e) => {
      if (e.type === "run" && e.run.sequenceId) void this.evaluate(e.run.sequenceId);
    });
  }

  list(): Sequence[] {
    return this.d.store.listSequences();
  }

  get(id: string): SequenceDetail | undefined {
    const sequence = this.d.store.getSequence(id);
    if (!sequence) return undefined;
    return { sequence, runs: this.d.store.listRuns(5000).filter((r) => r.sequenceId === id) };
  }

  /** After a restart, pick up running sequences where they were. */
  recover() {
    for (const s of this.list()) if (s.status === "running") void this.evaluate(s.id);
  }

  create(input: CreateSequence): Sequence {
    if (!input.name?.trim()) throw new Error("give the sequence a name");
    if (!input.target?.trim()) throw new Error("choose a target branch");
    const names = (input.phases?.length ? input.phases : ["Phase 1"]).map((n, i) => n.trim() || `Phase ${i + 1}`);
    const now = Date.now();
    const s: Sequence = {
      id: this.d.newId(),
      name: input.name.trim(),
      repo: input.repo || this.d.defaultRepo || process.cwd(),
      target: input.target.trim(),
      mergePipelineId: input.mergePipelineId || "merge",
      push: input.push ?? "off",
      model: input.model,
      variant: input.variant,
      phases: names.map((name) => ({ name, status: "pending", mergeRunId: null, excluded: [], note: null })),
      current: 0,
      status: "draft",
      created: now,
      updated: now,
    };
    return this.save(s);
  }

  update(id: string, patch: Partial<Pick<Sequence, "name" | "target" | "mergePipelineId" | "push" | "model" | "variant">>): Sequence {
    const s = this.must(id);
    if (patch.target !== undefined && s.status !== "draft") throw new Error("the target can only change before the sequence starts");
    for (const [k, v] of Object.entries(patch)) if (v !== undefined) (s as unknown as Record<string, unknown>)[k] = v === "" ? undefined : v;
    return this.save(s);
  }

  addPhase(id: string, name: string): Sequence {
    const s = this.must(id);
    if (s.status === "done" || s.status === "cancelled") throw new Error(`the sequence is ${s.status}`);
    s.phases.push({ name: name.trim() || `Phase ${s.phases.length + 1}`, status: "pending", mergeRunId: null, excluded: [], note: null });
    if (s.status === "running" && s.current >= s.phases.length - 1 && s.phases[s.current - 1]?.status === "merged") void this.evaluate(id);
    return this.save(s);
  }

  renamePhase(id: string, index: number, name: string): Sequence {
    const s = this.must(id);
    const p = s.phases[index];
    if (!p) throw new Error("no such phase");
    p.name = name.trim() || p.name;
    return this.save(s);
  }

  removePhase(id: string, index: number): Sequence {
    const s = this.must(id);
    const p = s.phases[index];
    if (!p) throw new Error("no such phase");
    if (p.status !== "pending") throw new Error("only phases that haven't started can be removed");
    if (this.runsOf(id).some((r) => r.phase === index && r.kind === "run")) throw new Error("move or delete the phase's runs first");
    s.phases.splice(index, 1);
    // Runs in later phases shift down one.
    for (const r of this.runsOf(id)) if ((r.phase ?? 0) > index) this.d.store.updateRun(r.id, { phase: (r.phase ?? 0) - 1 });
    return this.save(s);
  }

  /** Add a run to a phase. It stays queued until its phase starts (or starts now, if its phase is running). */
  async addRun(id: string, phase: number, input: Omit<CreateRun, "deferred" | "sequenceId" | "phase" | "baseRef" | "kind">): Promise<Run> {
    const s = this.must(id);
    const p = s.phases[phase];
    if (!p) throw new Error("no such phase");
    if (p.status !== "pending" && p.status !== "running") throw new Error(`phase "${p.name}" is ${p.status}; add the run to a later phase`);
    const run = await this.d.createRun({ ...input, repo: s.repo, deferred: true, sequenceId: id, phase, baseRef: s.target });
    if (s.status === "running" && s.current === phase && p.status === "running") return this.d.startRun(run.id);
    return run;
  }

  moveRun(id: string, runId: string, phase: number): Run {
    const s = this.must(id);
    const run = this.d.store.getRun(runId);
    if (!run || run.sequenceId !== id) throw new Error("that run isn't in this sequence");
    if (run.status !== "queued") throw new Error("only runs that haven't started can move");
    const p = s.phases[phase];
    if (!p || p.status !== "pending") throw new Error("runs can only move to phases that haven't started");
    const updated = this.d.store.updateRun(runId, { phase });
    this.d.bus.emit({ type: "run", run: updated });
    return updated;
  }

  async start(id: string): Promise<void> {
    const s = this.must(id);
    if (s.status !== "draft" && s.status !== "paused") throw new Error(`the sequence is ${s.status}`);
    s.status = "running";
    this.save(s);
    return this.evaluate(id);
  }

  /** Stop advancing to further phases (runs already going keep going). */
  pause(id: string): Sequence {
    const s = this.must(id);
    if (s.status !== "running" && s.status !== "blocked") throw new Error(`the sequence is ${s.status}`);
    s.status = "paused";
    return this.save(s);
  }

  async cancel(id: string): Promise<Sequence> {
    const s = this.must(id);
    s.status = "cancelled";
    this.save(s);
    for (const r of this.runsOf(id)) if (!TERMINAL.includes(r.status)) await this.d.cancelRun(r.id).catch(() => {});
    return this.must(id);
  }

  // decisions when a phase is blocked ------------------------------------

  /** Leave a failed run out of its phase's merge. */
  async skipRun(id: string, runId: string): Promise<void> {
    const s = this.must(id);
    const run = this.d.store.getRun(runId);
    if (!run || run.sequenceId !== id || run.phase === null) throw new Error("that run isn't in this sequence");
    const p = s.phases[run.phase]!;
    if (!p.excluded.includes(runId)) p.excluded.push(runId);
    this.unblock(s, run.phase);
    return this.evaluate(id);
  }

  /** Run a failed run again (same pipeline and issue) in its place. */
  async rerunRun(id: string, runId: string): Promise<Run> {
    const s = this.must(id);
    const old = this.d.store.getRun(runId);
    if (!old || old.sequenceId !== id || old.phase === null) throw new Error("that run isn't in this sequence");
    if (!TERMINAL.includes(old.status)) throw new Error("the run is still going");
    const p = s.phases[old.phase]!;
    if (!p.excluded.includes(runId)) p.excluded.push(runId);
    this.unblock(s, old.phase);
    const run = await this.d.createRun({
      pipelineId: old.pipelineId,
      yaml: old.pipelineYaml,
      title: old.title,
      issue: old.issue,
      repo: s.repo,
      ...(old.meta?.overrides ? { model: old.meta.overrides.model, variant: old.meta.overrides.variant, vars: old.meta.overrides.vars } : {}),
      deferred: true,
      sequenceId: id,
      phase: old.phase,
      baseRef: s.target,
    });
    const started = s.current === old.phase && this.must(id).status === "running" ? await this.d.startRun(run.id) : run;
    await this.evaluate(id);
    return started;
  }

  /** Start a new merge run for the current phase (after a failed one). */
  async retryMerge(id: string): Promise<void> {
    const s = this.must(id);
    const p = s.phases[s.current];
    if (!p || !p.mergeRunId) throw new Error("this phase hasn't tried to merge yet");
    p.mergeRunId = null;
    p.status = "running";
    this.unblock(s, s.current);
    return this.evaluate(id);
  }

  /** You merged the phase yourself: carry on with the next phase. */
  async markMerged(id: string): Promise<void> {
    const s = this.must(id);
    const p = s.phases[s.current];
    if (!p) throw new Error("no current phase");
    p.status = "merged";
    p.note = "Marked as merged by you.";
    s.status = "running";
    s.current++;
    this.save(s);
    return this.evaluate(id);
  }

  remove(id: string): void {
    const s = this.must(id);
    if (s.status === "running") throw new Error("pause or cancel the sequence first");
    for (const r of this.runsOf(id)) this.d.store.updateRun(r.id, { sequenceId: null, phase: null });
    this.d.store.deleteSequence(id);
  }

  // the coordinator ---------------------------------------------------------

  evaluate(id: string): Promise<void> {
    const prev = this.locks.get(id) ?? Promise.resolve();
    const next = prev.then(() => this.step(id)).catch((err) => {
      const s = this.d.store.getSequence(id);
      if (!s) return;
      s.status = "blocked";
      const p = s.phases[s.current];
      if (p) p.note = `Gauntlet error: ${(err as Error).message}`;
      this.save(s);
    });
    this.locks.set(id, next);
    return next;
  }

  private async step(id: string): Promise<void> {
    for (;;) {
      const s = this.d.store.getSequence(id);
      if (!s || s.status !== "running") return;
      if (s.current >= s.phases.length) {
        s.status = "done";
        this.save(s);
        return;
      }
      const p = s.phases[s.current]!;
      const runs = this.runsOf(id).filter((r) => r.phase === s.current && r.kind === "run" && !p.excluded.includes(r.id));

      if (p.status === "pending") {
        p.status = "running";
        p.note = null;
        this.save(s);
        for (const r of runs) {
          if (r.status !== "queued") continue;
          try {
            await this.d.startRun(r.id);
          } catch (err) {
            return this.block(id, s.current, `Couldn't start "${r.title}": ${(err as Error).message}`);
          }
        }
        continue;
      }

      if (p.status === "running") {
        if (runs.some((r) => !TERMINAL.includes(r.status))) return; // still working
        const bad = runs.filter((r) => r.status !== "succeeded");
        if (bad.length) return this.block(id, s.current, `${bad.map((r) => `"${r.title}" ${r.status}`).join(", ")}. Re-run or skip ${bad.length > 1 ? "them" : "it"} to continue.`);
        const branches = runs.filter((r) => r.branch).map((r) => ({ branch: r.branch!, runId: r.id }));
        if (!branches.length) {
          p.status = "merged";
          p.note = runs.length ? "No branches to merge." : "Empty phase.";
          s.current++;
          this.save(s);
          continue;
        }
        try {
          const merge = await this.d.createMergeRun({
            repo: s.repo,
            target: s.target,
            branches,
            pipelineId: s.mergePipelineId,
            push: s.push,
            model: s.model,
            variant: s.variant,
            title: `Merge ${s.name}: ${p.name} into ${s.target}`,
            sequenceId: id,
            phase: s.current,
          });
          const fresh = this.must(id);
          fresh.phases[fresh.current]!.status = "merging";
          fresh.phases[fresh.current]!.mergeRunId = merge.id;
          this.save(fresh);
        } catch (err) {
          return this.block(id, s.current, `Couldn't start the merge: ${(err as Error).message}`);
        }
        return;
      }

      if (p.status === "merging") {
        const merge = p.mergeRunId ? this.d.store.getRun(p.mergeRunId) : undefined;
        if (!merge) return this.block(id, s.current, "The merge run is missing.");
        if (!TERMINAL.includes(merge.status)) return;
        if (merge.status !== "succeeded") return this.block(id, s.current, `The merge run ${merge.status}${merge.error ? `: ${merge.error}` : ""}. Retry the merge, or merge it yourself and mark it merged.`);
        p.status = "merged";
        p.note = null;
        s.current++;
        this.save(s);
        continue; // the next phase starts now, from the freshly merged target
      }

      // merged / skipped: move on
      s.current++;
      this.save(s);
    }
  }

  private block(id: string, phase: number, note: string) {
    const s = this.must(id);
    s.status = "blocked";
    s.phases[phase]!.status = s.phases[phase]!.status === "merging" ? "merging" : "blocked";
    s.phases[phase]!.note = note;
    this.save(s);
  }

  private unblock(s: Sequence, phase: number) {
    const p = s.phases[phase]!;
    if (p.status === "blocked") p.status = "running";
    p.note = null;
    if (s.status === "blocked") s.status = "running";
    this.save(s);
  }

  private runsOf(id: string): Run[] {
    return this.d.store.listRuns(5000).filter((r) => r.sequenceId === id);
  }

  private must(id: string): Sequence {
    const s = this.d.store.getSequence(id);
    if (!s) throw new Error(`sequence ${id} not found`);
    return s;
  }

  private save(s: Sequence): Sequence {
    this.d.store.saveSequence(s);
    this.d.bus.emit({ type: "sequence", sequence: s });
    return s;
  }
}
