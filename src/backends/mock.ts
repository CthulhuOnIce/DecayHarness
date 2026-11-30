/**
 * A scripted stand-in for OpenCode. Workers write a file and submit;
 * reviewers fail their first look and pass after that. Used for tests,
 * demos and developing the UI without spending tokens.
 */
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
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

  constructor(private opts: { delayMs?: number; script?: MockScript; models?: ModelOption[] } = {}) {}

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
  async attachTools() {}
  async detachTools() {}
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

/** Reviewers whose prompt marks them as reviewers fail once, then pass. */
export function defaultScript(delayMs: number): MockScript {
  const mergers = new Map<string, string[]>();
  return async (t) => {
    if (t.text.startsWith("# Gauntlet · merge conflict")) return mockResolveConflicts(t, delayMs);
    // Only the worker merges; reviewers of a merge task see the same issue.
    if (t.text.includes("<!-- gauntlet:merge-task -->") && !/call the `gauntlet_(verdict|plan|answer)` tool/.test(t.text)) {
      mergers.set(t.sessionId, [...t.text.matchAll(/^\d+\. `([^`]+)`/gm)].map((m) => m[1]!));
    }
    if (mergers.has(t.sessionId)) return mockMerge(t, mergers.get(t.sessionId)!, delayMs);
    const reviewer = /call the `gauntlet_verdict` tool|call `gauntlet_verdict`/.test(t.text);
    const planner = /call the `gauntlet_plan` tool|call `gauntlet_plan`/.test(t.text);
    const researcher = /call the `gauntlet_answer` tool|call `gauntlet_answer`/.test(t.text);
    const stream = async (text: string) => {
      for (const word of text.split(/(?<= )/)) {
        t.hooks.delta({ runId: t.runId, stage: t.stage, sessionId: t.sessionId, kind: "text", text: word });
        if (delayMs) await sleep(delayMs / 40);
      }
      t.hooks.activity({ runId: t.runId, stage: t.stage, sessionId: t.sessionId, kind: "text", body: text });
    };
    const tool = (name: string, input: Record<string, unknown>, output: string) =>
      t.hooks.activity({ runId: t.runId, stage: t.stage, sessionId: t.sessionId, kind: "tool", title: name, body: output, data: { input } });

    if (delayMs) await sleep(delayMs);
    // A loop's briefing agent: instructions for the current item, per stage.
    if (/call the `gauntlet_brief` tool|call `gauntlet_brief`/.test(t.text) || t.text.includes("You are the briefing agent")) {
      const keys = [...(/\(keys: ([^)]*)\)/.exec(t.text)?.[1] ?? "").matchAll(/`([a-z][a-z0-9_-]*)`/g)].map((m) => m[1]!);
      const item = /^## Item (\d+) of (\d+)[^\n]*\n\n> ([^\n]*)/m.exec(t.text);
      await stream(`Briefing item ${item?.[1] ?? "?"}: ${item?.[3] ?? ""}`);
      const result = await t.hooks.tool(t.runId, "gauntlet_brief", {
        summary: `Instructions for item ${item?.[1]}.`,
        briefs: Object.fromEntries(keys.map((k) => [k, `For "${item?.[3]}": ${k.includes("review") ? "check" : "build"} only this item (briefed by the agent, turn ${t.turn}).`])),
      });
      tool("gauntlet_brief", {}, result);
      t.hooks.session({ sessionId: t.sessionId, runId: t.runId, stage: t.stage, costUsd: 0.002 * t.turn, tokens: 400 * t.turn });
      return { lastText: "Briefed." };
    }
    if (researcher) {
      await stream("Looking through the code and its history for the answer.");
      tool("grep", { pattern: "timeout" }, "src/config.ts:12: export const TIMEOUT_MS = 30_000;");
      if (delayMs) await sleep(delayMs);
      const result = await t.hooks.tool(t.runId, "gauntlet_answer", {
        summary: "The timeout is 30 seconds, set in src/config.ts.",
        answer:
          "**30 seconds.** `TIMEOUT_MS` in `src/config.ts` is `30_000` and every client reads it from there.\n\n" +
          "It was raised from 10s in the commit that added retries. Nothing overrides it at runtime.",
        sources: ["src/config.ts:12", "git log -S TIMEOUT_MS"],
        confidence: "high",
      });
      tool("gauntlet_answer", {}, result);
      t.hooks.session({ sessionId: t.sessionId, runId: t.runId, stage: t.stage, costUsd: 0.003 * t.turn, tokens: 700 * t.turn });
      return { lastText: "Answer posted." };
    }
    if (planner) {
      await stream(`Reading the issue and mapping the code before planning (look ${t.stageTurn}).`);
      tool("grep", { pattern: "deliver" }, "src/webhooks.ts: 4 matches");
      if (delayMs) await sleep(delayMs);
      const result = await t.hooks.tool(t.runId, "gauntlet_plan", {
        summary: t.stageTurn > 1 ? "Revised plan addressing the reviewers' concerns." : "Implement the change behind a small, tested module.",
        plan: `## Approach\n\nAdd the behaviour in a focused module and cover it with tests${t.stageTurn > 1 ? ", now also handling the empty case the reviewers raised" : ""}.\n\n## Risks\n\n- Existing callers rely on the current behaviour.\n\n## Verification\n\n- Unit tests for the new paths\n- Full test suite stays green`,
        steps: ((): unknown[] => {
          const steps = ["Write failing tests for the new behaviour", "Implement the module", "Wire it into the callers", "Update the README"];
          // When the prompt offers per-step instructions, write them for the stages it names.
          const offer = /A step can also be an object[^\n]*?for these stages: ([^.]*)\./.exec(t.text)?.[1];
          if (!offer) return steps;
          const keys = [...offer.matchAll(/`([a-z][a-z0-9_-]*)`/g)].map((m) => m[1]!);
          return steps.map((step) => ({ step, briefs: Object.fromEntries(keys.map((k) => [k, `${k.includes("review") ? "Check" : "Do"} "${step}" (from the plan).`])) }));
        })(),
        // Brief every stage the prompt lists as briefable.
        briefs: Object.fromEntries(
          [...(/\(briefs\)[^\n]*|keyed by stage id \(([^)]*)\)/.exec(t.text)?.[1] ?? "").matchAll(/`([a-z][a-z0-9_-]*)`/g)].map((m) => [
            m[1],
            `Focus for ${m[1]}: keep to the plan's steps and call out anything that deviates.`,
          ]),
        ),
      });
      tool("gauntlet_plan", {}, result);
      t.hooks.session({ sessionId: t.sessionId, runId: t.runId, stage: t.stage, costUsd: 0.008 * t.turn, tokens: 900 * t.turn });
      return { lastText: "Plan posted." };
    }
    // A worker whose issue ends a line with "?" asks the human before starting.
    if (!reviewer && t.turn === 1 && /## The issue[\s\S]*\?\s*$/m.test(t.text) && t.text.includes("gauntlet_ask")) {
      await stream("The issue leaves an important choice open, so I'm asking before I start.");
      const result = await t.hooks.tool(t.runId, "gauntlet_ask", {
        question: "Should failed attempts be retried immediately, or only after a backoff delay?",
        context: "The issue does not say. Immediate retries are simpler; backoff is kinder to the receiving server.",
        options: ["Exponential backoff", "Immediate retry", "Make it configurable"],
      });
      tool("gauntlet_ask", {}, result);
      return { lastText: "Waiting for the human's answer." };
    }
    // Inside a loop: "## Current item: 2 of 5" and the item quoted below it.
    const item = /^## Current item: (\d+) of (\d+)[^\n]*\n\n[^\n]*\n\n> ([^\n]*)/m.exec(t.text);
    if (!reviewer) {
      await stream(item ? `Working on item ${item[1]} of ${item[2]}: ${item[3]}` : `Working on round ${t.stageTurn}. Reading the issue and the PR log first.`);
      tool("read", { path: "README.md" }, "(file contents)");
      if (t.stageTurn === 1 && t.turn === 1) {
        // Spawn a pretend sub-agent so the UI has something to show.
        const sub = `${t.sessionId}_explore`;
        t.hooks.session({ sessionId: sub, runId: t.runId, stage: t.stage, parentId: t.sessionId, title: "explore: find call sites", state: "busy" });
        t.hooks.activity({ runId: t.runId, stage: t.stage, sessionId: sub, kind: "tool", title: "grep", body: "3 matches", data: { input: { pattern: "TODO" } } });
        t.hooks.session({ sessionId: sub, runId: t.runId, stage: t.stage, state: "done", costUsd: 0.002 });
      }
      mkdirSync(t.directory, { recursive: true });
      const file = join(t.directory, `${t.stage}.md`);
      appendFileSync(file, item ? `- item ${item[1]}: ${item[3]}\n` : `- ${t.stage} round ${t.stageTurn}\n`);
      tool("edit", { path: `${t.stage}.md` }, "1 line added");
      if (delayMs) await sleep(delayMs);
      const result = await t.hooks.tool(t.runId, "gauntlet_submit", {
        summary: item
          ? `Item ${item[1]}: ${item[3]}${t.turn > 1 ? " (addressed the review)" : ""}.`
          : `Round ${t.stageTurn}: updated \`${t.stage}.md\`${t.stageTurn > 1 ? " and addressed the reviewers' findings" : ""}.`,
      });
      tool("gauntlet_submit", {}, result);
      t.hooks.session({ sessionId: t.sessionId, runId: t.runId, stage: t.stage, costUsd: 0.01 * t.turn, tokens: 1200 * t.turn });
      return { lastText: "Done. Submitted for review." };
    }

    await stream(`Reviewing the diff adversarially (look ${t.stageTurn}).`);
    tool("read", { path: "diff" }, "(diff)");
    if (delayMs) await sleep(delayMs);
    // Loop reviewers fail each item's first look (their session is per item); others fail once.
    const pass = item ? t.turn > 1 : t.stageTurn > 1;
    const fixTodos = /`todos`: when you send the work back/.test(t.text);
    const result = await t.hooks.tool(t.runId, "gauntlet_verdict", pass
      ? { verdict: "pass", summary: "The previous findings are fixed and I could not find new problems." }
      : {
          verdict: "fail",
          summary: "The change does not handle the empty case.",
          findings: [
            { severity: "major", file: `${t.stage}.md`, line: 1, issue: "Empty input is not handled.", suggestion: "Add a guard and a test." },
            { severity: "nit", issue: "Wording in the summary is vague." },
          ],
          ...(fixTodos ? { todos: ["Handle empty input in the parser", "Add a regression test for empty input"] } : {}),
        });
    tool("gauntlet_verdict", {}, result);
    t.hooks.session({ sessionId: t.sessionId, runId: t.runId, stage: t.stage, costUsd: 0.005 * t.turn, tokens: 800 * t.turn });
    return { lastText: pass ? "Verdict: pass." : "Verdict: fail. See findings." };
  };
}

