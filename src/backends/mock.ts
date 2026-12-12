/**
 * A scripted stand-in for OpenCode. Writers write a cited bundle and submit;
 * reviewers fail their first look and pass after that. Used for tests,
 * demos and developing the UI without spending tokens.
 */
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { type McpControl, type ToolState, ToolAttachments } from "./tools";
import { join } from "node:path";
import type { ModelOption } from "../core/types";
import type { AgentBackend, BackendHooks, SessionSpec, TurnResult } from "./types";

/** Made-up models so the picker has something to show in mock mode. */
export const MOCK_MODELS: ModelOption[] = [
  { ref: "mock/fast-1", providerID: "mock", providerName: "Mock", id: "fast-1", name: "Mock Fast 1", costIn: 0.1, costOut: 0.4, context: 128_000, variants: [], enabled: true, status: "active", tools: true },
  { ref: "mock/smart-2", providerID: "mock", providerName: "Mock", id: "smart-2", name: "Mock Smart 2", costIn: 3, costOut: 15, context: 400_000, variants: ["low", "high"], enabled: true, status: "active", tools: true },
  { ref: "mock-cloud/flash-1017", providerID: "mock-cloud", providerName: "Mock Cloud", id: "flash-1017", name: "Mock Flash v4.1 (1017)", costIn: 0.05, costOut: 0.2, context: 1_000_000, variants: [], enabled: true, status: "active", tools: true },
];

export interface MockTurn {
  runId: string;
  stage: string;
  sessionId: string;
  directory: string;
  text: string;
  /** 1-based count of turns this session has taken. */
  turn: number;
  /** How many times this stage has been prompted across all its sessions. */
  stageTurn: number;
  hooks: BackendHooks;
}

export type MockScript = (t: MockTurn) => Promise<Partial<TurnResult> | void>;

export class MockBackend implements AgentBackend {
  readonly name = "mock";
  private hooks!: BackendHooks;
  private sessions = new Map<string, SessionSpec & { turns: number }>();
  private stageTurns = new Map<string, number>();
  private n = 0;
  private inflight = new Map<string, AbortController>();

  /** A stand-in for the agent service's MCP servers: which folders have the tools, and where each folder is to it. */
  readonly mcp = new FakeMcp();
  private tooling = new ToolAttachments(this.mcp);

  constructor(private opts: { delayMs?: number; script?: MockScript; models?: ModelOption[] } = {}) {}

  /** Tests: drop a folder's tools, as the service shutting it down or losing the connection would. */
  dropTools(directory: string, how: "missing" | "failed" = "missing", tell = false) {
    this.mcp.drop(directory, how);
    if (tell) this.hooks.toolsDropped?.({ directory }, how === "missing" ? "the agent service shut the folder's workspace down" : "the tools' connection changed");
  }

  async connect(hooks: BackendHooks) {
    this.hooks = hooks;
  }

  async close() {}

  async createSession(spec: SessionSpec): Promise<string> {
    const id = `mock_${spec.stage}_${++this.n}`;
    this.sessions.set(id, { ...spec, turns: 0 });
    return id;
  }

  async turn(sessionId: string, text: string, signal: AbortSignal): Promise<TurnResult> {
    const s = this.sessions.get(sessionId);
    if (!s) return { ok: false, error: "unknown session", lastText: "" };
    s.turns++;
    const key = `${s.runId}/${s.stage}`;
    const stageTurn = (this.stageTurns.get(key) ?? 0) + 1;
    this.stageTurns.set(key, stageTurn);
    const t: MockTurn = { runId: s.runId, stage: s.stage, sessionId, directory: s.directory, text, turn: s.turns, stageTurn, hooks: this.hooks };
    const ctl = new AbortController();
    this.inflight.set(sessionId, ctl);
    const both = AbortSignal.any([signal, ctl.signal]);
    try {
      const res = await abortable((this.opts.script ?? defaultScript(this.opts.delayMs ?? 0))(t), both);
      return { ok: true, lastText: "", ...(res ?? {}) };
    } catch (err) {
      if (both.aborted) return { ok: false, error: "interrupted", lastText: "" };
      return { ok: false, error: (err as Error).message, lastText: "" };
    } finally {
      this.inflight.delete(sessionId);
    }
  }

  async interrupt(sessionId: string) {
    this.inflight.get(sessionId)?.abort();
  }
  attachTools(directory: string, url: string) {
    return this.tooling.attach(directory, url);
  }
  detachTools(directory: string) {
    return this.tooling.detach(directory);
  }
  ensureTools(directory: string, url: string) {
    return this.tooling.ensure(directory, url);
  }
  async replyPermission() {}

