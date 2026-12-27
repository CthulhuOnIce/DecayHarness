/** What DecayHarness tells each agent. Kept in one place so the contract is easy to audit. */
import { loopBody, loopBriefStages, orderedStages } from "../core/graph";
import type { AgentStage, LoopStage, Pipeline, Stage } from "../core/schema";
import { expandVars, stageOutcomes, stagePermissions } from "../core/schema";
import type { Finding, LogEntry, LoopItem, Run, Visit } from "../core/types";
import { BUNDLE_FILE, DOSSIER_FILE, FORMAT_FILE, IMAGES_FILE, VOCAB_FILE, truncateMiddle } from "./article";
import { outline } from "../core/jsonpath";
import { SOURCE_CATALOG, sourceInfo } from "../core/lookups";

export const TOOL_NAMES = {
  submit: "decay_submit",
  verdict: "decay_verdict",
  plan: "decay_plan",
  answer: "decay_answer",
  ask: "decay_ask",
  log: "decay_log",
  brief: "decay_brief",
  check: "decay_check",
  vocabulary: "decay_vocabulary",
  search: "decay_search",
  page: "decay_page",
  nearby: "decay_nearby",
  sources: "decay_sources",
  source: "decay_source",
  fetch: "decay_fetch",
  lookup: "decay_lookup",
  read: "decay_read",
  edit: "decay_edit",
  write: "decay_write",
} as const;

/** The tool that ends a stage for this role. */
export function finishTool(s: AgentStage): string {
  return { worker: TOOL_NAMES.submit, planner: TOOL_NAMES.plan, researcher: TOOL_NAMES.answer, reviewer: TOOL_NAMES.verdict }[s.role];
}

const MAX_PLAN = 30_000;

const MAX_BUNDLE = 60_000;
const MAX_IMAGES = 12_000;
const MAX_ENTRY = 8_000;
const MAX_GUIDE = 40_000;

export interface PromptInput {
  pipeline: Pipeline;
  run: Run;
  stageId: string;
  stage: AgentStage;
  /** First time this session sees the run (new or fresh session). */
  firstTurn: boolean;
  visit: number;
  /** Log entries the agent has not been shown yet. */
  log: LogEntry[];
  /** The article folder and its files now (when the stage includes "bundle"). */
  article?: { dir: string; bundle: string; images: string; exists: boolean } | null;
  /** The pipeline's house rules (first turn). */
  guides?: { title: string; text: string }[];
  /** How a bundle is written (first turn). */
  format?: string;
  /** The Decaynet site agents can search, if one is configured. */
  site?: string;
  /** PLACE.md: where the subject is and what's around it (first turn). */
  place?: string;
  /** Library sources handed to this run (first turn). */
  sourcePack?: string;
  /** Guidance for the kinds of page the article is about (first turn). */
  kinds?: string;
  /** The run's current plan (latest plan entry), if any. */
  plan?: LogEntry | null;
  /** Every stage execution so far (planners see the run's history). */
  history?: Visit[];
  /** The loop this stage runs inside, with the item being worked on. */
  loop?: { id: string; title: string; prompt?: string; mode: LoopStage["item_briefs"]; items: LoopItem[]; current: LoopItem };
  /** What changed in the bundle since this stage last saw it (instead of the whole bundle). */
  changes?: { text: string; since: "turn" | "review"; findings?: Finding[] };
  /** What the no-AI research found (RESEARCH.md), to start from (first turn). */
  research?: string;
}

/**
 * Between the part of a first message that's the same for every run of a stage
 * (its role, how to finish, the format, the guides) and the part about this run.
 * Providers that cache prompts cache up to here, so a batch pays for it once.
 */
export const CACHE_BREAK = "\n\n<!-- The part above is the same for every article; what follows is about this one. -->\n\n";

/** Bundles longer than this reach planners and researchers as an outline. */
const OUTLINE_OVER = 6_000;

/**
 * Stages a planner may write per-step instructions for: the briefed stages of
 * loops fed by its plan (item_briefs plan or agent), within its own briefs_for.
 */
export function stepBriefable(p: Pipeline, plannerId: string): string[] {
  const planner = p.stages[plannerId];
  const limit = planner?.type === "agent" ? planner.briefs_for : undefined;
  const out = new Set<string>();
  for (const [id, s] of Object.entries(p.stages)) {
    // "agent" loops take the plan's instructions too; their briefing agent only fills the gaps.
    if (s.type !== "loop" || s.items !== "plan" || s.item_briefs === "none") continue;
    for (const b of loopBriefStages(p, id)) if (!limit || limit.includes(b)) out.add(b);
  }
  return orderedStages(p).filter((id) => out.has(id));
}

