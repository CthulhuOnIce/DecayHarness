/**
 * Pipeline schema: the one definition shared by the engine, the HTTP API,
 * the CLI and the web editor. Browser-safe (no Bun/Node imports).
 */
import { z } from "zod";

export const STAGE_ID = /^[a-z][a-z0-9_-]{0,47}$/;
export const OUTCOME_ID = /^[a-z][a-z0-9_-]{0,31}$/;

/** Outcomes every stage can produce besides its own. */
export const UNIVERSAL_OUTCOMES = ["error", "exhausted"] as const;

export const AGENT_ROLES = ["worker", "reviewer", "planner", "researcher"] as const;
export type AgentRole = (typeof AGENT_ROLES)[number];
export const INCLUDE = ["issue", "plan", "log", "diff"] as const;

const stageId = z.string().regex(STAGE_ID, "stage ids are lowercase letters, digits, - or _, starting with a letter");
const outcomeId = z.string().regex(OUTCOME_ID, "outcomes are lowercase letters, digits, - or _");

export const PermissionRule = z.object({
  action: z.string().min(1),
  resource: z.string().default("*"),
  effect: z.enum(["allow", "deny", "ask"]),
});
export type PermissionRule = z.infer<typeof PermissionRule>;

export const PERMISSION_PRESETS = ["full", "read_only", "no_shell", "no_edit"] as const;
export const Permissions = z.union([z.enum(PERMISSION_PRESETS), z.array(PermissionRule)]);
export type Permissions = z.infer<typeof Permissions>;

/** Routing table: outcome -> target stage id. */
const Routes = z.record(outcomeId, stageId);

const StageBase = {
  title: z.string().optional(),
  description: z.string().optional(),
  on: Routes.default({}),
  /** Max times this stage may run in one run. Entering it again yields `exhausted`. */
  max_visits: z.number().int().positive().optional(),
  /**
   * Once max_visits is used up and the "exhausted" route has been taken, start
   * counting again from zero, so work that comes back here (say, after a human
   * sends it back) gets a fresh budget instead of being exhausted on arrival.
   */
  reset_on_exhausted: z.boolean().optional(),
  /** Minutes before the stage is aborted with outcome `error`. */
  timeout: z.number().positive().optional(),
};

export const AgentStage = z.object({
  type: z.literal("agent"),
  ...StageBase,
  /**
   * worker: does the work and calls `submit`.
   * reviewer: judges the work and calls `verdict`.
   * planner: investigates and calls `plan`; the plan is shown to every later stage.
   */
  role: z.enum(AGENT_ROLES).default("worker"),
  prompt: z.string().min(1, "agent stages need a prompt"),
  /** Verdicts a reviewer may return. Each is an outcome that can be routed. */
  verdicts: z.array(outcomeId).min(1).default(["pass", "fail"]),
  /** OpenCode agent to run the session with (e.g. build, plan). */
  agent: z.string().optional(),
  /** provider/model, e.g. anthropic/claude-sonnet-5-5 */
  model: z.string().optional(),
  /** Model variant (e.g. a reasoning effort level) when the model offers several. */
  variant: z.string().optional(),
  /** Default depends on the role: workers get full access, reviewers and planners read-only. */
  permissions: Permissions.optional(),
  /** persistent: one session for the whole run. fresh: new session every visit. */
  context: z.enum(["persistent", "fresh"]).optional(),
  /** Times to nudge an agent that goes idle without calling its tool. */
  nudges: z.number().int().min(0).max(20).default(3),
  /** Let the agent pause and ask the human a question on the PR (gauntlet_ask). */
  ask_human: z.boolean().default(true),
  /** Questions allowed per visit before the agent must decide for itself. */
  max_questions: z.number().int().min(1).max(50).default(5),
  /** What Gauntlet injects into each turn. */
  include: z.array(z.enum(INCLUDE)).default([...INCLUDE]),
  /** Planners: the only stages it may write briefs for (default: every agent stage). */
  briefs_for: z.array(stageId).optional(),
  /** Planners: the most steps its plan may have. */
  max_plan_steps: z.number().int().positive().max(50).optional(),
});

export const CommandStage = z.object({
  type: z.literal("command"),
  ...StageBase,
  /** argv list (no shell) or a string run through the platform shell. */
  run: z.union([z.array(z.string()).min(1), z.string().min(1)]),
  cwd: z.string().optional(),
  env: z.record(z.string(), z.string()).optional(),
  /** Exit codes treated as pass. */
  pass_codes: z.array(z.number().int()).default([0]),
  /** Bytes of output kept on the PR log (tail). */
  output_limit: z.number().int().positive().default(12000),
});

export const GateStage = z.object({
  type: z.literal("gate"),
  ...StageBase,
  /** Shown to the human deciding. */
  prompt: z.string().optional(),
});

/**
 * Runs the stages it routes to (its "body", e.g. dev → review) once per item,
 * one item at a time. Each time the body routes back here the current item is
 * done; then it moves on ("next") or, when nothing is left, finishes ("done").
 */
