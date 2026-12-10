/**
 * Lenient view of a pipeline for drawing. Works from the raw YAML object so
 * the graph still renders while the file has schema errors.
 */

export type StageType = "agent" | "command" | "check" | "gate" | "ask" | "loop" | "lookup" | "fill" | "compose" | "vars" | "branch" | "research" | "end";

export interface GStage {
  id: string;
  type: StageType | string;
  title: string;
  role?: "worker" | "reviewer" | "planner" | "researcher";
  permissions?: string;
  maxVisits?: number;
  resetOnExhausted?: boolean;
  /** Loop stages: where the items come from ("plan") or how many fixed items. */
  loopItems?: "plan" | "subjects" | number;
  /** The loop whose body this stage is in. */
  inLoop?: string;
  context?: string;
  model?: string;
  run?: string;
  status?: string;
  on: Record<string, string>;
  /** Outcomes drawn as handles. */
  outcomes: string[];
  raw: Record<string, unknown>;
}

export interface GPipeline {
  name: string;
  start: string | undefined;
  stages: GStage[];
  layout: Record<string, [number, number]>;
}

const UNIVERSAL = ["error", "exhausted"];

export function outcomesFor(type: string, raw: Record<string, any>): string[] {
  switch (type) {
    case "agent": {
      if (raw.role === "planner") return ["planned", ...UNIVERSAL];
      if (raw.role === "researcher") return ["answered", ...UNIVERSAL];
      if (raw.role === "reviewer") {
        const v = Array.isArray(raw.verdicts) && raw.verdicts.length ? raw.verdicts.map(String) : ["pass", "fail"];
        return [...v, ...UNIVERSAL];
      }
      return ["submitted", ...UNIVERSAL];
    }
    case "command":
    case "check":
      return ["pass", "fail", ...UNIVERSAL];
    case "gate":
      return ["pass", "fail", "exhausted"];
    case "loop":
      return ["next", "done", ...UNIVERSAL];
    case "lookup":
      return ["found", "empty", ...UNIVERSAL];
    case "fill":
      return ["done", "unchanged", ...UNIVERSAL];
    case "compose":
      return ["written", "unchanged", ...UNIVERSAL];
    case "research":
      return ["done", ...UNIVERSAL];
    case "vars":
      return ["done", ...(raw.if_empty ? ["empty"] : []), ...(raw.if_new ? ["new"] : []), ...UNIVERSAL];
    case "branch":
      return [...(raw.cases && typeof raw.cases === "object" ? Object.keys(raw.cases) : []), "other", ...UNIVERSAL];
    case "ask":
      return [...(raw.choices && typeof raw.choices === "object" && Object.keys(raw.choices).length ? Object.keys(raw.choices) : ["answered"]), "exhausted"];
    default:
      return [];
  }
}

export function primary(o: string): boolean {
  return !UNIVERSAL.includes(o);
}

