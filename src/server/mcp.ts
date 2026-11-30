/**
 * Minimal MCP (streamable HTTP, JSON responses) exposing Gauntlet's tools.
 * Each run gets its own endpoint, /mcp/<runId>, registered with OpenCode for
 * the run's directory, so a tool call always knows which run it belongs to.
 * Only one stage of a run is active at a time, which identifies the caller.
 */
import { TOOL_NAMES } from "../engine/prompts";

export const SUPPORTED_PROTOCOLS = ["2026-07-28", "2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"];

const finding = {
  type: "object",
  properties: {
    severity: { type: "string", enum: ["blocker", "major", "minor", "nit"] },
    file: { type: "string", description: "Path relative to the repository root" },
    line: { type: "integer" },
    issue: { type: "string", description: "What is wrong and why it matters" },
    suggestion: { type: "string", description: "How to fix it" },
  },
  required: ["severity", "issue"],
} as const;

/** Tool names here are unprefixed; OpenCode exposes them as gauntlet_<name>. */
export const TOOLS = [
  {
    name: "submit",
    title: "Submit work for review",
    description: `Finish your stage: post your submission to the pull request log. Workers only. Call once, when the work is complete, then end your turn. (${TOOL_NAMES.submit})`,
    inputSchema: {
      type: "object",
      properties: { summary: { type: "string", description: "What you changed and why; how you verified it; anything reviewers should check" } },
      required: ["summary"],
    },
  },
  {
    name: "verdict",
    title: "Post a review verdict",
    description: `Finish your review: post a verdict to the pull request log. Reviewers only. Call once, then end your turn. (${TOOL_NAMES.verdict})`,
    inputSchema: {
      type: "object",
      properties: {
        verdict: { type: "string", description: "One of the verdicts your instructions list, e.g. pass or fail" },
        summary: { type: "string", description: "Your reasoning" },
        findings: { type: "array", items: finding, description: "Concrete problems. Required unless passing." },
        todos: {
          type: "array",
          items: { type: "string" },
          description: "Only when your instructions mention it: ordered fix steps for the work you send back; each is done and reviewed on its own.",
        },
      },
      required: ["verdict", "summary"],
    },
  },
  {
    name: "plan",
    title: "Publish the plan",
    description: `Finish planning: post the plan to the pull request log. Planners only. Every later stage works from it. Call once, then end your turn. (${TOOL_NAMES.plan})`,
    inputSchema: {
      type: "object",
      properties: {
        plan: { type: "string", description: "The plan in markdown: approach, files to change, risks, verification" },
        steps: {
          type: "array",
          items: {
            anyOf: [
              { type: "string" },
              {
                type: "object",
                properties: {
                  step: { type: "string" },
                  briefs: { type: "object", additionalProperties: { type: "string" }, description: "Instructions for this step only, keyed by stage id" },
                },
                required: ["step"],
              },
            ],
          },
          description: "Ordered, concrete implementation steps. Where your instructions allow it, a step can be { step, briefs } with per-stage instructions for that step.",
        },
        summary: { type: "string", description: "One or two sentences for the PR log" },
        briefs: {
          type: "object",
          additionalProperties: { type: "string" },
          description: "Optional instructions for individual later stages, keyed by stage id. Each agent sees the plan plus its own brief.",
        },
      },
      required: ["plan", "steps"],
    },
  },
  {
    name: "answer",
    title: "Post a research answer",
    description: `Finish researching: post your answer to the run's conversation. Researchers only. Call once, then end your turn. (${TOOL_NAMES.answer})`,
    inputSchema: {
      type: "object",
      properties: {
        answer: { type: "string", description: "The answer in markdown: direct answer first, then evidence and reasoning" },
        sources: { type: "array", items: { type: "string" }, description: "File paths, commands or URLs the answer is based on" },
        confidence: { type: "string", enum: ["high", "medium", "low"] },
        summary: { type: "string", description: "One sentence for the PR log" },
      },
      required: ["answer"],
    },
  },
  {
    name: "brief",
    title: "Brief an item's stages",
    description: `Finish briefing: post the instructions for the current item, one per stage. Loop briefing agents only. Call once per item, then end your turn. (${TOOL_NAMES.brief})`,
    inputSchema: {
      type: "object",
      properties: {
        briefs: { type: "object", additionalProperties: { type: "string" }, description: "Instructions for this item, keyed by stage id" },
        summary: { type: "string", description: "One sentence for the PR log" },
      },
      required: ["briefs"],
    },
  },
  {
    name: "ask",
    title: "Ask the human",
    description: `Pause and ask the human a question on the pull request, when you are blocked on a decision only they can make. After calling it, end your turn; the answer arrives as your next message. (${TOOL_NAMES.ask})`,
    inputSchema: {
      type: "object",
      properties: {
        question: { type: "string", description: "One clear question" },
        context: { type: "string", description: "What the human needs to know to answer it" },
        options: { type: "array", items: { type: "string" }, description: "Suggested answers, if there are obvious choices" },
      },
      required: ["question"],
    },
  },
  {
    name: "log",
    title: "Read the pull request log",
    description: `Read the full pull request log for this run: the issue, submissions, verdicts, command output and human comments. (${TOOL_NAMES.log})`,
    inputSchema: { type: "object", properties: {} },
    annotations: { readOnlyHint: true },
  },
];