export const LoopStage = z.object({
  type: z.literal("loop"),
  ...StageBase,
  /** The work items: the plan's steps (from the latest planner), or a fixed list. */
  items: z.union([z.literal("plan"), z.array(z.string().min(1)).min(1)]).default("plan"),
  /** per_item: body agents start a fresh session for every item. shared: they keep one. */
  sessions: z.enum(["per_item", "shared"]).default("per_item"),
  /** Most items it will take on, fix steps added by reviewers included. */
  max_items: z.number().int().positive().max(200).default(30),
  /**
   * Where each item's instructions for each body stage come from:
   * plan: the planner wrote them per step (no extra agent);
   * agent: a briefing agent writes them before each item (skipped for items
   *   the plan already briefed);
   * none: no per-item instructions, just the item itself.
   */
  item_briefs: z.enum(["plan", "agent", "none"]).default("plan"),
  /** The body stages that get per-item instructions (default: all its agent stages). */
  briefs_for: z.array(stageId).optional(),
  /**
   * item_briefs plan/none: a note shown, unchanged, with every item.
   * item_briefs agent: instructions for the briefing agent, which turns them
   * into each item's instructions for each stage.
   */
  prompt: z.string().optional(),
  /** The briefing agent's model and variant (item_briefs: agent). */
  model: z.string().optional(),
  variant: z.string().optional(),
});

export const EndStage = z.object({
  type: z.literal("end"),
  title: z.string().optional(),
  description: z.string().optional(),
  status: z.enum(["success", "failure"]).default("success"),
});

export const Stage = z.discriminatedUnion("type", [AgentStage, CommandStage, GateStage, LoopStage, EndStage]);
export type Stage = z.infer<typeof Stage>;
export type AgentStage = z.infer<typeof AgentStage>;
export type CommandStage = z.infer<typeof CommandStage>;
export type GateStage = z.infer<typeof GateStage>;
export type LoopStage = z.infer<typeof LoopStage>;
export type EndStage = z.infer<typeof EndStage>;
export type StageType = Stage["type"];

export const Pipeline = z.object({
  name: z.string().min(1),
  description: z.string().optional(),
  /** First stage. Defaults to the first stage listed. */
  start: stageId.optional(),
  workspace: z
    .object({
      /** Repository to work in. Relative paths resolve against the pipeline file. */
      dir: z.string().optional(),
      /** Give each run its own git worktree and branch. */
      worktree: z.boolean().default(true),
      /** Ref the run branches from. */
      base: z.string().default("HEAD"),
      branch_prefix: z.string().default("gauntlet/"),
      /**
       * Where run worktrees go. Relative paths resolve against the repository.
       * Default: a folder next to the repository, "<repo>.worktrees".
       */
      worktrees_dir: z.string().optional(),
      /** Commit the worktree after each worker submission. */
      auto_commit: z.boolean().default(true),
    })
    .prefault({}),
  opencode: z
    .object({
      model: z.string().optional(),
      variant: z.string().optional(),
      agent: z.string().optional(),
    })
    .prefault({}),
  defaults: z
    .object({
      context: z.enum(["persistent", "fresh"]).default("persistent"),
    })
    .prefault({}),
  limits: z
    .object({
      /** Total stage executions per run. */
      max_steps: z.number().int().positive().default(60),
      /** Abort when reported agent cost exceeds this (USD). */
      max_cost_usd: z.number().positive().optional(),
    })
    .prefault({}),
  /** ${name} placeholders available in prompts and commands. */
  vars: z.record(z.string(), z.string()).default({}),
  stages: z.record(stageId, Stage).refine((s) => Object.keys(s).length > 0, "a pipeline needs at least one stage"),
  /** Editor-only data (node positions). Ignored by the engine. */
  ui: z
    .object({
      layout: z.record(z.string(), z.tuple([z.number(), z.number()])).optional(),
    })
    .loose()
    .optional(),
});
export type Pipeline = z.infer<typeof Pipeline>;
export type PipelineInput = z.input<typeof Pipeline>;

/** Outcomes a stage can emit, in display order. */
export function stageOutcomes(stage: Stage): string[] {
  switch (stage.type) {
    case "agent":
      if (stage.role === "worker") return ["submitted", ...UNIVERSAL_OUTCOMES];
      if (stage.role === "planner") return ["planned", ...UNIVERSAL_OUTCOMES];
      if (stage.role === "researcher") return ["answered", ...UNIVERSAL_OUTCOMES];
      return [...stage.verdicts, ...UNIVERSAL_OUTCOMES];
    case "command":
      return ["pass", "fail", ...UNIVERSAL_OUTCOMES];
    case "gate":
      return ["pass", "fail", "exhausted"];
    case "loop":
      return ["next", "done", ...UNIVERSAL_OUTCOMES];
    case "end":
      return [];
  }
}

/** Outcomes the editor shows a handle for even when unrouted (the "expected" ones). */
export function primaryOutcomes(stage: Stage): string[] {
  return stageOutcomes(stage).filter((o) => !(UNIVERSAL_OUTCOMES as readonly string[]).includes(o));
}

export function startStage(p: Pipeline): string {
  return p.start ?? Object.keys(p.stages)[0]!;
}

export function stageContext(p: Pipeline, s: AgentStage): "persistent" | "fresh" {
  return s.context ?? p.defaults.context;
}

/** The permissions a stage runs with, after role defaults. */
export function stagePermissions(s: AgentStage): Permissions {
  return s.permissions ?? (s.role === "worker" ? "full" : "read_only");
}

/** Expand a permission preset to OpenCode V2 rules. */
export function permissionRules(p: Permissions): PermissionRule[] {
  if (Array.isArray(p)) return p;
  const deny = (action: string): PermissionRule => ({ action, resource: "*", effect: "deny" });
  switch (p) {
    case "full":
      return [];
    case "read_only":
      return [deny("edit"), deny("shell"), deny("external_directory")];
    case "no_shell":
      return [deny("shell")];
    case "no_edit":
      return [deny("edit")];
  }
}

/** Replace ${name} placeholders; unknown names are left untouched. */
export function expandVars(text: string, vars: Record<string, string>): string {
  return text.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g, (m, k: string) => (k in vars ? vars[k]! : m));
}
