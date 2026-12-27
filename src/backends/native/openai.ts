/**
 * The OpenAI-style chat API, which DeepSeek, OpenAI, OpenRouter, Ollama, LM
 * Studio, llama.cpp and most gateways speak: streamed chat completions with
 * function tools. Old tool results are shortened in what's sent (the saved
 * history keeps them whole), since these APIs have no server-side clearing.
 */
import type { ModelOption, ProviderConfig } from "../../core/types";
import type { Provider, Step, StepOptions, StepUsage, ToolCall, ToolResult } from "./types";

type Msg = { role: string; content?: string | null; tool_calls?: { id: string; type: "function"; function: { name: string; arguments: string } }[]; tool_call_id?: string; reasoning_content?: string; name?: string };

/** Tool results older than this many tool rounds are sent shortened. */
const KEEP_ROUNDS = 6;
const SHORT = 600;

export class OpenAIProvider implements Provider {
  constructor(
    readonly config: ProviderConfig,
    private fetchFn: typeof fetch = fetch,
  ) {}

  private url(path: string) {
    return `${(this.config.baseUrl ?? "").replace(/\/+$/, "")}${path}`;
  }

  private headers(): Record<string, string> {
    return { "content-type": "application/json", ...(typeof this.config.key === "string" ? { authorization: `Bearer ${this.config.key}` } : {}) };
  }

  userTurn(pending: ToolResult[], text: string): unknown[] {
    return [...this.toolResults(pending), { role: "user", content: text }];
  }

  toolResults(results: ToolResult[]): unknown[] {
    return results.map((r) => ({ role: "tool", tool_call_id: r.id, content: r.isError ? `Error: ${r.content}` : r.content || "(no output)" }));
  }

  /** What's sent: the history with old tool results shortened. */
  private trimmed(history: Msg[]): Msg[] {
    let rounds = 0;
    const cut = new Set<number>();
    for (let i = history.length - 1; i >= 0; i--) {
      const m = history[i]!;
      if (m.role === "assistant" && m.tool_calls?.length) rounds++;
      if (m.role === "tool" && rounds >= KEEP_ROUNDS && (m.content?.length ?? 0) > SHORT) cut.add(i);
    }
    return history.map((m, i) => (cut.has(i) ? { ...m, content: `${m.content!.slice(0, SHORT)}\n[… shortened: an earlier tool result, ${m.content!.length} characters. Call the tool again if you need it whole.]` } : m));
  }

