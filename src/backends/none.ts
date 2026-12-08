/**
 * No agents at all: for pipelines that only look things up, fill details in,
 * compose skeletons and check (`--backend none`). An agent stage fails its run
 * with a message saying why, so the run can be retried once a backend is there.
 */
import type { AgentBackend, BackendHooks, TurnResult } from "./types";

export const NO_BACKEND = "No agent backend: this server was started with --backend none, so agent stages can't run. Use a pipeline without agent stages (like skeleton), or restart with --backend opencode and retry the run.";

export class NoBackend implements AgentBackend {
  readonly name = "none";
  async connect(_hooks: BackendHooks): Promise<void> {}
  async close(): Promise<void> {}
  async createSession(): Promise<string> {
    throw new Error(NO_BACKEND);
  }
  async turn(): Promise<TurnResult> {
    throw new Error(NO_BACKEND);
  }
  async interrupt(): Promise<void> {}
  async attachTools(): Promise<void> {}
  async detachTools(): Promise<void> {}
  async replyPermission(): Promise<void> {}
  async listModels() {
    return { models: [], opencodeDefault: null };
  }
}
