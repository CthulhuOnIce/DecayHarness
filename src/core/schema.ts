/**
 * Pipeline schema: the one definition shared by the engine, the HTTP API,
 * the CLI and the web editor. Browser-safe (no Bun/Node imports).
 */
import { z } from "zod";
import { PRESERVABLE, SEVERITIES } from "./checks";
import { SOURCE_CATALOG } from "./lookups";
import { FILL_FIELDS } from "./hydrate";
import { VAR_NAME, VarsBlock } from "./vars";

export const STAGE_ID = /^[a-z][a-z0-9_-]{0,47}$/;
export const OUTCOME_ID = /^[a-z][a-z0-9_-]{0,31}$/;

/** Outcomes every stage can produce besides its own. */
export const UNIVERSAL_OUTCOMES = ["error", "exhausted"] as const;

/**
 * worker: researches and writes the article (decay_submit).
 * reviewer: judges it (decay_verdict). planner: plans it (decay_plan).
 * researcher: answers a question with sources (decay_answer).
 */
export const AGENT_ROLES = ["worker", "reviewer", "planner", "researcher"] as const;
export type AgentRole = (typeof AGENT_ROLES)[number];
/** What DecayHarness puts in each agent turn: the brief, the plan, the conversation, the current bundle. */
export const INCLUDE = ["brief", "plan", "log", "bundle"] as const;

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
  /** Let the agent pause and ask the human a question in the conversation (decay_ask). */
  ask_human: z.boolean().default(true),
  /** Questions allowed per visit before the agent must decide for itself. */
  max_questions: z.number().int().min(1).max(50).default(5),
  /** What DecayHarness puts in each turn. */
  // "issue" is the old name of "brief".
  include: z.array(z.preprocess((v) => (v === "issue" ? "brief" : v), z.enum(INCLUDE))).default([...INCLUDE]),
  /** Include the pipeline's guides on this agent's first turn. */
  guides: z.boolean().default(true),
  /** Planners: the only stages it may write briefs for (default: every agent stage). */
  briefs_for: z.array(stageId).optional(),
  /** Planners: the most steps its plan may have. */
  max_plan_steps: z.number().int().positive().max(50).optional(),
});

// --------------------------------------------------------------- filling in articles without an agent
const Scalar = z.union([z.string(), z.number(), z.boolean()]);
const TemplRow = z.record(z.string(), Scalar);
/**
 * What to write into the article: page fields, timeline rows and tags. Every
 * value can be a template: ${subject.name}, ${subject.address}, ${region.city},
 * pipeline vars, a lookup result's ${title}, ${date}, ${data.architect}…, a
 * command's ${output}, and an earlier stage's saved values as ${stage_id.field}.
 */
const FillShape = {
  /** name, kind, summary, from, until, confidence, status (the article's), event_type, district_type. */
  set: z.partialRecord(z.enum(FILL_FIELDS), Scalar).optional(),
  names: z.array(z.union([z.string(), TemplRow])).optional(),
  conditions: z.array(z.union([z.string(), TemplRow])).optional(),
  addresses: z.array(z.union([z.string(), TemplRow])).optional(),
  /** `{ architect: "\${data.architect}" }`, or rows with dates and a source. */
  facts: z.union([z.record(z.string(), Scalar), z.array(TemplRow)]).optional(),
  links: z.array(TemplRow).optional(),
  tags: z.array(z.string()).optional(),
  /** Replace fields and facts that already have a value (default: only fill what's empty). */
  overwrite: z.boolean().default(false),
};

/** A lookup's results, written into the article. */
export const LookupSave = z.object({
  ...FillShape,
  /**
   * Which results: best (one: the result that names the subject, is at its
   * address, or lies within `within` metres of it), first, or all.
   */
  pick: z.enum(["best", "first", "all"]).default("best"),
  /** Metres from the subject a result with a place may be to count as it (pick: best). */
  within: z.number().positive().max(5000).default(30),
  /** The source's own mapping: dates, names, addresses, conditions and facts it knows how to read. */
  auto: z.boolean().default(true),
  /** Add the results used to the bundle's sources, and cite them. */
  cite: z.boolean().default(true),
  /** Photographs to add to images.md (photo sources; default 3 with auto, else 0). */
  images: z.number().int().min(0).max(20).optional(),
});
export type LookupSave = z.infer<typeof LookupSave>;