  async listModels() {
    return { models: this.opts.models ?? MOCK_MODELS, opencodeDefault: "mock/smart-2" };
  }
}

function abortable<T>(p: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(new Error("aborted"));
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(new Error("aborted"));
    signal.addEventListener("abort", onAbort, { once: true });
    p.then(resolve, reject).finally(() => signal.removeEventListener("abort", onAbort));
  });
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Reviewers fail once, then pass; writers write a plausible cited bundle (missing a second source domain the first time). */
export function defaultScript(delayMs: number): MockScript {
  return async (t) => {
    const has = (tool: string) => new RegExp(`call the \`${tool}\` tool|call \`${tool}\``).test(t.text);
    const reviewer = has("decay_verdict");
    const planner = has("decay_plan");
    const researcher = has("decay_answer");
    const stream = async (text: string) => {
      for (const word of text.split(/(?<= )/)) {
        t.hooks.delta({ runId: t.runId, stage: t.stage, sessionId: t.sessionId, kind: "text", text: word });
        if (delayMs) await sleep(delayMs / 40);
      }
      t.hooks.activity({ runId: t.runId, stage: t.stage, sessionId: t.sessionId, kind: "text", body: text });
    };
    const tool = (name: string, input: Record<string, unknown>, output: string) =>
      t.hooks.activity({ runId: t.runId, stage: t.stage, sessionId: t.sessionId, kind: "tool", title: name, body: output, data: { input } });
    const cost = (usd: number, tokens: number) => t.hooks.session({ sessionId: t.sessionId, runId: t.runId, stage: t.stage, costUsd: usd * t.turn, tokens: tokens * t.turn });

    if (delayMs) await sleep(delayMs);
    // A loop's briefing agent: instructions for the current item, per stage.
    if (has("decay_brief") || t.text.includes("You are the briefing agent")) {
      const keys = [...(/\(keys: ([^)]*)\)/.exec(t.text)?.[1] ?? "").matchAll(/`([a-z][a-z0-9_-]*)`/g)].map((m) => m[1]!);
      const item = /^## Item (\d+) of (\d+)[^\n]*\n\n> ([^\n]*)/m.exec(t.text);
      await stream(`Briefing item ${item?.[1] ?? "?"}: ${item?.[3] ?? ""}`);
      const result = await t.hooks.tool(t.runId, "decay_brief", {
        summary: `Instructions for item ${item?.[1]}.`,
        briefs: Object.fromEntries(keys.map((k) => [k, `For "${item?.[3]}": ${k.includes("review") ? "check" : "research and write"} only this item (briefed by the agent, turn ${t.turn}).`])),
      });
      tool("decay_brief", {}, result);
      cost(0.002, 400);
      return { lastText: "Briefed." };
    }
    if (researcher) {
      await stream("Searching newspapers and directories for the answer.");
      tool("webfetch", { url: "https://example.org/directory-1925" }, "(directory page)");
      if (delayMs) await sleep(delayMs);
      const result = await t.hooks.tool(t.runId, "decay_answer", {
        summary: "The building opened in 1925 and was demolished in 1990.",
        answer: "**It opened in 1925.** The 1925 city directory lists it at the address, and a 1990 newspaper report describes its demolition.\n\nNo directory between 1972 and 1990 lists an occupant.",
        sources: ["https://example.org/directory-1925 (Polk's City Directory, 1925)", "https://news.example.com/1990/demolition (1990)"],
        confidence: "medium",
      });
      tool("decay_answer", {}, result);
      cost(0.003, 700);
      return { lastText: "Answer posted." };
    }
    if (planner) {
      await stream(`Reading the brief and the starting bundle before planning (look ${t.stageTurn}).`);
      if (delayMs) await sleep(delayMs);
      const offer = /A step can also be an object[^\n]*?for these stages: ([^.]*)\./.exec(t.text)?.[1];
      const keys = offer ? [...offer.matchAll(/`([a-z][a-z0-9_-]*)`/g)].map((m) => m[1]!) : [];
      const steps = ["Verify the subject against the address", "Read the city directories for its occupants", "Find newspaper coverage of its opening and its end", "Write the article"];
      const result = await t.hooks.tool(t.runId, "decay_plan", {
        summary: t.stageTurn > 1 ? "Revised plan addressing the reviewers' concerns." : "Verify the subject, read directories and newspapers, then write.",
        plan: `## What it is\n\nConfirm the name against the address first.\n\n## Sources\n\n- City directories for occupants by year\n- Newspapers for the opening and the end\n\n## Open questions\n\n1. When did it open?\n2. What happened to it after it closed?\n\n## Outline\n\nOpening · the building · decline · now`,
        steps: keys.length ? steps.map((step) => ({ step, briefs: Object.fromEntries(keys.map((k) => [k, `${k.includes("review") ? "Check" : "Do"} "${step}" (from the plan).`])) })) : steps,
        briefs: Object.fromEntries(
          [...(/keyed by stage id \(([^)]*)\)/.exec(t.text)?.[1] ?? "").matchAll(/`([a-z][a-z0-9_-]*)`/g)].map((m) => [
            m[1],
            m[1]!.includes("research") ? "Open questions: 1. When did it open? 2. What happened to it after it closed?" : `Focus for ${m[1]}: keep to the plan and cite every claim.`,
          ]),
        ),
      });
      tool("decay_plan", {}, result);
      cost(0.008, 900);
      return { lastText: "Plan posted." };
    }
    // A writer whose brief ends a line with "?" asks the human before starting.
    const brief = /## The subject\n([\s\S]*?)(?=\n## |$)/.exec(t.text)?.[1] ?? "";
    if (!reviewer && t.turn === 1 && /\?\s*$/m.test(brief) && t.text.includes("decay_ask")) {
      await stream("The brief leaves the subject ambiguous, so I'm asking before I start.");
      const result = await t.hooks.tool(t.runId, "decay_ask", {
        question: "Is the page about the building, or about the business that occupied it?",
        context: "The name is the business's, but the address and footprint are the building's.",
        options: ["The building", "The business", "Both, as two pages"],
      });
      tool("decay_ask", {}, result);
      return { lastText: "Waiting for the human's answer." };
    }
    const item = /^## Current item: (\d+) of (\d+)[^\n]*\n\n[^\n]*\n\n> ([^\n]*)/m.exec(t.text);
    if (!reviewer) {
      await stream(item ? `Working on item ${item[1]} of ${item[2]}: ${item[3]}` : `Round ${t.stageTurn}: researching, then writing the bundle.`);
      tool("webfetch", { url: "https://example.org/directory-1925" }, "(directory page)");
      if (t.stageTurn === 1 && t.turn === 1) {
        const sub = `${t.sessionId}_explore`;
        t.hooks.session({ sessionId: sub, runId: t.runId, stage: t.stage, parentId: t.sessionId, title: "search: newspapers", state: "busy" });
        t.hooks.activity({ runId: t.runId, stage: t.stage, sessionId: sub, kind: "tool", title: "websearch", body: "3 results", data: { input: { query: "opening 1925" } } });
        t.hooks.session({ sessionId: sub, runId: t.runId, stage: t.stage, state: "done", costUsd: 0.002 });
      }
      const only = item ? /\*\*(.+?)\*\*/.exec(item[3]!)?.[1] : undefined;
      writeMockArticle(t.directory, { round: t.stageTurn, only });
      tool("edit", { path: "bundle.json" }, "article written");
      if (delayMs) await sleep(delayMs);
      const result = await t.hooks.tool(t.runId, "decay_submit", {
        summary: item
          ? `Item ${item[1]}: ${item[3]}${t.turn > 1 ? " (addressed the review)" : ""}.`
          : `Round ${t.stageTurn}: wrote the article from the 1925 directory and the newspaper reports${t.stageTurn > 1 ? ", and addressed the findings" : ""}.`,
      });
      tool("decay_submit", {}, result);
      cost(0.01, 1200);
      return { lastText: "Done. Submitted for review." };
    }

    await stream(`Checking each citation against its source (look ${t.stageTurn}).`);
    tool("webfetch", { url: "https://news.example.com/1990/demolition" }, "(article)");
    if (delayMs) await sleep(delayMs);
    const pass = item ? t.turn > 1 : t.stageTurn > 1;
    const fixTodos = /`todos`: when you send the work back/.test(t.text);
    const result = await t.hooks.tool(
      t.runId,
      "decay_verdict",
      pass
        ? { verdict: "pass", summary: "Every claim I checked is supported by its source, and the timeline ends where the sources say." }
        : {
            verdict: "fail",
            summary: "The demolition date isn't supported by the source cited for it.",
            findings: [
              { severity: "major", file: "bundle.json", path: "pages[0].conditions[2]", issue: "The 1990 demolition is cited to the 1925 directory, which can't show it.", suggestion: "Cite the 1990 newspaper report." },
              { severity: "nit", issue: "The summary could name the street." },
            ],
            ...(fixTodos ? { todos: ["Cite the demolition to the newspaper report", "Name the street in the summary"] } : {}),
          },
    );
    tool("decay_verdict", {}, result);
    cost(0.005, 800);
    return { lastText: pass ? "Verdict: pass." : "Verdict: fail. See findings." };
  };
}

