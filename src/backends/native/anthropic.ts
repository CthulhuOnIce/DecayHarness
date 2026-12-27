/**
 * The Claude API through the official SDK: streaming, adaptive thinking with the
 * stage's effort, prompt caching (the system prompt and tools are a stable,
 * cached prefix; the conversation caches as it grows), old tool results cleared
 * server-side (context editing) so the history itself is never rewritten, the
 * API's own web search, and refusal fallbacks on the models that have them.
 */
import Anthropic from "@anthropic-ai/sdk";
import type { ModelOption, ProviderConfig } from "../../core/types";
import { CACHE_BREAK } from "../../engine/prompts";
import type { Provider, Step, StepOptions, StepUsage, ToolCall, ToolResult } from "./types";

/** USD per million tokens (input, output); cached reads are a tenth of input, cache writes 1.25×. */
const PRICES: [RegExp, number, number][] = [
  [/fable-5-2|mythos-5-2/, 8, 40],
  [/fable-5|mythos-5/, 10, 50],
  [/opus-5-[56]/, 4, 20],
  [/opus-(5|4-[678])/, 5, 25],
  [/sonnet-5/, 2, 10],
  [/sonnet-4-6/, 3, 15],
  [/haiku-5/, 0.1, 0.5],
  [/haiku-4-5/, 1, 5],
];
const EFFORTS = ["low", "medium", "high", "xhigh", "max"];

/** Models that think adaptively and take effort (4.6 and later). */
const modern = (m: string) => /claude-(fable|mythos)|claude-(opus|sonnet|haiku)-(5|4-[6-9])/.test(m);
/** Models with the server-side refusal fallback (first-party API). */
const hasFallback = (m: string) => /claude-(fable-5|opus-5|sonnet-5)/.test(m);

export class AnthropicProvider implements Provider {
  private client: Anthropic;

  constructor(
    readonly config: ProviderConfig,
    fetchFn?: typeof fetch,
  ) {
    this.client = new Anthropic({
      apiKey: typeof config.key === "string" ? config.key : undefined,
      ...(config.baseUrl ? { baseURL: config.baseUrl } : {}),
      ...(fetchFn ? { fetch: fetchFn } : {}),
    });
  }

  userTurn(pending: ToolResult[], text: string): unknown[] {
    // A first message's stable part (the same for every article) is cached on its own, so a batch pays for it once.
    const at = text.indexOf(CACHE_BREAK);
    const texts =
      at > 0
        ? [
            { type: "text", text: text.slice(0, at), cache_control: { type: "ephemeral" } },
            { type: "text", text: text.slice(at + CACHE_BREAK.length) },
          ]
        : [{ type: "text", text }];
    return [{ role: "user", content: [...pending.map(block), ...texts] }];
  }

  toolResults(results: ToolResult[]): unknown[] {
    return [{ role: "user", content: results.map(block) }];
  }