/** Loops that run their items from the plan: what the planner's steps feed. */
function planLoops(p: Pipeline): { id: string; body: string[] }[] {
  return Object.entries(p.stages)
    .filter(([, s]) => s.type === "loop" && s.items === "plan")
    .map(([id]) => ({ id, body: loopBody(p, id) }));
}

/** Loops this stage can send work back to from outside: its feedback becomes fix items there. */
function fixLoops(p: Pipeline, stageId: string): string[] {
  const s = p.stages[stageId];
  if (!s || s.type === "end") return [];
  return [...new Set(Object.values(s.on))].filter((t) => p.stages[t]?.type === "loop" && !loopBody(p, t).includes(stageId));
}

function itemSection(l: NonNullable<PromptInput["loop"]>, role: AgentStage["role"], stageId: string): string {
  const it = l.current;
  const total = l.items.length;
  const done = l.items.filter((i) => i.status === "done");
  const later = l.items.filter((i) => i.status === "pending");
  const line = (i: LoopItem) => `${i.n}. ${firstLine(i.text)}${i.source === "fix" ? " _(fix)_" : ""}`;
  const focus =
    role === "reviewer"
      ? "Review the work for **this item only** (and anything it broke). Earlier items were already reviewed; later items are not expected to be done yet, so don't fail the work for missing them."
      : role === "worker"
        ? "Do **this item only**, completely, then submit. Don't start later items: each one gets its own turn and its own review."
        : "Work on this item only.";
  return [
    `## Current item: ${it.n} of ${total}${it.source === "fix" ? " (a fix sent back by a later review)" : ""}`,
    `You are inside **${l.title}**, which works through its items one at a time. ${focus}`,
    `> ${it.text.trim().replace(/\n/g, "\n> ")}`,
    it.briefs?.[stageId] ? `### Your instructions for this item${it.briefsBy === "agent" ? " (from the briefing agent)" : " (from the plan)"}\n\n${it.briefs[stageId]!.trim()}` : "",
    // In agent mode the loop's prompt is for the briefing agent, not for us.
    l.prompt && l.mode !== "agent" ? l.prompt.trim() : "",
    done.length ? `Done so far:\n${done.map(line).join("\n")}` : "",
    later.length ? `Still to come (not now):\n${later.map(line).join("\n")}` : "",
  ]
    .filter(Boolean)
    .join("\n\n");
}

const ROLE_JOB: Record<AgentStage["role"], string> = {
  worker: "You research and write the article (a place, an organization, a person, an event, a document: whatever the subject is): you edit the bundle and the images file.",
  reviewer: "You check the article adversarially against its sources and the rules. You don't edit it.",
  planner: "You plan the research and the article for the agents after you. You don't write it.",
  researcher: "You research a question and answer it with sources. You don't edit the article.",
};