const PROSE = (name: string) =>
  [
    `**${name}** stood on the main commercial street of the city for most of the twentieth century. It first appears in the 1925 city directory, which lists it at its address with the name it kept for decades.[cite:polk-1925]`,
    `## Opening\n\nThe opening was reported in the local newspaper, which described a crowd at the doors on the first evening and named the builder and the first manager. The report gives the date as the spring of 1925, consistent with the directory, and notes that the building had been under construction for about a year before that.[cite:times-1925]`,
    `## The building\n\nThe building was three storeys of brick with a stone front, one of several of its kind built on the street in the 1920s. The directory lists shops on the ground floor and offices above, and the tenants changed every few years while the building itself stayed in use.[cite:polk-1925] Later directories show the same pattern through the 1950s, with a dry cleaner, a jeweler and an insurance agent among the longer-lasting tenants.[cite:polk-1925]`,
    `## Decline\n\nLike the rest of the street, the building lost its tenants in the 1960s and 1970s as shopping moved to the suburbs. By 1972 the directory lists no occupant at the address, and the building is not mentioned again until the report of its demolition.[cite:polk-1925] The exact date it closed is not documented; the directory gives only the year in which it is first missing.`,
    `## Demolition\n\nThe newspaper reported the demolition in 1990, as part of the city's clearance of vacant buildings along the street. The site has been an empty lot since then, and the parcel is now owned by the city.[cite:news-1990] No photograph of the demolition itself has been found, but earlier views of the street show the building's front.`,
    `## Note on the evidence\n\nThe opening year rests on the directory and the newspaper together; the closing is bracketed by the first directory that omits the building, so it is approximate.[cite:polk-1925]`,
  ].join("\n\n");

