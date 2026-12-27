import type { PermissionRule } from "../core/schema";
import type { ActivityKind, ModelOption, SessionState, TokenUsage } from "../core/types";
import type { ToolCheck } from "./tools";

export type { ToolCheck };

export interface SessionSpec {
  runId: string;
  stage: string;
  title: string;
  directory: string;
  permissions: PermissionRule[];
  agent?: string;
  /** provider/model */
  model?: string;
  variant?: string;
  /** The stage's role (its finish tool), or "briefing" for a loop's briefing agent. */
  role?: "worker" | "reviewer" | "planner" | "researcher" | "briefing";
}

export interface TurnResult {
  /** False when the agent run failed (provider error, crash). */
  ok: boolean;
  error?: string;
  /** The agent's final assistant text for this turn. */
  lastText: string;
}

export interface BackendHooks {
  /** A condensed event worth keeping (tool call, finished text block...). */
  activity(a: {
    runId: string;
    stage: string;
    sessionId: string;
    kind: ActivityKind;
    title?: string | null;
    body: string;
    data?: Record<string, unknown> | null;
  }): void;
  /** Streaming token text; shown live, not stored. */
  delta(d: { runId: string; stage: string; sessionId: string; kind: "text" | "reasoning"; text: string }): void;
  /** Session discovered or changed (including sub-agents). */
  session(s: {
    sessionId: string;
    runId: string;
    stage: string;
    parentId?: string | null;
    title?: string;
    state?: SessionState;
    costUsd?: number;
    tokens?: number;
    /** The session's usage so far (totals, not a delta). */
    usage?: TokenUsage;
  }): void;
  /** An agent wants permission for something its rules leave as "ask". */
  permission(p: { runId: string; stage: string; sessionId: string; requestId: string; action: string; resources: string[] }): void;
  /** Which run/stage a known session (or sub-agent) belongs to. */
  owner?(sessionId: string): { runId: string; stage: string } | undefined;
  /** DecayHarness tool call (used by backends that don't go through MCP, e.g. the mock). */
  tool(runId: string, name: string, args: Record<string, unknown>): Promise<string>;
  /** The stage has recorded its outcome or is waiting on the human: the agent's turn can end now. */
  turnOver?(runId: string, stage: string): boolean;
  /** A run's DecayHarness tools may have dropped (by folder, or by run when only the session is known). */
  toolsDropped?(where: { directory?: string; runId?: string }, why: string): void;
}

export interface AgentBackend {
  readonly name: string;
  connect(hooks: BackendHooks): Promise<void>;
  close(): Promise<void>;
  createSession(spec: SessionSpec): Promise<string>;
  /** Send `text` and resolve once the session is idle again. */
  turn(sessionId: string, text: string, signal: AbortSignal): Promise<TurnResult>;
  interrupt(sessionId: string): Promise<void>;
  /** Make the DecayHarness MCP tools available to sessions in `directory`. A warning when they can collide with another run's. */
  attachTools(directory: string, mcpUrl: string): Promise<{ warning?: string } | void>;
  detachTools(directory: string): Promise<void>;
  /** Check the tools are still there and connected, and put them back if not. */
  ensureTools?(directory: string, mcpUrl: string): Promise<ToolCheck>;
  replyPermission(sessionId: string, requestId: string, reply: "allow" | "deny"): Promise<void>;
  /** Drop what's kept for a session (its run was deleted). */
  forgetSession?(sessionId: string): void;
  /** Models the backend can run, and its own default. */
  listModels?(): Promise<{ models: ModelOption[]; opencodeDefault: string | null }>;
}