export function composePrompt(i: PromptInput): string {
  const vars = {
    ...i.pipeline.vars,
    // Run variables (vars stages): a list's values joined with "; ".
    ...Object.fromEntries(Object.entries(i.run.meta?.vars?.[""] ?? {}).map(([k, v]) => [k, v.join("; ")])),
    run_id: i.run.id,
    stage: i.stageId,
    visit: String(i.visit),
    workspace: i.run.workspace,
    ...(i.loop ? { item: i.loop.current.text, item_n: String(i.loop.current.n), items_total: String(i.loop.items.length) } : {}),
  };
  const parts: string[] = [];
  const name = i.stage.title ?? i.stageId;

  if (i.firstTurn) {
    // The same for every run of this stage (cached by providers that cache prompts) ...
    parts.push(
      `# DecayHarness · ${i.pipeline.name} · ${name}`,
      `You are the **${name}** stage (${i.stage.role}) of a pipeline that writes one wiki article: a page for **Decaynet**, a time-machine map and regional history wiki. ${ROLE_JOB[i.stage.role]} ` +
        "The work is tracked as a conversation: every submission, revision, check, verdict and comment is posted there, and other agents will scrutinise what you post.",
      [
        "## The article folder",
        `- \`${BUNDLE_FILE}\`: the article, as a Decaynet page bundle (JSON). This is the deliverable: Decaynet imports it as it is.`,
        `- \`${IMAGES_FILE}\`: the article's images, as remote URLs with source, date and description.`,
        `- \`${FORMAT_FILE}\`: how a bundle is written. \`${VOCAB_FILE}\`: the site's ids for kinds, conditions, link types and facts.`,
        `- \`${DOSSIER_FILE}\` (when there is one): what lookups found for this article. \`RESEARCH.md\` (when there is one): what the no-AI research found, by subject. Candidates, to check and cite.`,
        `Read any of them with \`${TOOL_NAMES.read}\`. There is no code here and nothing to build: the work is research and writing.`,
      ].join("\n"),
      protocol(i.stage, briefable(i.pipeline, i.stageId), i.pipeline, i.stageId, i.site),
    );
    if (i.format && (i.stage.role === "worker" || i.stage.role === "reviewer")) parts.push(`## Reference: the bundle format\n\n${i.format.replace(/^# .*\n+/, "").trim()}`);
    for (const g of i.guides ?? []) parts.push(`## Guide: ${g.title}\n\n${truncateMiddle(g.text.trim(), MAX_GUIDE)}`);
    if (i.stage.role === "planner") parts.push(describePipeline(i.pipeline, i.stageId));
    // ... then this article.
    parts.push(
      `${CACHE_BREAK.trim()}\n\n# This article: ${i.run.title}\n\nThe article folder is \`${i.run.workspace}\` (your working directory).`,
      `## Your instructions\n\n${expandVars(i.stage.prompt, vars).trim()}`,
    );
    if (i.stage.include.includes("brief")) parts.push(`## The subject\n\n**${i.run.title}**\n\n${i.run.issue.trim() || "_(No brief beyond the title.)_"}`);
    if (i.kinds && i.stage.role !== "researcher") parts.push(`## Writing this kind of page\n\n${i.kinds.trim()}`);
    if (i.place) parts.push(`## Where the subject is (PLACE.md)\n\n${i.place.replace(/^# .*\n+/, "").trim()}`);
    if (i.research)
      parts.push(
        `## What the research already found (RESEARCH.md)\n\nDecayHarness searched the directories, newspapers, archives, maps and aerials for the subject before you started. Start from this; don't search again for what's here. ` +
          `Results someone marked as a wrong match are left out.\n\n${i.research.trim()}`,
      );
    if (i.sourcePack)
      parts.push(
        `## Sources handed to this article\n\nThese are in the library already (with their saved text where shown): start from them. Read one with \`${TOOL_NAMES.source}\` (its id).\n\n${i.sourcePack}`,
      );
  } else {
    parts.push(`# Round ${i.visit} · ${name}`, "The pipeline has come back to you. Here is what happened since your last turn.");
  }
  if (i.loop) parts.push(itemSection(i.loop, i.stage.role, i.stageId));

  // The current plan: always on a first turn, and again whenever it changed.
  const planIsNew = !!i.plan && i.log.some((e) => e.id === i.plan!.id);
  if (i.plan && i.stage.include.includes("plan") && i.stage.role !== "planner" && (i.firstTurn || planIsNew)) {
    const by = i.plan.author;
    parts.push(
      `## ${planIsNew && !i.firstTurn ? "New plan" : "Current plan"} (by ${by})\n\n` +
        `Follow this plan unless you find a concrete reason not to; if you deviate, say why.\n\n` +
        truncateMiddle(i.plan.body.trim(), MAX_PLAN),
    );
    const brief = (i.plan.data?.briefs as Record<string, string> | undefined)?.[i.stageId];
    if (brief) parts.push(`## Your brief from the planner\n\n${brief.trim()}`);
  }

  if (i.stage.role === "planner" && i.history?.some((v) => v.outcome)) parts.push(describeHistory(i.pipeline, i.history));

  if (i.stage.include.includes("log")) {
    const entries = i.log.filter((e) => e.kind !== "issue" && !(e.kind === "plan" && i.stage.role !== "planner" && i.stage.include.includes("plan")));
    if (entries.length) parts.push(`## Conversation${i.firstTurn ? "" : " (new entries)"}\n\n${entries.map(formatEntry).join("\n\n---\n\n")}`);
  }

  if (i.stage.include.includes("bundle") && i.article) {
    const a = i.article;
    const readMore = `Read any part with \`${TOOL_NAMES.read}\` (a \`path\` such as \`pages[0].conditions\`, or \`outline: true\`).`;
    if (!a.exists) parts.push(`## The article now\n\nThere is no \`${BUNDLE_FILE}\` in the folder yet.`);
    else if (i.changes) {
      const head = i.changes.since === "turn" ? "## The article: what changed since your last turn" : "## The article: what changed since the last review";
      const earlier = i.changes.findings?.length ? `\n\n### What the last review found\n\n${formatFindings(i.changes.findings)}` : "";
      parts.push(`${head}\n\n${i.changes.text.trim() || "Nothing changed."}${earlier}\n\n${readMore}`);
    } else if ((i.stage.role === "planner" || i.stage.role === "researcher") && a.bundle.length > OUTLINE_OVER) {
      let outlined = "";
      try {
        outlined = outline(JSON.parse(a.bundle));
      } catch {}
      parts.push(`## The article now: \`${BUNDLE_FILE}\` (outline, ${a.bundle.length.toLocaleString("en-US")} characters)\n\n${outlined ? "```\n" + outlined + "\n```" : "_(Not valid JSON yet.)_"}\n\n${readMore}`);
    } else
      parts.push(
        `## The article now: \`${BUNDLE_FILE}\`\n\n` +
          (i.stage.role === "worker" ? "Edit the file itself; this copy is for reference.\n\n" : "") +
          "```json\n" +
          truncateMiddle(a.bundle.trim(), MAX_BUNDLE) +
          "\n```\n\n" +
          `### \`${IMAGES_FILE}\`\n\n` +
          (a.images.trim() ? "```markdown\n" + truncateMiddle(a.images.trim(), MAX_IMAGES) + "\n```" : "_No images yet._"),
      );
  }

  if (!i.firstTurn) parts.push(reminder(i.stage));
  return parts.join("\n\n");
}