/** A command's output, written into the article (when it passes). */
export const CommandSave = z.object({
  ...FillShape,
  /** text: ${output} is the output (trimmed); json: also ${json.path}; lines: also ${line.1}, ${line.2}… */
  parse: z.enum(["text", "json", "lines"]).default("text"),
  /** A regular expression: ${match.0} is the match, ${match.1}… its groups. */
  match: z.string().optional(),
  /** Cite this as the source of what it saves. */
  source: z.object({ title: z.string().min(1), kind: z.string().optional(), url: z.string().optional(), notes: z.string().optional() }).optional(),
});
export type CommandSave = z.infer<typeof CommandSave>;

export const CommandStage = z.object({
  type: z.literal("command"),
  ...StageBase,
  /** argv list (no shell) or a string run through the platform shell. */
  run: z.union([z.array(z.string()).min(1), z.string().min(1)]),
  cwd: z.string().optional(),
  env: z.record(z.string(), z.string()).optional(),
  /** Exit codes treated as pass. */
  pass_codes: z.array(z.number().int()).default([0]),
  /** Bytes of output kept in the conversation (tail). */
  output_limit: z.number().int().positive().default(12000),
  /** Save its output into the article: a fact, a field, rows. */
  save: CommandSave.optional(),
  /** Set run variables from its output: ${output}, ${json.…}, ${line.N}, ${match.N}. */
  vars: VarsBlock.optional(),
});

/** Built-in checks of the bundle: the site's vocabulary, citations, dates, research rules. */
export const CheckRulesSchema = z
  .object({
    min_words: z.number().int().min(0),
    min_sources: z.number().int().min(0),
    min_domains: z.number().int().min(0),
    require_source_kinds: z.array(z.string()),
    source_kinds_for: z.array(z.string()),
    require_summary: z.boolean(),
    require_lifespan: z.boolean(),
    require_names: z.boolean(),
    require_conditions: z.boolean(),
    banner: z.string().nullable(),
    article_statuses: z.array(z.string()),
    ids_only: z.boolean(),
    preserve: z.array(z.enum(PRESERVABLE)),
    images: z.enum(["off", "optional", "required"]),
    placeholders: z.boolean(),
    site: z.string().nullable(),
  })
  .partial()
  .strict();