type Json = Record<string, any>;

export async function handleMcp(
  body: unknown,
  call: (name: string, args: Record<string, unknown>) => Promise<string>,
  version: string,
): Promise<{ status: number; body?: unknown }> {
  if (Array.isArray(body)) {
    const out = (await Promise.all(body.map((m) => one(m, call, version)))).filter((r) => r !== undefined);
    return out.length ? { status: 200, body: out } : { status: 202 };
  }
  const r = await one(body, call, version);
  return r === undefined ? { status: 202 } : { status: 200, body: r };
}

async function one(msg: unknown, call: (name: string, args: Record<string, unknown>) => Promise<string>, version: string): Promise<Json | undefined> {
  if (!msg || typeof msg !== "object") return rpcError(null, -32600, "invalid request");
  const m = msg as Json;
  const id = m.id;
  const isNotification = id === undefined || id === null;
  const reply = (result: Json) => (isNotification ? undefined : { jsonrpc: "2.0", id, result });

  switch (m.method) {
    case "initialize": {
      const asked = m.params?.protocolVersion;
      return reply({
        protocolVersion: SUPPORTED_PROTOCOLS.includes(asked) ? asked : SUPPORTED_PROTOCOLS[0],
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: "gauntlet", title: "Gauntlet", version },
        instructions:
          "Gauntlet runs this pipeline. Finish your stage exactly once with submit (workers), verdict (reviewers), plan (planners) or answer (researchers). Use ask to pause for a human decision; log reads the PR log.",
      });
    }
    case "ping":
      return reply({});
    case "tools/list":
      return reply({ tools: TOOLS });
    case "tools/call": {
      const name = String(m.params?.name ?? "");
      if (!TOOLS.some((t) => t.name === name || `gauntlet_${t.name}` === name)) return rpcError(id, -32602, `unknown tool ${name}`);
      try {
        const text = await call(name, (m.params?.arguments ?? {}) as Record<string, unknown>);
        return reply({ content: [{ type: "text", text }], isError: false });
      } catch (err) {
        return reply({ content: [{ type: "text", text: (err as Error).message }], isError: true });
      }
    }
    default:
      if (typeof m.method === "string" && m.method.startsWith("notifications/")) return undefined;
      return isNotification ? undefined : rpcError(id, -32601, `method not found: ${m.method}`);
  }
}

function rpcError(id: unknown, code: number, message: string): Json {
  return { jsonrpc: "2.0", id: id ?? null, error: { code, message } };
}