/** Agent stages a planner may brief: every agent stage except itself, within its briefs_for. */
export function briefable(p: Pipeline, plannerId: string): string[] {
  const planner = p.stages[plannerId];
  const limit = planner?.type === "agent" ? planner.briefs_for : undefined;
  return orderedStages(p).filter((id) => id !== plannerId && p.stages[id]?.type === "agent" && (!limit || limit.includes(id)));
}

function roleLabel(s: Stage): string {
  if (s.type === "agent") {
    const perm = stagePermissions(s);
    return `${s.role} agent, ${perm === "full" ? "full access" : perm === "read_only" ? "read-only" : Array.isArray(perm) ? "custom permissions" : perm.replace("_", " ")}`;
  }
  if (s.type === "loop") return `loop over ${s.items === "plan" ? "the plan's steps" : `${s.items.length} fixed items`}, one at a time`;
  if (s.type === "check") return "built-in bundle check (vocabulary, citations, dates, research rules)";
  if (s.type === "lookup") return `lookup in ${sourceInfo(s.source)?.title ?? s.source} (no agent)${s.for_each ? `, once per value of \`${s.for_each.var}\`` : ""}: its results go into ${DOSSIER_FILE} and the conversation${s.save ? ", and are written into the article" : ""}`;
  if (s.type === "fill") return "fills in page details from templates (no agent)";
  if (s.type === "vars") return `sets run variables (${Object.keys(s.set).join(", ")}) (no agent)`;
  if (s.type === "compose") return "writes a skeleton article from the page's details (no agent)";
  if (s.type === "research") return `researches ${s.kind === "auto" ? "each subject as a person, an organization or a building" : `each subject as a ${s.kind}`} (no agent): its results go into the Research tab and RESEARCH.md`;
  if (s.type === "branch") return `routes by ${s.value} (${Object.keys(s.cases).join(", ")} or other)`;
  if (s.type === "ask") return `asks a person${s.input ? ` (their answer in \`${s.input.var}\`)` : ""}${s.choices ? `, who chooses ${Object.values(s.choices).join(" / ")}` : ""}`;
  return s.type === "gate" ? "human approval gate" : s.type === "command" ? "command" : `end: run ${s.status === "success" ? "succeeds" : "fails"}`;
}

/** What a planner is planning for: every stage, its job and how outcomes route. */
export function describePipeline(p: Pipeline, plannerId: string): string {
  const order = orderedStages(p);
  const name = (id: string) => p.stages[id]?.title ?? id;
  const lines: string[] = [
    "## The pipeline you are planning for",
    "Stages run one at a time and each outcome routes the work to the next stage. Your plan (and your briefs) are given to every agent below, " +
      "so write it for them: the writer researches and writes the article from it, reviewers check the article against it, and checks send work back when they fail.",
    `Happy path: ${order.filter((id) => p.stages[id]!.type !== "end" || id === order.at(-1)).map((id) => (id === plannerId ? `**${id} (you)**` : id)).join(" → ")}`,
  ];
  for (const id of order) {
    const s = p.stages[id]!;
    const head = `### \`${id}\` · ${name(id)}${id === plannerId ? " (you)" : ""}\n_${roleLabel(s)}${"max_visits" in s && s.max_visits ? `, at most ${s.max_visits} visits${s.reset_on_exhausted ? " (the count starts over after it's exhausted)" : ""}` : ""}_`;
    const body: string[] = [head];
    if (s.type === "agent" && id !== plannerId) body.push(`Instructions: ${clip(expandVars(s.prompt, p.vars).replace(/\s+/g, " ").trim(), 500)}`);
    if (s.type === "command") body.push(`Runs: \`${Array.isArray(s.run) ? s.run.join(" ") : s.run}\` — exit ${s.pass_codes.join("/")} passes`);
    if (s.type === "check") body.push(`Checks the bundle; fails on ${s.fail_on} findings or worse${Object.keys(s.rules).length ? `. Rules: ${Object.entries(s.rules).map(([k, v]) => `${k}=${JSON.stringify(v)}`).join(", ")}` : ""}`);
    if (s.type === "gate" && s.prompt) body.push(`Asks the human: ${clip(s.prompt, 200)}`);
    if (s.type === "loop") {
      const b = loopBody(p, id);
      body.push(
        `For each item it runs ${b.length ? b.map((x) => `\`${x}\``).join(" → ") : "(nothing yet)"}; when they hand back, the item is done and the next one starts. ` +
          `"done" routes on once every item is done. Work sent back here from a later stage comes with fix items.`,
      );
    }
    if (s.type !== "end") {
      const routes = stageOutcomes(s)
        .filter((o) => s.on[o])
        .map((o) => `${o} → ${s.on[o]}`);
      if (routes.length) body.push(`Routes: ${routes.join(", ")}`);
    }
    lines.push(body.join("\n"));
  }
  return lines.join("\n\n");
}

/** Planners see how the run has gone so far when they are asked to re-plan. */
export function describeHistory(p: Pipeline, visits: Visit[]): string {
  const done = visits.filter((v) => v.outcome);
  const recent = done.slice(-40);
  const rows = recent.map((v, i) => `${done.length - recent.length + i + 1}. \`${v.stage}\` (${p.stages[v.stage]?.title ?? v.stage}) round ${v.n} → **${v.outcome}**`);
  const counts = new Map<string, number>();
  for (const v of done) counts.set(v.stage, (counts.get(v.stage) ?? 0) + 1);
  const loops = [...counts].filter(([, n]) => n > 1).map(([id, n]) => `${id} ×${n}`);
  return [
    "## Execution so far",
    rows.join("\n") || "Nothing has run yet.",
    loops.length ? `Stages that have looped: ${loops.join(", ")}. If the same check keeps failing, change the plan so the work can pass it.` : "",
  ]
    .filter(Boolean)
    .join("\n\n");
}