  async step(history: unknown[], o: StepOptions): Promise<Step> {
    const body = {
      model: o.model,
      messages: [{ role: "system", content: o.system }, ...this.trimmed(history as Msg[])],
      tools: o.tools.map((t) => ({ type: "function", function: { name: t.name, description: t.description, parameters: t.schema } })),
      max_tokens: this.config.maxOutput ?? 16_384,
      stream: true,
      stream_options: { include_usage: true },
      ...(o.variant && ["low", "medium", "high"].includes(o.variant) ? { reasoning_effort: o.variant } : {}),
    };
    const res = await this.fetchFn(this.url("/chat/completions"), { method: "POST", headers: this.headers(), body: JSON.stringify(body), signal: o.signal });
    if (!res.ok || !res.body) throw new Error(`${this.config.name} answered ${res.status}: ${(await res.text().catch(() => "")).slice(0, 500)}`);

    let content = "";
    let reasoning = "";
    let finish = "";
    let usage: Record<string, any> | null = null;
    const calls = new Map<number, { id: string; name: string; args: string }>();
    const decoder = new TextDecoder();
    let buf = "";
    for await (const chunk of res.body as unknown as AsyncIterable<Uint8Array>) {
      buf += decoder.decode(chunk, { stream: true });
      let nl: number;
      while ((nl = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (!line.startsWith("data:")) continue;
        const data = line.slice(5).trim();
        if (data === "[DONE]") continue;
        let ev: any;
        try {
          ev = JSON.parse(data);
        } catch {
          continue;
        }
        if (ev.error) throw new Error(`${this.config.name}: ${ev.error.message ?? JSON.stringify(ev.error)}`);
        if (ev.usage) usage = ev.usage;
        const ch = ev.choices?.[0];
        if (!ch) continue;
        const d = ch.delta ?? {};
        if (typeof d.content === "string" && d.content) {
          content += d.content;
          o.onText?.(d.content);
        }
        if (typeof d.reasoning_content === "string") reasoning += d.reasoning_content;
        for (const tc of d.tool_calls ?? []) {
          const at = calls.get(tc.index ?? 0) ?? { id: "", name: "", args: "" };
          if (tc.id) at.id = tc.id;
          if (tc.function?.name) at.name += tc.function.name;
          if (tc.function?.arguments) at.args += tc.function.arguments;
          calls.set(tc.index ?? 0, at);
        }
        if (ch.finish_reason) finish = ch.finish_reason;
      }
    }

    const list = [...calls.entries()].sort((a, b) => a[0] - b[0]).map(([i, c]) => ({ ...c, id: c.id || `call_${i}` }));
    const parsed: ToolCall[] = list.map((c) => {
      try {
        const input = c.args.trim() ? JSON.parse(c.args) : {};
        return input && typeof input === "object" && !Array.isArray(input) ? { id: c.id, name: c.name, input } : { id: c.id, name: c.name, input: {}, invalid: "the tool input wasn't a JSON object" };
      } catch {
        return { id: c.id, name: c.name, input: {}, invalid: finish === "length" ? "the reply was cut off before the tool input was complete" : "the tool input wasn't valid JSON" };
      }
    });
    const msg: Msg = { role: "assistant", content: content || null };
    if (reasoning) msg.reasoning_content = reasoning;
    if (list.length) msg.tool_calls = list.map((c) => ({ id: c.id, type: "function", function: { name: c.name, arguments: c.args || "{}" } }));

    const prompt = Number(usage?.prompt_tokens ?? 0);
    const cached = Number(usage?.prompt_tokens_details?.cached_tokens ?? usage?.prompt_cache_hit_tokens ?? 0);
    const u: StepUsage = { input: Math.max(0, prompt - cached), cacheRead: cached, cacheWrite: 0, output: Number(usage?.completion_tokens ?? 0) };
    if (parsed.length) return { append: [msg], text: content, calls: parsed, usage: u, stop: "tool" };
    if (finish === "length") return { append: [msg], text: content, calls: [], usage: u, stop: "length" };
    if (finish === "content_filter") return { append: [msg], text: content, calls: [], usage: u, stop: "refused", message: "The provider's content filter stopped the reply." };
    return { append: [msg], text: content, calls: [], usage: u, stop: "end" };
  }

  async listModels(): Promise<ModelOption[]> {
    const ids: string[] = [];
    try {
      const res = await this.fetchFn(this.url("/models"), { headers: this.headers() });
      if (!res.ok) throw new Error(`${this.config.name} answered ${res.status} listing models`);
      const j = (await res.json()) as { data?: { id: string }[]; models?: { name?: string; id?: string }[] };
      for (const m of j.data ?? j.models ?? []) {
        const id = (m as { id?: string }).id ?? (m as { name?: string }).name;
        if (id) ids.push(id);
      }
    } catch (err) {
      if (!this.config.models?.length) throw err;
    }
    for (const id of this.config.models ?? []) if (!ids.includes(id)) ids.push(id);
    return ids.map((id) => {
      const p = this.config.prices?.[id];
      return {
        ref: `${this.config.id}/${id}`,
        providerID: this.config.id,
        providerName: this.config.name,
        id,
        name: id,
        costIn: p?.in ?? 0,
        costOut: p?.out ?? 0,
        costCacheRead: p?.cacheRead ?? p?.in ?? 0,
        context: 0,
        variants: [],
        enabled: true,
        status: "active",
        tools: true,
      };
    });
  }

  cost(model: string, u: StepUsage): number {
    const p = this.config.prices?.[model];
    if (!p) return 0;
    return (u.input * p.in + u.cacheRead * (p.cacheRead ?? p.in) + u.output * p.out) / 1e6;
  }
}
