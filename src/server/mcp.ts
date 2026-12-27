/**
 * Minimal MCP (streamable HTTP, JSON responses) exposing DecayHarness's tools.
 * Each run gets its own endpoint, /mcp/<runId>, registered with OpenCode for
 * the run's directory, so a tool call always knows which run it belongs to.
 * Only one stage of a run is active at a time, which identifies the caller.
 */
import { COMMON_PARAMS, SOURCE_CATALOG } from "../core/lookups";
import { TOOL_NAMES } from "../engine/prompts";

export const SUPPORTED_PROTOCOLS = ["2026-07-28", "2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"];

const finding = {
  type: "object",
  properties: {
    severity: { type: "string", enum: ["blocker", "major", "minor", "nit"] },
    file: { type: "string", description: "bundle.json or images.md" },
    path: { type: "string", description: "Where in the bundle, e.g. pages[0].conditions[2]" },
    issue: { type: "string", description: "What is wrong and why it matters" },
    suggestion: { type: "string", description: "How to fix it" },
  },
  required: ["severity", "issue"],
} as const;

/** Tool names here are unprefixed; OpenCode exposes them as decay_<name>. */
export const TOOLS = [
  {
    name: "submit",
    title: "Submit the article",
    description: `Finish your stage: the article in bundle.json (and images.md) is saved as a revision and your summary is posted to the conversation. Writers only. Call once, when the article is complete, then end your turn. A bundle that isn't valid JSON is refused. (${TOOL_NAMES.submit})`,
    inputSchema: {
      type: "object",
      properties: { summary: { type: "string", description: "What you wrote and changed; what each key source established; what you couldn't verify; anything reviewers should check" } },
      required: ["summary"],
    },
  },
  {
    name: "verdict",
    title: "Post a review verdict",
    description: `Finish your review: post a verdict to the conversation. Reviewers only. Call once, then end your turn. (${TOOL_NAMES.verdict})`,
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
    description: `Finish planning: post the plan to the conversation. Planners only. Every later stage works from it. Call once, then end your turn. (${TOOL_NAMES.plan})`,
    inputSchema: {
      type: "object",
      properties: {
        plan: { type: "string", description: "The plan in markdown: what the subject is, the sources to read and what each should settle, open questions, the article's outline" },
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
          description: "Ordered, concrete steps. Where your instructions allow it, a step can be { step, briefs } with per-stage instructions for that step.",
        },
        summary: { type: "string", description: "One or two sentences for the conversation" },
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
        sources: { type: "array", items: { type: "string" }, description: "URLs (with titles and dates) the answer is based on" },
        confidence: { type: "string", enum: ["high", "medium", "low"] },
        summary: { type: "string", description: "One sentence for the conversation" },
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
        summary: { type: "string", description: "One sentence for the conversation" },
      },
      required: ["briefs"],
    },
  },
  {
    name: "ask",
    title: "Ask the human",
    description: `Pause and ask the human a question in the conversation, when you are blocked on a decision only they can make. After calling it, end your turn; the answer arrives as your next message. (${TOOL_NAMES.ask})`,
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
    title: "Read the conversation",
    description: `Read this run's whole conversation: the brief, plans, submissions, revisions, checks, verdicts and human comments. (${TOOL_NAMES.log})`,
    inputSchema: { type: "object", properties: {} },
    annotations: { readOnlyHint: true },
  },
  {
    name: "nearby",
    title: "What's around the subject",
    description: `What the Decaynet site's map shows around the subject's footprint (or a lon/lat) in a year: the streets, the pages that cover the spot, the pages nearby with their condition and tenant. Needs a Decaynet site in Settings. (${TOOL_NAMES.nearby})`,
    inputSchema: {
      type: "object",
      properties: {
        year: { type: "string", description: "A year (1925) or a date (1925-07-01); default: today and the subject's own years" },
        lon: { type: "number" },
        lat: { type: "number" },
        radius: { type: "number", description: "Meters around the footprint (default 200, at most 1000)" },
      },
    },
    annotations: { readOnlyHint: true },
  },
  {
    name: "sources",
    title: "Search the source library",
    description: `Search every source earlier articles used, and every source preloaded or fetched, with their saved text: full-text, best first. Each hit has its id, where it's cited, and a ready "as a source" entry. Any agent, any time. (${TOOL_NAMES.sources})`,
    inputSchema: {
      type: "object",
      properties: { query: { type: "string", description: "Words to find (names, places, years, publishers)" }, kind: { type: "string", description: "Optional: only this source kind (newspaper, directory, map…)" } },
      required: ["query"],
    },
    annotations: { readOnlyHint: true },
  },
  {
    name: "source",
    title: "Read a library source",
    description: `A library source's details and saved text, 8,000 characters at a time. (${TOOL_NAMES.source})`,
    inputSchema: { type: "object", properties: { id: { type: "string" }, offset: { type: "integer", description: "Where to start in the text" } }, required: ["id"] },
    annotations: { readOnlyHint: true },
  },
  {
    name: "fetch",
    title: "Read a web page (cached)",
    description: `Read a web page as text through DecayHarness's shared cache, and keep it in the source library for later articles. Prefer it to your own fetch tool for pages you'll cite. (${TOOL_NAMES.fetch})`,
    inputSchema: {
      type: "object",
      properties: { url: { type: "string" }, offset: { type: "integer", description: "Where to start in the text" }, refresh: { type: "boolean", description: "Fetch again even if it's cached" } },
      required: ["url"],
    },
  },
  {
    name: "lookup",
    title: "Look it up in a source",
    description:
      `Look the subject up in one of DecayHarness's sources: dated aerial photos of the footprint, Street View dates, photographs, newspapers, Wikipedia and Wikidata, historic surveys and parcel records. ` +
      `Faster and more reliable than searching the web for these: each source is queried through its own API and cached, results come back with dates, links and licences, and citable ones are saved to the library. ` +
      `Leave out q/lat/lon to use the subject's name and place. Results also go into DOSSIER.md. Any agent, any time. (${TOOL_NAMES.lookup})\n\nSources:\n` +
      SOURCE_CATALOG.map((s) => `- ${s.id}: ${s.title}${s.coverage ? ` (${s.coverage})` : ""}${s.key ? ` (needs a ${s.key} key)` : ""}`).join("\n"),
    inputSchema: {
      type: "object",
      properties: {
        source: {
          type: "string",
          description: `Which source: ${SOURCE_CATALOG.map((s) => s.id).join(", ")}. Several at once: separate them with commas. "list" describes them all.`,
        },
        sources: { type: "array", items: { type: "string" }, description: "Several sources at once (instead of source)" },
        ...Object.fromEntries(Object.entries(COMMON_PARAMS).map(([k, d]) => [k, { type: ["lat", "lon", "radius", "from", "to", "limit"].includes(k) ? "number" : "string", description: d }])),
        params: { type: "object", description: "The source's own options (state, mediatype, owners, pad…)" },
      },
    },
    annotations: { readOnlyHint: true },
  },
  {
    name: "read",
    title: "Read an article file",
    description: `Read a file in the article folder (bundle.json, images.md, DOSSIER.md, PLACE.md, RESEARCH.md, FORMAT.md, VOCABULARY.md), 12,000 characters at a time. For bundle.json, give a path to read just that part (pages[0].conditions), or outline: true for what's where. Any agent, any time. (${TOOL_NAMES.read})`,
    inputSchema: {
      type: "object",
      properties: {
        file: { type: "string", description: "The file's name (default bundle.json)" },
        path: { type: "string", description: "bundle.json only: the part to read, e.g. pages[0].article.body or sources" },
        outline: { type: "boolean", description: "bundle.json only: list what's where instead of the text" },
        offset: { type: "integer", description: "Where to start, for long text" },
      },
    },
    annotations: { readOnlyHint: true },
  },
  {
    name: "edit",
    title: "Edit the article",
    description:
      `Change bundle.json in place, by path, without rewriting it: ops is a list of { op: "set", path, value } | { op: "insert", path, value } (into a list: conditions[2], or conditions[-] for the end) | { op: "remove", path } | { op: "move", path, to }. ` +
      `All the ops apply together or not at all, and the bundle stays valid JSON. For images.md: file "images.md" with find + replace (one exact passage) or append. Writers only. (${TOOL_NAMES.edit})`,
    inputSchema: {
      type: "object",
      properties: {
        file: { type: "string", description: "bundle.json (default) or images.md" },
        ops: {
          type: "array",
          description: "bundle.json: the edits, applied in order",
          items: {
            type: "object",
            properties: {
              op: { type: "string", enum: ["set", "insert", "remove", "move"] },
              path: { type: "string", description: "e.g. pages[0].summary, pages[0].conditions[3], sources[-]" },
              value: { description: "The new value (set, insert): any JSON" },
              to: { type: "string", description: "move: where it goes" },
            },
            required: ["op", "path"],
          },
        },
        find: { type: "string", description: "images.md: the exact passage to replace" },
        replace: { type: "string", description: "images.md: what replaces it" },
        append: { type: "string", description: "images.md: an entry to add at the end" },
      },
    },
  },
  {
    name: "write",
    title: "Write an article file whole",
    description: `Write bundle.json or images.md whole (the first draft, or a rewrite). bundle.json must be valid JSON or nothing is saved. For changes to part of it, use edit instead: it's cheaper. Writers only. (${TOOL_NAMES.write})`,
    inputSchema: {
      type: "object",
      properties: { file: { type: "string", enum: ["bundle.json", "images.md"] }, content: { type: "string", description: "The whole new text" } },
      required: ["file", "content"],
    },
  },
  {
    name: "check",
    title: "Check the bundle",
    description: `Run the built-in checks on bundle.json and images.md as they are now: the site's vocabulary, citations, dates, the condition timeline, the source mix and the pipeline's own rules. Lists what to fix. Any agent, any time. (${TOOL_NAMES.check})`,
    inputSchema: { type: "object", properties: { stage: { type: "string", description: "Optional: the id of a check stage whose rules to use (default: the pipeline's first check stage)" } } },
    annotations: { readOnlyHint: true },
  },
  {
    name: "vocabulary",
    title: "The site's vocabulary",
    description: `The Decaynet site's ids: page kinds (and how their lifespans read), conditions, link types (and which kinds they join), fact keys (and units), event types, article statuses, name types, source kinds. (${TOOL_NAMES.vocabulary})`,
    inputSchema: { type: "object", properties: {} },
    annotations: { readOnlyHint: true },
  },
  {
    name: "search",
    title: "Search the site's pages",
    description: `Find existing pages on the Decaynet site by any name they've had, to link to them by slug and to avoid making a duplicate. Needs a Decaynet site in Settings. (${TOOL_NAMES.search})`,
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string", description: "A name, or part of one" },
        kinds: { type: "array", items: { type: "string" }, description: "Optional: only these page kinds" },
      },
      required: ["query"],
    },
    annotations: { readOnlyHint: true },
  },
  {
    name: "page",
    title: "Read a site page",
    description: `Read an existing page on the Decaynet site as a bundle (its article, names, conditions, facts, links, shapes and sources). Needs a Decaynet site in Settings. (${TOOL_NAMES.page})`,
    inputSchema: { type: "object", properties: { slug: { type: "string", description: "The page's slug" } }, required: ["slug"] },
    annotations: { readOnlyHint: true },
  },
];