function clip(s: string, n: number): string {
  return s.length > n ? s.slice(0, n - 1) + "…" : s;
}

function protocol(s: AgentStage, briefIds: string[] = [], p?: Pipeline, stageId?: string, site?: string): string {
  const parts: string[] = ["## How to finish"];
  const loops = p ? planLoops(p) : [];
  const fix = p && stageId ? fixLoops(p, stageId) : [];
  const hasCheck = !!p && Object.values(p.stages).some((x) => x.type === "check");
  if (s.role === "worker") {
    parts.push(
      [
        `Write the article in \`${BUNDLE_FILE}\` (and its images in \`${IMAGES_FILE}\`): \`${TOOL_NAMES.write}\` writes a file whole (the first draft), \`${TOOL_NAMES.edit}\` changes one part of the bundle by path (cheaper than rewriting it), \`${TOOL_NAMES.read}\` reads a part back. Research first: read the sources, then write the structured data (lifespan, names, conditions, facts, links), then the prose that explains it, citing every factual sentence.`,
        `Call \`${TOOL_NAMES.check}\` whenever you like: it runs ${hasCheck ? "the pipeline's own checks" : "the built-in checks"} on the files as they are and lists what to fix. \`${TOOL_NAMES.vocabulary}\` lists the site's ids.`,
        `When the article is complete, call \`${TOOL_NAMES.submit}\` with a \`summary\` of what you wrote, what each source established, and what you couldn't verify ` +
          "(it's posted to the conversation, and the bundle is saved as a revision). Do not stop without calling it: going idle without submitting means you are not done. " +
          "A bundle that isn't valid JSON is refused.",
      ].join("\n\n"),
    );
  } else if (s.role === "planner") {
    parts.push(
      [
        `You are the planner. Do not write the article. Find out what is known about the subject and where the evidence is, then call the \`${TOOL_NAMES.plan}\` tool with:`,
        "- `plan`: the plan in markdown: what the subject really is (a place: its name against its address; a person or organization: which one, by dates and addresses; an event: when and where), the sources to read and what each should settle, the open questions, and the article's outline",
        "- `steps`: an ordered list of short, concrete steps",
        "- `summary`: one or two sentences for the conversation",
        `- \`briefs\` (optional): instructions for individual stages, keyed by stage id${briefIds.length ? ` (${briefIds.map((b) => `\`${b}\``).join(", ")})` : ""}. ` +
          "Each agent sees the shared plan plus its own brief: tell the writer where to look and what to establish first, and tell each reviewer exactly what to verify.",
        "Every later stage works from your plan, so make it specific and checkable, and fit it to the pipeline above.",
        ...(loops.length
          ? [
              `Your \`steps\` are the work items of ${loops.map((x) => `\`${x.id}\``).join(", ")}: each step is done on its own by ${loops[0]!.body.join(" → ") || "its stages"} ` +
                "before the next one starts. So make every step a self-contained, reviewable increment (one research pass, one section), in the order it should be done, " +
                "and put the detail each step needs in the step itself. When you re-plan, list only the steps still to do.",
            ]
          : []),
        ...(p && stageId && stepBriefable(p, stageId).length
          ? [
              `A step can also be an object \`{ "step": "...", "briefs": { "<stage id>": "..." } }\`: \`briefs\` are instructions for that step only, ` +
                `for these stages: ${stepBriefable(p, stageId).map((b) => `\`${b}\``).join(", ")}. When that step runs, each of those agents gets its own instructions for it, ` +
                "so it doesn't have to work out from scratch what this step needs (you've done the research). Write them for every step if you can.",
            ]
          : []),
        ...(s.max_plan_steps ? [`Write at most ${s.max_plan_steps} steps.`] : []),
      ].join("\n"),
    );
  } else if (s.role === "researcher") {
    parts.push(
      [
        `You are a researcher. Do not change the article: your only job is to answer the question in your instructions (and the subject's brief) as well and as truthfully as you can. ` +
          `Search the library, then the web, archives, digitised newspapers, maps and directories, then call the \`${TOOL_NAMES.answer}\` tool with:`,
        "- `answer`: the answer in markdown. Lead with the direct answer, then the evidence and reasoning. Say what you could not verify.",
        "- `sources`: where the answer comes from: URLs, with titles and dates",
        "- `confidence`: `high`, `medium` or `low`",
        "- `summary`: one sentence for the conversation",
        "The answer is posted to the run's conversation, and later stages will read it.",
      ].join("\n"),
    );
  } else {
    parts.push(
      [
        `You are a reviewer. Do not modify any files. Check the article, then call the \`${TOOL_NAMES.verdict}\` tool with:`,
        `- \`verdict\`: one of ${s.verdicts.map((v) => `\`${v}\``).join(", ")}`,
        "- `summary`: your reasoning, posted to the conversation",
        `- \`findings\`: concrete problems (severity blocker/major/minor/nit, \`file\` (${BUNDLE_FILE} or ${IMAGES_FILE}), \`path\` in the bundle such as \`pages[0].conditions[2]\`, issue, suggestion). Required when you do not pass.`,
        ...(fix.length
          ? [
              `- \`todos\`: when you send the work back to ${fix.map((x) => `\`${x}\``).join(", ")}, an ordered list of fix steps. ` +
                "Each becomes an item the writer does on its own, with its own review, so make each one a concrete, self-contained fix.",
            ]
          : []),
        "Be adversarial and specific: open the cited sources and check that they say what the article claims. A claim with no source, the wrong subject " +
          "(a building confused with its tenant, two people or organizations of the same name merged), a date taken from metadata instead of history, or a timeline that doesn't end at the subject's real fate are failures. Unverifiable or vague findings waste a round.",
        `\`${TOOL_NAMES.check}\` runs the built-in checks if you want them.`,
      ].join("\n"),
    );
  }
  parts.push(
    `**Search the library before the web.** \`${TOOL_NAMES.sources}\` searches every source earlier articles used, and every source preloaded for this work, ` +
      `with their saved text: what's there doesn't need finding again. \`${TOOL_NAMES.source}\` reads one. \`${TOOL_NAMES.fetch}\` reads a web page through the shared cache ` +
      "and keeps it in the library for the next article, so prefer it for pages you'll cite. " +
      `\`${TOOL_NAMES.lookup}\` queries DecayHarness's own sources directly (dated aerial photos of the footprint, Street View dates, photographs, newspapers, Wikipedia, Wikidata, historic surveys, parcel records): ` +
      "use it before searching the web for any of these, and don't fight a website for something a lookup gives you. " +
      `Its \`source\` is one of: ${SOURCE_CATALOG.map((s) => s.id).join(", ")} (several at once: a list; "list" describes them).`,
  );
  if (site)
    parts.push(
      `The Decaynet site is ${site} (read-only). \`${TOOL_NAMES.search}\` finds its existing pages by any name they've had (link to them by slug; don't make a duplicate), ` +
        `\`${TOOL_NAMES.page}\` reads one as a bundle, and \`${TOOL_NAMES.nearby}\` shows what its map has around the subject (or any \`lon\`/\`lat\`) in a given \`year\`.`,
    );
  if (s.ask_human) parts.push(askHelp(s));
  parts.push(`Call \`${TOOL_NAMES.log}\` at any time to read the whole conversation.`);
  return parts.join("\n\n");
}