  async step(history: unknown[], o: StepOptions): Promise<Step> {
    const firstParty = !this.config.baseUrl || /api\.anthropic\.com/.test(this.config.baseUrl);
    const tools: unknown[] = o.tools.map((t, i) => ({
      name: t.name,
      description: t.description,
      input_schema: t.schema,
      eager_input_streaming: true,
      // The tools and the system prompt are the same on every request: cache them.
      ...(i === o.tools.length - 1 ? { cache_control: { type: "ephemeral" } } : {}),
    }));
    if (this.config.webSearch !== false && modern(o.model)) tools.unshift({ type: "web_search_20260318", name: "web_search" });
    const betas = ["context-management-2025-06-27", ...(firstParty && hasFallback(o.model) ? ["server-side-fallback-2026-07-01"] : [])];
    const params: Record<string, unknown> = {
      model: o.model,
      max_tokens: 64_000,
      system: [{ type: "text", text: o.system, cache_control: { type: "ephemeral" } }],
      messages: history,
      tools,
      // The conversation caches as it grows: the last block is cached on each request.
      cache_control: { type: "ephemeral" },
      context_management: { edits: [{ type: "clear_tool_uses_20250919" }] },
      betas,
      ...(modern(o.model) ? { thinking: { type: "adaptive" } } : {}),
      ...(modern(o.model) && o.variant && EFFORTS.includes(o.variant) ? { output_config: { effort: o.variant } } : {}),
      ...(firstParty && hasFallback(o.model) ? { fallbacks: "default" } : {}),
    };
    const stream = this.client.beta.messages.stream(params as never, { signal: o.signal });
    if (o.onText) stream.on("text", (d: string) => o.onText!(d));
    const msg = (await stream.finalMessage()) as unknown as {
      content: { type: string; text?: string; id?: string; name?: string; input?: unknown }[];
      stop_reason: string;
      stop_details?: { category?: string | null; explanation?: string } | null;
      usage: { input_tokens: number; output_tokens: number; cache_read_input_tokens?: number | null; cache_creation_input_tokens?: number | null; server_tool_use?: { web_search_requests?: number } | null };
    };
    const calls: ToolCall[] = [];
    let text = "";
    for (const b of msg.content) {
      if (b.type === "text") text += b.text ?? "";
      if (b.type === "tool_use") {
        const input = b.input && typeof b.input === "object" && !Array.isArray(b.input) ? (b.input as Record<string, unknown>) : null;
        calls.push({ id: b.id!, name: b.name!, input: input ?? {}, ...(input ? {} : { invalid: "the tool input wasn't a JSON object" }) });
      }
    }
    const u = msg.usage;
    const usage: StepUsage = {
      input: u.input_tokens ?? 0,
      output: u.output_tokens ?? 0,
      cacheRead: u.cache_read_input_tokens ?? 0,
      cacheWrite: u.cache_creation_input_tokens ?? 0,
      webSearches: u.server_tool_use?.web_search_requests ?? 0,
    };
    const append = [{ role: "assistant", content: msg.content }];
    if (msg.stop_reason === "refusal")
      return { append, text, calls: [], usage, stop: "refused", message: `The model declined${msg.stop_details?.category ? ` (${msg.stop_details.category})` : ""}${msg.stop_details?.explanation ? `: ${msg.stop_details.explanation}` : "."}` };
    if (msg.stop_reason === "pause_turn") return { append, text, calls: [], usage, stop: "pause" };
    if (msg.stop_reason === "tool_use" && calls.length) return { append, text, calls, usage, stop: "tool" };
    if (msg.stop_reason === "max_tokens") return { append, text, calls: calls.map((c) => ({ ...c, invalid: "the reply was cut off before the tool input was complete" })), usage, stop: calls.length ? "tool" : "length" };
    return { append, text, calls: [], usage, stop: "end" };
  }

  async listModels(): Promise<ModelOption[]> {
    const out: ModelOption[] = [];
    try {
      for await (const m of this.client.models.list()) {
        const info = m as unknown as { id: string; display_name?: string; max_input_tokens?: number };
        out.push(this.option(info.id, info.display_name, info.max_input_tokens));
      }
    } catch (err) {
      if (!this.config.models?.length) throw err;
    }
    for (const id of this.config.models ?? []) if (!out.some((m) => m.id === id)) out.push(this.option(id));
    return out;
  }

  private option(id: string, name?: string, context?: number): ModelOption {
    const price = this.price(id);
    return {
      ref: `${this.config.id}/${id}`,
      providerID: this.config.id,
      providerName: this.config.name,
      id,
      name: name ?? id,
      costIn: price.in,
      costOut: price.out,
      costCacheRead: price.cacheRead,
      context: context ?? 0,
      variants: modern(id) ? EFFORTS : [],
      enabled: true,
      status: "active",
      tools: true,
    };
  }

  private price(model: string): { in: number; out: number; cacheRead: number } {
    const own = this.config.prices?.[model];
    if (own) return { in: own.in, out: own.out, cacheRead: own.cacheRead ?? own.in / 10 };
    const row = PRICES.find(([re]) => re.test(model));
    return row ? { in: row[1], out: row[2], cacheRead: row[1] / 10 } : { in: 0, out: 0, cacheRead: 0 };
  }

  cost(model: string, u: StepUsage): number {
    const p = this.price(model);
    return (u.input * p.in + u.cacheWrite * p.in * 1.25 + u.cacheRead * p.cacheRead + u.output * p.out) / 1e6 + (u.webSearches ?? 0) * 0.01;
  }
}

function block(r: ToolResult) {
  return { type: "tool_result", tool_use_id: r.id, content: r.content || "(no output)", ...(r.isError ? { is_error: true } : {}) };
}
