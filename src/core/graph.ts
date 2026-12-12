/** Structural checks on a parsed pipeline graph. Browser-safe. */
import { type Pipeline, type Stage, UNIVERSAL_OUTCOMES, primaryOutcomes, stageOutcomes, stagePermissions, startStage } from "./schema";

export type Severity = "error" | "warning" | "info";

export interface Diagnostic {
  severity: Severity;
  message: string;
  /** YAML path, e.g. ["stages", "dev", "on", "pass"] */
  path: (string | number)[];
  /** Stage the diagnostic is about, for the graph view. */
  stage?: string;
  /** 1-based position, filled in by the YAML layer when known. */
  line?: number;
  col?: number;
  endLine?: number;
  endCol?: number;
}

export interface Edge {
  from: string;
  outcome: string;
  to: string;
}

export function edges(p: Pipeline): Edge[] {
  const out: Edge[] = [];
  for (const [id, s] of Object.entries(p.stages)) {
    if (s.type === "end") continue;
    for (const [outcome, to] of Object.entries(s.on)) out.push({ from: id, outcome, to });
  }
  return out;
}

export function checkGraph(p: Pipeline): Diagnostic[] {
  const d: Diagnostic[] = [];
  const ids = new Set(Object.keys(p.stages));
  const start = startStage(p);

  if (p.start && !ids.has(p.start)) {
    d.push({ severity: "error", message: `start stage "${p.start}" does not exist`, path: ["start"] });
  }

  for (const [id, s] of Object.entries(p.stages)) {
    if (s.type === "end") continue;
    const valid = new Set(stageOutcomes(s));
    for (const [outcome, to] of Object.entries(s.on)) {
      if (!ids.has(to)) {
        d.push({ severity: "error", message: `"${outcome}" routes to unknown stage "${to}"`, path: ["stages", id, "on", outcome], stage: id });
      }
      if (!valid.has(outcome)) {
        d.push({
          severity: "error",
          message: `${describe(s)} never produces "${outcome}" (it can produce: ${[...valid].join(", ")})`,
          path: ["stages", id, "on", outcome],
          stage: id,
        });
      }
    }
    for (const outcome of primaryOutcomes(s)) {
      if (!(outcome in s.on)) {
        d.push({ severity: "warning", message: `"${outcome}" has no route; the run fails if it happens`, path: ["stages", id, "on"], stage: id });
      }
    }
    if (s.type === "agent" && s.role === "worker" && stagePermissions(s) === "read_only") {
      d.push({ severity: "warning", message: "a read-only worker cannot change files", path: ["stages", id, "permissions"], stage: id });
    }
    if (s.max_visits !== undefined && !("exhausted" in s.on)) {
      d.push({ severity: "info", message: `when max_visits is reached the run fails (route "exhausted" to change that)`, path: ["stages", id, "max_visits"], stage: id });
    }
    if (s.type === "loop") {
      if (s.on.next && !loopBody(p, id).length) {
        d.push({
          severity: "warning",
          message: `nothing after "next" routes back to this loop, so it never moves on to the next item`,
          path: ["stages", id, "on", "next"],
          stage: id,
        });
      }
      for (const b of s.briefs_for ?? []) {
        if (!loopBody(p, id).includes(b) || p.stages[b]?.type !== "agent") {
          d.push({ severity: "warning", message: `briefs_for: "${b}" is not an agent stage inside this loop`, path: ["stages", id, "briefs_for"], stage: id });
        }
      }
      if (s.item_briefs === "plan" && Array.isArray(s.items)) {
        d.push({ severity: "info", message: "a fixed list has no plan to brief its items: use item_briefs: agent or none", path: ["stages", id, "item_briefs"], stage: id });
      }
      if (s.items === "plan" && !Object.values(p.stages).some((x) => x.type === "agent" && x.role === "planner")) {
        d.push({ severity: "warning", message: "items: plan, but there is no planner stage; the whole issue becomes a single item", path: ["stages", id, "items"], stage: id });
      }
    }
    if (s.type === "agent" && s.briefs_for) {
      for (const b of s.briefs_for) {
        if (p.stages[b]?.type !== "agent") d.push({ severity: "warning", message: `briefs_for: "${b}" is not an agent stage`, path: ["stages", id, "briefs_for"], stage: id });
      }
    }
    if (s.reset_on_exhausted && s.max_visits === undefined) {
      d.push({ severity: "info", message: "reset_on_exhausted does nothing without max_visits", path: ["stages", id, "reset_on_exhausted"], stage: id });
    } else if (s.reset_on_exhausted && !("exhausted" in s.on)) {
      d.push({ severity: "warning", message: `reset_on_exhausted needs an "exhausted" route; without one the run fails when the limit is hit`, path: ["stages", id, "reset_on_exhausted"], stage: id });
    }
  }

  if (ids.has(start)) {
    const reach = reachable(p, start);
    for (const id of ids) {
      if (!reach.has(id)) d.push({ severity: "warning", message: "unreachable from the start stage", path: ["stages", id], stage: id });
    }
    if (![...reach].some((id) => p.stages[id]!.type === "end")) {
      d.push({ severity: "warning", message: "no end stage is reachable; runs can only finish by failing", path: ["stages"] });
    }
  }

  for (const cycle of uncappedCycles(p)) {
    d.push({
      severity: "warning",
      message: `loop ${cycle.join(" → ")} → ${cycle[0]} has no max_visits, so nothing stops it if it never passes: set max_visits on one of its stages`,
      path: ["stages", cycle[0]!],
      stage: cycle[0],
    });
  }
  return d;
}