function askHelp(s: AgentStage): string {
  return (
    `If you are blocked on a decision only a human can make (which of two subjects the page is about, whether to correct the page's name, access to a paywalled archive), ` +
    `call \`${TOOL_NAMES.ask}\` with a clear \`question\`, the \`context\` needed to answer it, and suggested \`options\` if there are obvious choices. ` +
    `Then end your turn: the run pauses, the question is posted to the conversation, and the human's answer arrives as your next message. ` +
    `Do not ask about anything you can find out yourself. You can ask at most ${s.max_questions} questions per round.`
  );
}

function reminder(s: AgentStage): string {
  if (s.role === "worker") return `Address the feedback above in ${BUNDLE_FILE} / ${IMAGES_FILE}, then call \`${TOOL_NAMES.submit}\` again.`;
  if (s.role === "planner")
    return `Revise the plan (and the briefs) to address what happened above, then call \`${TOOL_NAMES.plan}\` again with the complete new plan.`;
  if (s.role === "researcher") return `Answer again in light of what happened above, then call \`${TOOL_NAMES.answer}\` with the complete updated answer.`;
  return `Review the article as it is now and call \`${TOOL_NAMES.verdict}\` (${s.verdicts.join(" / ")}).`;
}

export function nudge(s: AgentStage, attempt: number, max: number, reconnected = false): string {
  const tool = finishTool(s);
  const what =
    s.role === "worker"
      ? `If the article is complete, call \`${tool}\` now with your summary. Otherwise keep working on ${BUNDLE_FILE}.`
      : s.role === "planner"
        ? `When the plan is ready, call \`${tool}\` with the plan and its steps.`
        : s.role === "researcher"
          ? `When you can answer, call \`${tool}\` with the answer, its sources and your confidence. If you cannot find out, answer with what you found and confidence low.`
          : `Finish your review and call \`${tool}\` with one of: ${s.verdicts.join(", ")}.`;
  const ask = s.ask_human ? ` If you are stuck on a decision only the human can make, call \`${TOOL_NAMES.ask}\` instead.` : "";
  const back = reconnected ? ` Your DecayHarness tools (\`decay_…\`) had dropped and are reconnected now, so \`${tool}\` is available again.` : "";
  return `You went idle without calling \`${tool}\` (reminder ${attempt} of ${max}).${back} ${what}${ask}`;
}