/** Mock merge agent: keep both sides of every conflict (ours, then theirs) and stage the files. */
export async function mockResolveConflicts(t: MockTurn, delayMs = 0): Promise<Partial<TurnResult>> {
  const run = (args: string[]) => {
    const p = Bun.spawnSync(["git", ...args], { cwd: t.directory });
    return new TextDecoder().decode(p.stdout);
  };
  const files = run(["diff", "--name-only", "--diff-filter=U"]).split("\n").filter(Boolean);
  t.hooks.activity({ runId: t.runId, stage: t.stage, sessionId: t.sessionId, kind: "text", body: `Resolving ${files.length} conflicted file(s) by keeping both sides.` });
  if (delayMs) await new Promise((r) => setTimeout(r, delayMs));
  for (const f of files) {
    const path = join(t.directory, f);
    const text = readFileSync(path, "utf8");
    const resolved = text.replace(/^<{7}[^\n]*\n([\s\S]*?)^={7}\n([\s\S]*?)^>{7}[^\n]*\n/gm, (_m, ours: string, theirs: string) => ours + theirs);
    writeFileSync(path, resolved);
    run(["add", "--", f]);
    t.hooks.activity({ runId: t.runId, stage: t.stage, sessionId: t.sessionId, kind: "tool", title: "edit", body: "kept both sides", data: { input: { path: f } } });
  }
  t.hooks.session({ sessionId: t.sessionId, runId: t.runId, stage: t.stage, costUsd: 0.004 * t.turn, tokens: 900 * t.turn });
  return { lastText: files.map((f) => `- ${f}: kept both changes, ours first.`).join("\n") };
}