/**
 * The stages a loop runs for each item: everything reachable from its "next"
 * route (without passing through the loop) that can find its way back to it.
 * Escalations (`exhausted`, `error`) lead out of the loop, not around it, so a
 * gate that only an exhausted reviewer reaches is outside the body.
 */
export function loopBody(p: Pipeline, loopId: string): string[] {
  const loop = p.stages[loopId];
  if (!loop || loop.type !== "loop" || !loop.on.next) return [];
  const escalation = new Set<string>(UNIVERSAL_OUTCOMES);
  const succ = (id: string) => {
    const s = p.stages[id];
    return !s || s.type === "end" ? [] : Object.entries(s.on).filter(([o, t]) => !escalation.has(o) && t in p.stages).map(([, t]) => t);
  };
  const forward = new Set<string>();
  const stack = [loop.on.next];
  while (stack.length) {
    const id = stack.pop()!;
    if (id === loopId || forward.has(id) || !(id in p.stages)) continue;
    forward.add(id);
    stack.push(...succ(id));
  }
  // Keep those that can get back to the loop without leaving the forward set.
  const back = new Set<string>();
  let grew = true;
  while (grew) {
    grew = false;
    for (const id of forward) {
      if (back.has(id)) continue;
      if (succ(id).some((t) => t === loopId || back.has(t))) {
        back.add(id);
        grew = true;
      }
    }
  }
  return orderedStages(p).filter((id) => back.has(id));
}

/** The body stages a loop writes per-item instructions for (briefs_for, else every agent stage in its body). */
export function loopBriefStages(p: Pipeline, loopId: string): string[] {
  const loop = p.stages[loopId];
  if (!loop || loop.type !== "loop") return [];
  const agents = loopBody(p, loopId).filter((id) => p.stages[id]?.type === "agent");
  return loop.briefs_for ? agents.filter((id) => loop.briefs_for!.includes(id)) : agents;
}

/** The loop whose body contains this stage (the innermost, if loops nest). */
export function loopOf(p: Pipeline, stageId: string): string | undefined {
  let best: { id: string; size: number } | undefined;
  for (const [id, s] of Object.entries(p.stages)) {
    if (s.type !== "loop") continue;
    const body = loopBody(p, id);
    if (body.includes(stageId) && (!best || body.length < best.size)) best = { id, size: body.length };
  }
  return best?.id;
}