/** The message that resumes an agent after the human answered its questions. */
export function answersPrompt(qa: { question: string; answer: string }[]): string {
  const body = qa.map((x) => `**Q:** ${x.question.trim()}\n\n**A:** ${x.answer.trim()}`).join("\n\n---\n\n");
  return `## The human answered${qa.length > 1 ? " your questions" : ""}\n\n${body}\n\nContinue your work with this guidance.`;
}

export function formatEntry(e: LogEntry): string {
  const head = `**${e.author}** · ${e.kind}${e.outcome ? ` · **${e.outcome.toUpperCase()}**` : ""}`;
  let body = e.body.trim();
  const briefs = Object.entries((e.data?.briefs as Record<string, string> | undefined) ?? {});
  if (briefs.length) body += "\n\n## Briefs\n\n" + briefs.map(([id, b]) => `- **${id}**: ${b}`).join("\n");
  const findings = (e.data?.findings as Finding[] | undefined) ?? [];
  if (findings.length) body += "\n\n" + formatFindings(findings);
  return `${head}\n\n${truncateMiddle(body, MAX_ENTRY)}`;
}

export function formatFindings(findings: Finding[]): string {
  return findings
    .map((f, i) => {
      const where = f.path ? ` \`${f.path}\`` : f.file ? ` \`${f.file}${f.line ? `:${f.line}` : ""}\`` : "";
      return `${i + 1}. [${f.severity}]${where} ${f.issue}${f.suggestion ? `\n   Suggestion: ${f.suggestion}` : ""}`;
    })
    .join("\n");
}