const PLACE = new Set(["building", "site", "space", "parcel", "district", "street", "infrastructure", "water", "landform"]);

const OTHER_PROSE = (name: string, kind: string) =>
  [
    `**${name}** first appears in the 1925 city directory, the earliest record of the ${kind} found so far.[cite:polk-1925]`,
    `## What the record shows\n\nThe local newspaper described it in the spring of 1925 and named the people involved; its account agrees with the directory on the date and the address, and adds the circumstances, which the directory does not record.[cite:times-1925] The directory entries of the following years give the same address and the same name, so the identification is consistent across the sources read.[cite:polk-1925]`,
    `## Later years\n\nLater directories carry the same entry through the 1950s and the 1960s, with small changes in the wording of the listing and, for a few years, a second address.[cite:polk-1925] By 1972 the entry is gone; the directory gives only the year in which it is first missing, so the end is approximate.[cite:polk-1925]`,
    `## The people and places around it\n\nThe same newspaper names the address it was tied to and the people who stood behind it in those first years, and the directory lists them at that address in the years that follow.[cite:times-1925] Read together, the two sources place it firmly on the street, among the shops, offices and halls that the directory records on the same block, and they show how closely its fortunes followed those of the street itself as the town grew and then emptied out.[cite:polk-1925]`,
    `## Afterwards\n\nA 1990 newspaper report on the clearance of the street mentions it in passing, as part of what had been there.[cite:news-1990] No other account of its later history has been found, and nothing here should be read as more precise than the directory years allow.`,
    `## Note on the evidence\n\nThe beginning rests on the directory and the newspaper together; the end is bracketed by the first directory that omits it. Both are approximate, and a fuller account would need the newspaper's own archive for the years in between, which has not been read.[cite:polk-1925]`,
  ].join("\n\n");

