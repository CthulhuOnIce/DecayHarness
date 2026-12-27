/** What the native harness needs from a model provider. */
import type { ModelOption, ProviderConfig, TokenUsage } from "../../core/types";

export interface ToolDef {
  name: string;
  description: string;
  schema: Record<string, unknown>;
}

export interface ToolCall {
  id: string;
  name: string;
  input: Record<string, unknown>;
  /** The input couldn't be read (cut off, not JSON): answered with an error instead of run. */
  invalid?: string;
}

export interface ToolResult {
  id: string;
  name: string;
  content: string;
  isError?: boolean;
}

export type StepUsage = Omit<TokenUsage, "requests"> & { webSearches?: number };

export interface Step {
  /** Raw assistant message(s) to append to the history, exactly as the provider returned them. */
  append: unknown[];
  text: string;
  calls: ToolCall[];
  usage: StepUsage;
  /** tool: run the calls; end: the turn is over; pause: send again to continue (server tools); refused, length: see message. */
  stop: "tool" | "end" | "pause" | "refused" | "length";
  message?: string;
}

export interface StepOptions {
  model: string;
  variant?: string;
  system: string;
  tools: ToolDef[];
  signal: AbortSignal;
  onText?: (delta: string) => void;
}

export interface Provider {
  readonly config: ProviderConfig;
  /** Messages for a new user turn: the results of the last turn's finishing tool calls, then the text. */
  userTurn(pending: ToolResult[], text: string): unknown[];
  /** Messages carrying tool results back. */
  toolResults(results: ToolResult[]): unknown[];
  step(history: unknown[], opts: StepOptions): Promise<Step>;
  listModels(): Promise<ModelOption[]>;
  /** USD for one request's usage on a model. */
  cost(model: string, u: StepUsage): number;
}