function firstLine(s: string): string {
  const l = s.trim().split("\n")[0] ?? "";
  return l.length > 160 ? l.slice(0, 159) + "…" : l;
}

export interface BriefingInput {
  pipeline: Pipeline;
  run: Run;
  loopId: string;
  loop: LoopStage;
  firstTurn: boolean;
  items: LoopItem[];
  item: LoopItem;
  /** Stages to write instructions for. */
  stages: string[];
  plan?: LogEntry | null;
  /** What happened since the briefing agent's last turn. */
  log: LogEntry[];
}

/** The loop's briefing agent: writes each item's instructions for each body stage. */
export function briefingPrompt(i: BriefingInput): string {
  const p = i.pipeline;
  const name = i.loop.title ?? i.loopId;
  const parts: string[] = [];
  if (i.firstTurn) {
    const body = loopBody(p, i.loopId);
    parts.push(
      `# DecayHarness · ${p.name} · ${name} (briefing)`,
      `You are the briefing agent of **${name}**, a loop that works through its items one at a time with ${body.map((b) => `\`${b}\``).join(" → ")}. ` +
        "Before each item starts, you write each of the stages below its instructions for that item. You don't do the work and you don't change the article.",
      i.loop.prompt ? `## Your instructions\n\n${i.loop.prompt.trim()}` : "",
      `## The stages you brief\n\n${i.stages
        .map((id) => {
          const s = p.stages[id];
          return `- \`${id}\` (${s?.title ?? id}${s?.type === "agent" ? `, ${s.role}` : ""})${s?.type === "agent" ? `: ${clip(expandVars(s.prompt, p.vars).replace(/\s+/g, " ").trim(), 300)}` : ""}`;
        })
        .join("\n")}`,
      `## The subject\n\n**${i.run.title}**\n\n${i.run.issue.trim()}`,
      i.plan
        ? `## The plan (by ${i.plan.author})\n\nThe planner already did the groundwork. Work from its plan; only research yourself what this item needs that the plan doesn't say.\n\n${truncateMiddle(i.plan.body.trim(), MAX_PLAN)}`
        : "",
      [
        "## How to finish",
        `For each item, call \`${TOOL_NAMES.brief}\` with \`briefs\`: an object with one entry per stage, keyed by stage id, holding that stage's instructions for this item ` +
          "(what to find out, write or check for this item specifically, what to watch out for, what's out of scope until a later item). Then end your turn.",
        `Keys: ${i.stages.map((s) => `\`${s}\``).join(", ")}`,
      ].join("\n\n"),
    );
  } else if (i.log.length) {
    parts.push(`## Since your last briefing\n\n${i.log.map(formatEntry).join("\n\n---\n\n")}`);
  }
  const line = (x: LoopItem) => `${x.n}. ${firstLine(x.text)}${x.source === "fix" ? " _(fix)_" : ""}`;
  const done = i.items.filter((x) => x.status === "done");
  const later = i.items.filter((x) => x.status === "pending");
  parts.push(
    `## Item ${i.item.n} of ${i.items.length}${i.item.source === "fix" ? " (a fix sent back by a later review)" : ""}\n\n> ${i.item.text.trim().replace(/\n/g, "\n> ")}`,
    done.length ? `Done so far:\n${done.map(line).join("\n")}` : "",
    later.length ? `Still to come:\n${later.map(line).join("\n")}` : "",
    `Write the instructions for this item now and call \`${TOOL_NAMES.brief}\` (keys: ${i.stages.map((s) => `\`${s}\``).join(", ")}).`,
  );
  return parts.filter(Boolean).join("\n\n");
}