export const CheckStage = z.object({
  type: z.literal("check"),
  ...StageBase,
  /** Rules on top of the defaults (see DEFAULT_RULES). */
  rules: CheckRulesSchema.default({}),
  /** Findings at or above this severity fail the check. */
  fail_on: z.enum(SEVERITIES).default("major"),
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
  /** plan: the latest plan's steps; subjects: one item per subject of the run (one writer, several articles); or a fixed list. */
  items: z.union([z.literal("plan"), z.literal("subjects"), z.array(z.string().min(1)).min(1)]).default("plan"),
  /** per_item: body agents start a fresh session for every item. shared: they keep one. */
  sessions: z.enum(["per_item", "shared"]).default("per_item"),
  /**
   * Most items it will take on, fix steps added by reviewers included. With
   * `items: subjects`, every subject is always taken: this is how many fix
   * items it takes on top of them.
   */
  max_items: z.number().int().positive().max(500).default(30),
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

/** Run a stage once per value of a run variable. `search_terms` is short for `{ var: search_terms }`. */
export const ForEach = z.union([
  z.string().regex(VAR_NAME).transform((v) => ({ var: v, as: "term", max: 25 })),
  z.object({
    var: z.string().regex(VAR_NAME),
    /** The value's name in templates (default `term`). */
    as: z.string().regex(VAR_NAME).default("term"),
    /** At most this many values (default 25). */
    max: z.number().int().positive().max(200).default(25),
  }),
]);
export type ForEach = z.infer<typeof ForEach>;

/**
 * Looks something up in one of DecayHarness's sources, with no agent: what it
 * finds goes into DOSSIER.md, the conversation and the source library, for
 * the agents after it. Outcomes: found, empty, error.
 */
export const LookupStage = z.object({
  type: z.literal("lookup"),
  ...StageBase,
  source: z.enum(SOURCE_CATALOG.map((s) => s.id) as [string, ...string[]]),
  /** q, lat, lon, radius, from, to, limit and the source's own; ${subject.name}, ${subject.address}, ${subject.kind}, ${run.title}, ${region}, ${region.city}, ${region.state} and pipeline vars are filled in. */
  args: z.record(z.string(), z.union([z.string(), z.number(), z.boolean()])).default({}),
  /** subject: once per subject of the run (several for a group); run: once. */
  each: z.enum(["subject", "run"]).default("subject"),
  /**
   * Run once per value of a run variable (`search_terms`), the value as
   * `${term}` (or `as`). Results found by several values are listed once.
   */
  for_each: ForEach.optional(),
  /** Write what it finds into the article (fields, timelines, sources, photographs), not just the dossier. */
  save: LookupSave.optional(),
  /**
   * Set run variables from what it found: `${title}` and `${data.…}` are the
   * best result's, `${all.title}`, `${all.data.…}` every result's (a list).
   */
  vars: VarsBlock.optional(),
  /**
   * What goes into the conversation: summary (a line; the results go to the
   * Research tab and DOSSIER.md) or full (the results themselves, for agents
   * that read the conversation). Default: full when the pipeline has agents.
   */
  report: z.enum(["summary", "full"]).optional(),
});

/**
 * Fills in page details with no agent: fields, timelines and tags from
 * templates, and with `place`, the streets it fronts and the district it is
 * in. Outcomes: done (changed something), unchanged, error.
 */
export const FillStage = z.object({
  type: z.literal("fill"),
  ...StageBase,
  ...FillShape,
  /** With a Decaynet site: link the streets it fronts (located_on) and the district it is in (located_in), from PLACE.md. */
  place: z.boolean().default(false),
  /** subject: each subject's page; run: the first page only. */
  each: z.enum(["subject", "run"]).default("subject"),
});

/**
 * Sets run variables, with no agent: build lists of names, addresses and
 * search terms from what earlier stages found, for later stages to use as
 * ${name} or to run once per value (for_each). Outcomes: done; empty when
 * `if_empty` names a variable that has no values afterwards; error.
 */
export const VarsStage = z.object({
  type: z.literal("vars"),
  ...StageBase,
  set: VarsBlock,
  /** subject: for each subject (their own values, in a run of several); run: once. */
  each: z.enum(["subject", "run"]).default("subject"),
  /** Route `empty` when this variable has no values afterwards (for the first subject). */
  if_empty: z.string().regex(VAR_NAME).optional(),
  /**
   * Route `new` when this variable gained values in this visit (for the first
   * subject): go round again with what was found (an address range that
   * turned up in a listing), with max_visits to stop.
   */
  if_new: z.string().regex(VAR_NAME).optional(),
});

/** An outcome a branch routes to: lowercase, digits and _. */
export const CASE_NAME = /^[a-z][a-z0-9_]*$/;

/**
 * Routes by what something is, with no agent: a person, an organization or a
 * building get different research. `value` is a template (by default the
 * subject's kind, else its page's, else what its name looks like); the first
 * case listing that value (case ignored; `/pattern/` for a pattern) is the
 * outcome, and `other` when none does.
 */
export const BranchStage = z.object({
  type: z.literal("branch"),
  ...StageBase,
  value: z.string().default("${subject.kind|page.kind|subject.shape}"),
  cases: z
    .record(z.string().regex(CASE_NAME, "a case's name is lowercase letters, digits and _"), z.union([z.string(), z.array(z.string())]).transform((v) => (Array.isArray(v) ? v : [v])))
    .refine((c) => Object.keys(c).length > 0, "a branch needs at least one case")
    .refine((c) => !("other" in c) && !("error" in c) && !("exhausted" in c), "other, error and exhausted are taken"),
});

export const RESEARCH_STEPS = ["surveys", "parcels", "wikidata", "directories", "newspapers", "archives", "maps", "aerials", "photos"] as const;

/**
 * Researches a subject with no agent, in one step: works out whether it is a
 * person, an organization or a building, then searches everything that
 * kind of subject calls for (the surveys and the parcels, every printed form
 * of its name and each address of a range in your directories, the
 * newspapers, the archives, the maps, aerials and photographs). Inside a loop
 * over the subjects it researches the current one; otherwise each in turn.
 * What it found goes to the Research tab and RESEARCH.md, a checklist of it
 * to the conversation. Outcomes: done, error (nothing could be searched).
 */
export const ResearchStage = z.object({
  type: z.literal("research"),
  ...StageBase,
  /** auto: the subject's kind, else its page's, else what its name looks like. */
  kind: z.enum(["auto", "person", "organization", "building"]).default("auto"),
  /** Steps to leave out. */
  skip: z.array(z.enum(RESEARCH_STEPS)).default([]),
  /** Write what the surveys, the parcel, Wikidata and the photographs say about it into the page (fields you edited are left alone). */
  save: z.boolean().default(true),
  /** Search newspapers in this state (Chronicling America). */
  state: z.string().default("Indiana"),
  /** subject: each subject (the loop's current one); run: the first. */
  each: z.enum(["subject", "run"]).default("subject"),
});

/**
 * Asks a person, and waits: a question with a box to type into (saved to a
 * variable), a list to tick (the ticked values saved to a variable), and a
 * button for each way on. Like a gate, with answers. A search box:
 *   prompt: What are you looking for?
 *   input: { var: query, default: "${query}", required: true }
 *   choices: { search: Search, done: Finish }
 */
export const AskStage = z.object({
  type: z.literal("ask"),
  ...StageBase,
  /** The question (a template: `${names}`…). */
  prompt: z.string().default("Continue?"),
  /** A box to type into; its lines (or the whole text) become a variable. */
  input: z
    .object({
      var: z.string().regex(VAR_NAME, "a variable name is letters, digits and _"),
      label: z.string().optional(),
      placeholder: z.string().optional(),
      /** What's in the box to start with (a template: `${query}` puts the last answer back). */
      default: z.string().optional(),
      /** lines: each non-empty line a value; whole: the text as one value. */
      split: z.enum(["lines", "whole"]).default("lines"),
      required: z.boolean().default(false),
    })
    .strict()
    .optional(),
  /** A list to tick: several can be chosen. */
  pick: z
    .object({
      var: z.string().regex(VAR_NAME, "a variable name is letters, digits and _"),
      /** The values offered (a template giving a list: `${search_terms}`, or a list). */
      from: z.union([z.string(), z.array(z.string())]),
      label: z.string().optional(),
      /** Ticked to start with: all (default) or none. */
      ticked: z.enum(["all", "none"]).default("all"),
      /** At least this many ticked to go on. */
      min: z.number().int().nonnegative().default(0),
    })
    .strict()
    .optional(),
  /** A button for each way on: outcome → its label. Without, one button and the outcome `answered`. */
  choices: z
    .record(z.string().regex(CASE_NAME, "a choice's name is lowercase letters, digits and _"), z.string())
    .refine((c) => Object.keys(c).length > 0, "give at least one choice, or leave choices out")
    .refine((c) => !("exhausted" in c) && !("error" in c), "exhausted and error are taken")
    .optional(),
});

/**
 * Writes a skeleton article from the page's details, with no agent: a lead,
 * the lifespan, the condition timeline, other names, facts and links, each
 * sentence cited. Outcomes: written, unchanged, error.
 */
export const ComposeStage = z.object({
  type: z.literal("compose"),
  ...StageBase,
  /** Markdown with ${lead}, ${lifespan}, ${names}, ${addresses}, ${history}, ${details}, ${connections} and any variable. */
  template: z.string().optional(),
  /** Also write the one-line summary when it's empty. */
  summary: z.boolean().default(true),
  /** empty: only an empty article; composed: also one this stage wrote before and nobody changed since; always. */
  overwrite: z.enum(["empty", "composed", "always"]).default("composed"),
  /** The article's status when it has none (default stub). */
  status: z.string().default("stub"),
  each: z.enum(["subject", "run"]).default("subject"),
});

export const EndStage = z.object({
  type: z.literal("end"),
  title: z.string().optional(),
  description: z.string().optional(),
  status: z.enum(["success", "failure"]).default("success"),
});

export const Stage = z.discriminatedUnion("type", [AgentStage, CommandStage, CheckStage, GateStage, AskStage, LoopStage, LookupStage, FillStage, VarsStage, BranchStage, ResearchStage, ComposeStage, EndStage]);
export type Stage = z.infer<typeof Stage>;
export type AgentStage = z.infer<typeof AgentStage>;
export type CommandStage = z.infer<typeof CommandStage>;
export type CheckStage = z.infer<typeof CheckStage>;
export type GateStage = z.infer<typeof GateStage>;
export type LoopStage = z.infer<typeof LoopStage>;
export type LookupStage = z.infer<typeof LookupStage>;
export type FillStage = z.infer<typeof FillStage>;
export type VarsStage = z.infer<typeof VarsStage>;
export type BranchStage = z.infer<typeof BranchStage>;
export type ResearchStage = z.infer<typeof ResearchStage>;
export type AskStage = z.infer<typeof AskStage>;
export type ComposeStage = z.infer<typeof ComposeStage>;
export type EndStage = z.infer<typeof EndStage>;
export type StageType = Stage["type"];

export const Pipeline = z.object({
  name: z.string().min(1),
  description: z.string().optional(),
  /** First stage. Defaults to the first stage listed. */
  start: stageId.optional(),
  article: z
    .object({
      /**
       * Where run folders go (one per article: bundle.json, images.md). Relative
       * paths resolve against the pipeline file. Default: <data>/articles.
       */
      dir: z.string().optional(),
      /** Snapshot the bundle as a revision after each worker submission. */
      revisions: z.boolean().default(true),
      /**
       * Work out where the subject is (its footprint, or its address) and, with a
       * Decaynet site, what was around it: written to PLACE.md and given to agents.
       */
      place: z.boolean().default(true),
    })
    .prefault({}),
  /**
   * House rules every agent reads on its first turn: markdown files (relative
   * to the pipeline file, or DecayHarness's guides/ folder) or inline text.
   */
  guides: z.array(z.string().min(1)).default([]),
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
      /** Optional: stop after this many stage executions. No limit unless set: max_visits, loop limits and max_cost_usd bound runaway cycles. */
      max_steps: z.number().int().positive().optional(),
      /** With max_steps: steps added for each subject past the first. */
      steps_per_subject: z.number().int().nonnegative().optional(),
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
    case "check":
      return ["pass", "fail", ...UNIVERSAL_OUTCOMES];
    case "gate":
      return ["pass", "fail", "exhausted"];
    case "loop":
      return ["next", "done", ...UNIVERSAL_OUTCOMES];
    case "lookup":
      return ["found", "empty", ...UNIVERSAL_OUTCOMES];
    case "fill":
      return ["done", "unchanged", ...UNIVERSAL_OUTCOMES];
    case "vars":
      return ["done", ...(stage.if_empty ? ["empty"] : []), ...(stage.if_new ? ["new"] : []), ...UNIVERSAL_OUTCOMES];
    case "branch":
      return [...Object.keys(stage.cases), "other", ...UNIVERSAL_OUTCOMES];
    case "ask":
      return [...(stage.choices ? Object.keys(stage.choices) : ["answered"]), "exhausted"];
    case "compose":
      return ["written", "unchanged", ...UNIVERSAL_OUTCOMES];
    case "research":
      return ["done", ...UNIVERSAL_OUTCOMES];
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