/** Mock merger for merge tasks: merge each branch in order, keeping both sides of any conflict. */
export async function mockMerge(t: MockTurn, branches: string[], delayMs = 0): Promise<Partial<TurnResult>> {
  const g = (args: string[]) => {
    const p = Bun.spawnSync(["git", "-c", "user.name=Gauntlet mock", "-c", "user.email=mock@localhost", ...args], { cwd: t.directory });
    return { code: p.exitCode, out: new TextDecoder().decode(p.stdout) };
  };
  const notes: string[] = [];
  for (const b of branches) {
    if (g(["merge-base", "--is-ancestor", b, "HEAD"]).code === 0) {
      notes.push(`- \`${b}\`: already merged`);
      continue;
    }
    t.hooks.activity({ runId: t.runId, stage: t.stage, sessionId: t.sessionId, kind: "tool", title: "shell", body: `git merge --no-ff ${b}`, data: { input: { command: `git merge --no-ff ${b}` } } });
    if (g(["merge", "--no-ff", "--no-edit", b]).code === 0) {
      notes.push(`- \`${b}\`: merged cleanly`);
      continue;
    }
    const files = g(["diff", "--name-only", "--diff-filter=U"]).out.split("\n").filter(Boolean);
    for (const f of files) {
      const path = join(t.directory, f);
      const text = readFileSync(path, "utf8");
      writeFileSync(path, text.replace(/^<{7}[^\n]*\n([\s\S]*?)^={7}\n([\s\S]*?)^>{7}[^\n]*\n/gm, (_m, ours: string, theirs: string) => ours + theirs));
      g(["add", "--", f]);
    }
    g(["commit", "--no-edit"]);
    notes.push(`- \`${b}\`: merged; resolved conflicts in ${files.map((f) => `\`${f}\``).join(", ")} by keeping both sides`);
    if (delayMs) await new Promise((r) => setTimeout(r, delayMs / 2));
  }
  const result = await t.hooks.tool(t.runId, "gauntlet_submit", { summary: `Merged ${branches.length} branch(es):\n\n${notes.join("\n")}` });
  t.hooks.activity({ runId: t.runId, stage: t.stage, sessionId: t.sessionId, kind: "tool", title: "gauntlet_submit", body: result });
  t.hooks.session({ sessionId: t.sessionId, runId: t.runId, stage: t.stage, costUsd: 0.006 * t.turn, tokens: 1000 * t.turn });
  return { lastText: "All branches merged." };
}