type Json = Record<string, any>;

export interface McpServerDef {
  name: string;
  title: string;
  instructions: string;
  tools: { name: string; title?: string; description: string; inputSchema: object; annotations?: object }[];
  /** Also accept tools called with this prefix (decay_submit for submit). */
  prefix?: string;
}

/** The agents' server: one per run, at /mcp/<runId>. */
export const AGENT_SERVER: McpServerDef = {
  name: "decay",
  title: "DecayHarness",
  prefix: "decay_",
  tools: [],
  instructions:
    "DecayHarness runs this pipeline, which writes a Decaynet article (bundle.json, images.md). Finish your stage exactly once with submit (writers), verdict (reviewers), plan (planners) or answer (researchers). " +
    "sources searches the source library and fetch reads web pages through the shared cache; check validates the bundle; vocabulary lists the site's ids; search, page and nearby look up the site; ask pauses for a human decision; log reads the conversation.",
};

export async function handleMcp(
  body: unknown,
  call: (name: string, args: Record<string, unknown>) => Promise<string>,
  version: string,
  server: McpServerDef = { ...AGENT_SERVER, tools: TOOLS },
): Promise<{ status: number; body?: unknown }> {
  if (Array.isArray(body)) {
    const out = (await Promise.all(body.map((m) => one(m, call, version, server)))).filter((r) => r !== undefined);
    return out.length ? { status: 200, body: out } : { status: 202 };
  }
  const r = await one(body, call, version, server);
  return r === undefined ? { status: 202 } : { status: 200, body: r };
}

async function one(msg: unknown, call: (name: string, args: Record<string, unknown>) => Promise<string>, version: string, server: McpServerDef): Promise<Json | undefined> {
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
        serverInfo: { name: server.name, title: server.title, version },
        instructions: server.instructions,
      });
    }
    case "ping":
      return reply({});
    case "tools/list":
      return reply({ tools: server.tools });
    case "tools/call": {
      const name = String(m.params?.name ?? "");
      if (!server.tools.some((t) => t.name === name || (server.prefix && `${server.prefix}${t.name}` === name))) return rpcError(id, -32602, `unknown tool ${name}`);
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