export function toGraph(js: unknown): GPipeline {
  const root = (js && typeof js === "object" ? js : {}) as Record<string, any>;
  const stagesRaw = root.stages && typeof root.stages === "object" && !Array.isArray(root.stages) ? root.stages : {};
  const stages: GStage[] = Object.entries(stagesRaw as Record<string, any>).map(([id, s]) => {
    const raw = (s && typeof s === "object" ? s : {}) as Record<string, any>;
    const type = String(raw.type ?? "agent");
    const on: Record<string, string> = {};
    if (raw.on && typeof raw.on === "object") for (const [k, v] of Object.entries(raw.on)) if (typeof v === "string") on[k] = v;
    const outs = outcomesFor(type, raw);
    // Keep routed outcomes visible even if they are not valid for the type (so the error shows).
    for (const k of Object.keys(on)) if (!outs.includes(k)) outs.push(k);
    return {
      id,
      type,
      title: typeof raw.title === "string" && raw.title ? raw.title : id,
      role: type === "agent" ? (["reviewer", "planner", "researcher"].includes(raw.role) ? raw.role : "worker") : undefined,
      permissions:
        typeof raw.permissions === "string"
          ? raw.permissions
          : Array.isArray(raw.permissions)
            ? "custom"
            : type === "agent" && ["reviewer", "planner", "researcher"].includes(raw.role)
              ? "read_only"
              : undefined,
      maxVisits: typeof raw.max_visits === "number" ? raw.max_visits : undefined,
      resetOnExhausted: raw.reset_on_exhausted === true,
      loopItems: type === "loop" ? (Array.isArray(raw.items) ? raw.items.length : raw.items === "subjects" ? "subjects" : "plan") : undefined,
      context: typeof raw.context === "string" ? raw.context : undefined,
      model: typeof raw.model === "string" ? raw.model : undefined,
      run: Array.isArray(raw.run) ? raw.run.join(" ") : typeof raw.run === "string" ? raw.run : type === "check" ? "built-in bundle checks" : type === "lookup" ? `${String(raw.source ?? "")}${raw.for_each ? ` · each ${typeof raw.for_each === "string" ? raw.for_each : String(raw.for_each.var ?? "")}` : ""}${raw.save ? " · saves" : ""}` : type === "vars" ? Object.keys(raw.set ?? {}).join(", ") || "variables" : type === "branch" ? `by ${String(raw.value ?? "${subject.kind|page.kind|subject.shape}").replace(/^\$\{([^|:}]+).*\}$/, "$1")}` : type === "ask" ? [raw.input?.var ? `→ ${raw.input.var}` : "", raw.pick?.var ? `ticks ${raw.pick.var}` : ""].filter(Boolean).join(" · ") || "a question" : type === "fill" ? (raw.place ? "fields · place" : "fields") : type === "compose" ? "skeleton" : type === "research" ? `${raw.kind && raw.kind !== "auto" ? `as a ${String(raw.kind)}` : "person, organization or building"}${Array.isArray(raw.skip) && raw.skip.length ? ` · not ${raw.skip.join(", ")}` : ""}` : undefined,
      status: typeof raw.status === "string" ? raw.status : undefined,
      on,
      outcomes: outs,
      raw,
    };
  });
  const layoutRaw = root.ui?.layout && typeof root.ui.layout === "object" ? root.ui.layout : {};
  const lay: Record<string, [number, number]> = {};
  for (const [k, v] of Object.entries(layoutRaw)) if (Array.isArray(v) && v.length === 2) lay[k] = [Number(v[0]), Number(v[1])];
  const g: GPipeline = { name: String(root.name ?? "Untitled"), start: typeof root.start === "string" ? root.start : stages[0]?.id, stages, layout: lay };
  for (const s of stages) {
    if (s.type !== "loop") continue;
    for (const id of loopBodyOf(g, s.id)) {
      const st = stages.find((x) => x.id === id)!;
      // Innermost loop wins when loops nest.
      if (!st.inLoop || loopBodyOf(g, st.inLoop).length > loopBodyOf(g, s.id).length) st.inLoop = s.id;
    }
  }
  return g;
}

/** Stages a loop runs per item: reachable from "next" that lead back to the loop (mirrors core/graph). */
export function loopBodyOf(g: GPipeline, loopId: string): string[] {
  const byId = new Map(g.stages.map((s) => [s.id, s]));
  const start = byId.get(loopId)?.on.next;
  if (!start) return [];
  // Escalations (exhausted, error) leave the loop rather than go around it.
  const succ = (id: string) =>
    Object.entries(byId.get(id)?.on ?? {})
      .filter(([o, t]) => primary(o) && byId.has(t))
      .map(([, t]) => t);
  const fwd = new Set<string>();
  const stack = [start];
  while (stack.length) {
    const id = stack.pop()!;
    if (id === loopId || fwd.has(id) || !byId.has(id)) continue;
    fwd.add(id);
    stack.push(...succ(id));
  }
  const back = new Set<string>();
  for (let grew = true; grew; ) {
    grew = false;
    for (const id of fwd)
      if (!back.has(id) && succ(id).some((t) => t === loopId || back.has(t))) {
        back.add(id);
        grew = true;
      }
  }
  return stageOrder(g).filter((id) => back.has(id));
}

/** The outcome that moves work forward: submitted, pass, or a reviewer's first verdict. */
export function happyOutcome(s: GStage): string | undefined {
  if (s.on.submitted) return "submitted";
  if (s.on.planned) return "planned";
  if (s.on.answered) return "answered";
  if (s.on.pass) return "pass";
  if (s.on.next) return "next";
  return s.outcomes.find((o) => primary(o) && s.on[o]);
}

/** The happy path from the start stage, then everything else breadth-first. */
/** A pipeline with agents but no writer: it answers a question rather than writing an article. */
export function isQuestionPipeline(raw: Record<string, any>): boolean {
  const stages = Object.values((raw?.stages ?? {}) as Record<string, any>).filter((s) => s && typeof s === "object");
  const agents = stages.filter((s) => s.type === "agent");
  return agents.length > 0 && agents.every((s) => s.role === "researcher") && !stages.some((s) => s.type === "loop" || s.type === "check");
}