function describe(s: Stage): string {
  if (s.type === "agent") return `this ${s.role}`;
  return `a ${s.type} stage`;
}

/** The outcome that moves work forward: submitted, planned, pass, or a reviewer's first verdict. */
export function happyOutcome(s: Stage): string | undefined {
  if (s.type === "end") return undefined;
  for (const o of ["submitted", "planned", "answered", "pass"]) if (s.on[o]) return o;
  return primaryOutcomes(s).find((o) => s.on[o]);
}

/** Stage ids along the happy path from `from`, then everything else reachable, breadth-first. */
export function orderedStages(p: Pipeline, from = startStage(p)): string[] {
  const seen: string[] = [];
  let cur: string | undefined = from;
  while (cur && p.stages[cur] && !seen.includes(cur)) {
    seen.push(cur);
    const o = happyOutcome(p.stages[cur]!);
    cur = o ? (p.stages[cur] as { on: Record<string, string> }).on[o] : undefined;
  }
  // Breadth-first: the normal flow first, then where escalations (error, exhausted) go.
  const escalation = new Set<string>(UNIVERSAL_OUTCOMES);
  for (const pass of [false, true]) {
    const queue = [...seen];
    while (queue.length) {
      const s = p.stages[queue.shift()!]!;
      if (s.type === "end") continue;
      for (const [o, t] of Object.entries(s.on)) {
        if (!pass && escalation.has(o)) continue;
        if (p.stages[t] && !seen.includes(t)) {
          seen.push(t);
          queue.push(t);
        }
      }
    }
  }
  return seen;
}

export function reachable(p: Pipeline, from: string): Set<string> {
  const seen = new Set<string>();
  const stack = [from];
  while (stack.length) {
    const id = stack.pop()!;
    if (seen.has(id) || !p.stages[id]) continue;
    seen.add(id);
    const s = p.stages[id]!;
    if (s.type !== "end") stack.push(...Object.values(s.on));
  }
  return seen;
}

/** Strongly connected components with >1 node (or a self loop) where no stage sets max_visits and no person answers. */
function uncappedCycles(p: Pipeline): string[][] {
  const ids = Object.keys(p.stages);
  const succ = (id: string) => {
    const s = p.stages[id]!;
    return s.type === "end" ? [] : Object.values(s.on).filter((t) => t in p.stages);
  };
  let index = 0;
  const idx = new Map<string, number>();
  const low = new Map<string, number>();
  const on = new Set<string>();
  const stack: string[] = [];
  const out: string[][] = [];
  const strong = (v: string) => {
    idx.set(v, index);
    low.set(v, index++);
    stack.push(v);
    on.add(v);
    for (const w of succ(v)) {
      if (!idx.has(w)) {
        strong(w);
        low.set(v, Math.min(low.get(v)!, low.get(w)!));
      } else if (on.has(w)) low.set(v, Math.min(low.get(v)!, idx.get(w)!));
    }
    if (low.get(v) === idx.get(v)) {
      const comp: string[] = [];
      let w: string;
      do {
        w = stack.pop()!;
        on.delete(w);
        comp.push(w);
      } while (w !== v);
      const loop = comp.length > 1 || succ(v).includes(v);
      // A loop stage bounds its own cycle: it runs out of items (max_items at most).
      // A person answering each round (a gate or an ask) is what stops it, as much as a visit cap.
    const bounded = comp.some((c) => (p.stages[c] as { max_visits?: number }).max_visits !== undefined || ["loop", "gate", "ask"].includes(p.stages[c]!.type));
      if (loop && !bounded) out.push(comp.reverse());
    }
  };
  for (const id of ids) if (!idx.has(id)) strong(id);
  return out;
}
