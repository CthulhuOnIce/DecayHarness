/**
 * DecayHarness's own harness for the providers set up in Settings › Models, and
 * OpenCode (when it's running) for everything else, such as subscription
 * sign-ins: each session goes to whichever runs its model. OpenCode is
 * optional: without it, only native models run.
 */
import type { ModelOption } from "../core/types";
import type { NativeBackend } from "./native";
import type { ToolCheck } from "./tools";
import type { AgentBackend, BackendHooks, SessionSpec, TurnResult } from "./types";

export class RouterBackend implements AgentBackend {
  readonly name = "native";
  private owner = new Map<string, AgentBackend>();
  private opencodeError: string | null = null;
  private opencodeUp = false;

  constructor(
    readonly native: NativeBackend,
    readonly opencode: AgentBackend | null,
  ) {}

  async connect(hooks: BackendHooks) {
    await this.native.connect(hooks);
    if (!this.opencode) return;
    try {
      await this.opencode.connect(hooks);
      this.opencodeUp = true;
    } catch (err) {
      this.opencodeError = (err as Error).message;
      console.warn(`OpenCode isn't reachable (${this.opencodeError}); only the providers in Settings › Models can run agents.`);
    }
  }

  async close() {
    await this.native.close();
    if (this.opencodeUp) await this.opencode?.close();
  }

  private forModel(model: string | undefined): AgentBackend {
    if (this.native.handles(model)) return this.native;
    if (this.opencode && this.opencodeUp) return this.opencode;
    throw new Error(
      model
        ? `No provider runs ${model}: add its provider in Settings › Models${this.opencode ? `, or start OpenCode (${this.opencodeError ?? "not connected"})` : ""}.`
        : "No model for this stage: choose a default in Settings › Models.",
    );
  }

  private of(sessionId: string): AgentBackend {
    const b = this.owner.get(sessionId) ?? (sessionId.startsWith("native_") ? this.native : this.opencode);
    if (!b) throw new Error("unknown session");
    return b;
  }

  async createSession(spec: SessionSpec): Promise<string> {
    const b = this.forModel(spec.model);
    const id = await b.createSession(spec);
    this.owner.set(id, b);
    return id;
  }

  turn(sessionId: string, text: string, signal: AbortSignal): Promise<TurnResult> {
    return this.of(sessionId).turn(sessionId, text, signal);
  }

  async interrupt(sessionId: string) {
    await this.of(sessionId).interrupt(sessionId);
  }

  async attachTools(directory: string, mcpUrl: string) {
    if (this.opencodeUp) return this.opencode!.attachTools(directory, mcpUrl);
  }

  async detachTools(directory: string) {
    if (this.opencodeUp) await this.opencode!.detachTools(directory);
  }

  async ensureTools(directory: string, mcpUrl: string): Promise<ToolCheck> {
    if (this.opencodeUp && this.opencode!.ensureTools) return this.opencode!.ensureTools(directory, mcpUrl);
    return { repaired: false };
  }

  forgetSession(sessionId: string) {
    if (sessionId.startsWith("native_")) this.native.forgetSession(sessionId);
  }

  async replyPermission(sessionId: string, requestId: string, reply: "allow" | "deny") {
    await this.of(sessionId).replyPermission(sessionId, requestId, reply);
  }

  async listModels(): Promise<{ models: ModelOption[]; opencodeDefault: string | null }> {
    const [n, o] = await Promise.allSettled([this.native.listModels(), this.opencodeUp && this.opencode?.listModels ? this.opencode.listModels() : Promise.resolve({ models: [], opencodeDefault: null })]);
    const models = [...(n.status === "fulfilled" ? n.value.models : []), ...(o.status === "fulfilled" ? o.value.models.map((m) => ({ ...m, backend: "opencode" as const })) : [])];
    if (!models.length && n.status === "rejected") throw n.reason;
    return { models, opencodeDefault: o.status === "fulfilled" ? o.value.opencodeDefault : null };
  }
}