export function stageOrder(g: GPipeline): string[] {
  const byId = new Map(g.stages.map((s) => [s.id, s]));
  const seen: string[] = [];
  let cur = g.start && byId.has(g.start) ? g.start : undefined;
  while (cur && byId.has(cur) && !seen.includes(cur)) {
    seen.push(cur);
    const o = happyOutcome(byId.get(cur)!);
    cur = o ? byId.get(cur)!.on[o] : undefined;
  }
  // Breadth-first: the normal flow first, then where escalations (error, exhausted) go.
  for (const all of [false, true]) {
    const queue = [...seen];
    while (queue.length) {
      const s = byId.get(queue.shift()!)!;
      for (const o of s.outcomes) {
        if (!all && !primary(o)) continue;
        const t = s.on[o];
        if (t && byId.has(t) && !seen.includes(t)) {
          seen.push(t);
          queue.push(t);
        }
      }
    }
  }
  for (const s of g.stages) if (!seen.includes(s.id)) seen.push(s.id);
  return seen;
}

/** Outcomes worth drawing: all of them while editing; only meaningful ones when viewing. */
export function visibleOutcomes(s: GStage, editing: boolean): string[] {
  return editing ? s.outcomes : s.outcomes.filter((o) => primary(o) || s.on[o]);
}

export const NODE_W = 230;
export function nodeHeight(s: GStage): number {
  return 70 + Math.max(0, s.outcomes.length) * 22;
}

export function isBack(order: string[], from: string, to: string): boolean {
  return order.indexOf(to) <= order.indexOf(from);
}

export function outcomeColor(o: string): string {
  if (o === "pass" || o === "submitted" || o === "planned" || o === "answered" || o === "done" || o === "written" || o === "found") return "var(--pass)";
  if (o === "fail") return "var(--fail)";
  if (o === "error" || o === "exhausted") return "var(--warn)";
  return "var(--wait)";
}

export const STAGE_TEMPLATES: Record<string, { label: string; base: string; stage: Record<string, unknown> }> = {
  planner: {
    label: "Planner agent",
    base: "plan",
    stage: {
      type: "agent",
      title: "Planner",
      role: "planner",
      prompt: "Find out what the subject really is and where the evidence is, then plan the article. Brief each agent on what it should do or check.\n",
    },
  },
  researcher: {
    label: "Research agent",
    base: "research",
    stage: {
      type: "agent",
      title: "Researcher",
      role: "researcher",
      prompt: "Answer this question before writing starts: <question>. Cite where the answer comes from.\n",
    },
  },
  worker: {
    label: "Writer agent",
    base: "write",
    stage: { type: "agent", title: "Writer", role: "worker", prompt: "Research the subject and write its article in bundle.json, citing every claim.\n" },
  },
  reviewer: {
    label: "Reviewer agent",
    base: "review",
    stage: {
      type: "agent",
      title: "Reviewer",
      role: "reviewer",
      prompt: "Fact-check the article against its sources. Fail with concrete findings.\n",
      max_visits: 5,
    },
  },
  loop: {
    label: "Loop (one item at a time)",
    base: "steps",
    stage: { type: "loop", title: "Step by step", items: "plan", sessions: "per_item" },
  },
  lookup: {
    label: "Lookup (no agent)",
    base: "lookup",
    stage: { type: "lookup", title: "Aerial photos", source: "indiana_aerials", args: {}, on: {} },
  },
  fill: {
    label: "Fill in details (no agent)",
    base: "fill",
    stage: { type: "fill", title: "Fill in", set: { kind: "${subject.kind}" }, addresses: ["${subject.address}"] },
  },
  branch: {
    label: "Branch (by kind)",
    base: "what",
    stage: {
      type: "branch",
      title: "What is it?",
      value: "${subject.kind|page.kind|subject.shape}",
      cases: { person: ["person"], organization: ["organization", "business"], building: ["building", "site", "space", "parcel", "address"] },
    },
  },
  vars: {
    label: "Set variables (no agent)",
    base: "terms",
    stage: { type: "vars", title: "Search terms", set: { names: "${subject.name:variants}", search_terms: "${names}" } },
  },
  compose: { label: "Compose skeleton (no agent)", base: "compose", stage: { type: "compose", title: "Skeleton article" } },
  research: { label: "Research (no agent)", base: "research", stage: { type: "research", title: "Research" } },
  check: { label: "Bundle check", base: "check", stage: { type: "check", title: "Bundle check", rules: { min_words: 300 }, max_visits: 6 } },
  command: { label: "Command", base: "validate", stage: { type: "command", title: "Validator", run: "python validate.py ${bundle}", timeout: 15 } },
  gate: { label: "Human gate", base: "approve", stage: { type: "gate", title: "Human approval", prompt: "Approve to continue." } },
  ask: {
    label: "Ask a person",
    base: "ask",
    stage: { type: "ask", title: "What to look for", prompt: "What are you looking for?", input: { var: "query", default: "${query}", required: true }, choices: { search: "Search", done: "Finish" } },
  },
  end: { label: "End", base: "done", stage: { type: "end", title: "Done", status: "success" } },
};