/** The mock writer's bundle: fills the subject pages (or one of them) with a cited article. */
export function writeMockArticle(dir: string, opts: { round: number; only?: string }) {
  mkdirSync(dir, { recursive: true });
  const file = join(dir, "bundle.json");
  let b: { sources?: Record<string, unknown>[]; pages: Record<string, any>[] } & Record<string, unknown>;
  try {
    b = JSON.parse(readFileSync(file, "utf8"));
  } catch {
    b = { decaynet_bundle: 1, sources: [], pages: [{ name: "Example Building", kind: "building" }] };
  }
  if (!Array.isArray(b.pages) || !b.pages.length) b.pages = [{ name: "Example Building", kind: "building" }];
  const sources = [
    { key: "polk-1925", title: "Polk's City Directory, 1925", kind: "directory", published: "1925", url: "https://example.org/directory-1925", notes: "Lists the building at its address." },
    { key: "times-1925", title: "New building opens on the main street", kind: "newspaper", publisher: "Example Times", published: "1925-04", url: "https://example.org/times-1925-04" },
  ];
  // The second domain only arrives in the second round: the check sends the first one back.
  if (opts.round > 1) sources.push({ key: "news-1990", title: "City clears vacant buildings", kind: "newspaper", publisher: "Example News", published: "1990", url: "https://news.example.com/1990/demolition" });
  const have = new Set((b.sources ?? []).map((s) => s.key));
  b.sources = [...(b.sources ?? []), ...sources.filter((s) => !have.has(s.key))];
  const prose = (name: string, kind: string) => (PLACE.has(kind) ? PROSE(name) : OTHER_PROSE(name, kind));
  const body = (name: string, kind: string) => (opts.round > 1 ? prose(name, kind) : prose(name, kind).replace(/\[cite:news-1990\]/g, "[cite:polk-1925]"));
  for (const p of b.pages) {
    if (opts.only && String(p.name).toLowerCase() !== opts.only.toLowerCase()) continue;
    const name = String(p.name ?? "Example Building");
    p.kind ??= "building";
    const kind = String(p.kind);
    const place = PLACE.has(kind);
    p.summary = place
      ? `${kind === "building" ? "Commercial building" : "Place"} that opened in 1925, stood vacant from the 1970s and was demolished in 1990.`
      : kind === "event"
        ? "Event of 1925 reported in the local newspaper."
        : kind === "person"
          ? "Resident listed in the city directories from 1925."
          : `${kind[0]!.toUpperCase()}${kind.slice(1)} listed in the city directories from 1925 to 1972.`;
    p.from = "1925";
    p.until = place ? "1990" : kind === "event" ? "1925" : kind === "person" ? undefined : "1972";
    if (p.until === undefined) delete p.until;
    p.article = { body: body(name, kind), status: "draft" };
    if (place)
      p.conditions = [
        { status: "active", from: "1925", until: "1972", source: "polk-1925" },
        { status: "vacant", from: "1972", until: "1990", confidence: "approximate", source: "polk-1925" },
        { status: "demolished", from: "1990", source: opts.round > 1 ? "news-1990" : "polk-1925" },
      ];
    p.names = [{ name, type: "official", from: "1925", source: "polk-1925" }];
    if (kind === "building") p.facts = [{ key: "floors", value: 3, source: "polk-1925" }];
    p.banners = ["researched-by-agent"];
  }
  writeFileSync(file, JSON.stringify(b, null, 2) + "\n");
  const images = join(dir, "images.md");
  writeFileSync(
    images,
    `## Image 1\n\n![${b.pages[0]!.name}, c. 1930](https://example.org/photos/front-1930.jpg)\n\n**Source URL**: https://example.org/record/front-1930\n**Taken Date**: c. 1930\n**Description**: Postcard view of the front from the street, Example Historical Society, no. 1234. Public domain.\n`,
  );
}

/** In-memory MCP registry: a folder's tools, keyed by where the service puts the folder (tests can map several folders to one place). */
export class FakeMcp implements McpControl {
  servers = new Map<string, { url: string; state: ToolState; error?: string }>();
  /** Every add: what a run's tools were registered with. */
  adds: { directory: string; url: string }[] = [];
  removes: string[] = [];
  where: (directory: string) => string = (d) => d;

  async add(directory: string, url: string) {
    this.adds.push({ directory, url });
    this.servers.set(this.where(directory), { url, state: "connected" });
  }
  async remove(directory: string) {
    this.removes.push(directory);
    this.servers.delete(this.where(directory));
  }
  async status(directory: string) {
    const s = this.servers.get(this.where(directory));
    return { resolved: this.where(directory), state: s?.state ?? ("missing" as ToolState), error: s?.error };
  }
  drop(directory: string, how: "missing" | "failed") {
    const at = this.where(directory);
    if (how === "missing") this.servers.delete(at);
    else this.servers.set(at, { url: this.servers.get(at)?.url ?? "", state: "failed", error: "fetch failed" });
  }
  /** Which run's URL a folder's tool calls would go to. */
  urlAt(directory: string) {
    return this.servers.get(this.where(directory))?.url;
  }
}
