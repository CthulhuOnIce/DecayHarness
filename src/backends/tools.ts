/**
 * Keeping each run's DecayHarness tools (the `decay` MCP server) attached to
 * its article folder, whatever the agent service does in between:
 *
 * - A folder's tools can drop: the service restarts the folder's workspace,
 *   or the connection fails. `ensure` checks and puts them back.
 * - The service can treat several folders as one place (for example, folders
 *   inside one git repository). Those runs then share one `decay` server, so
 *   one run ending must not take it away from the others, and the runs are
 *   told their tools can collide.
 */

/** What the agent service can do with an MCP server in a folder. */
export interface McpControl {
  /** Register the server for `directory` (replacing any there) and connect it. */
  add(directory: string, url: string): Promise<void>;
  remove(directory: string): Promise<void>;
  /** Where the service puts `directory`, and the server's state there. */
  status(directory: string): Promise<{ resolved: string; state: ToolState; error?: string }>;
}

export type ToolState = "connected" | "pending" | "missing" | "failed" | "disabled" | "needs_auth";

export interface ToolCheck {
  /** The tools had dropped and were put back. */
  repaired: boolean;
  /** What was wrong: "missing", "failed: <error>", … */
  was?: string;
}

export class ToolAttachments {
  private attached = new Map<string, { url: string; resolved: string }>();

  constructor(private mcp: McpControl) {}

  /** Attach a run's tools to its folder. Says so if another run's folder is the same place to the service. */
  async attach(directory: string, url: string): Promise<{ warning?: string }> {
    await this.mcp.add(directory, url);
    const resolved = await this.mcp
      .status(directory)
      .then((s) => s.resolved)
      .catch(() => directory);
    this.attached.set(directory, { url, resolved });
    const others = [...this.attached].filter(([d, a]) => d !== directory && a.resolved === resolved).length;
    if (!others) return {};
    return {
      warning:
        `The agent service treats this run's folder and ${others === 1 ? "another running article's" : `${others} other running articles'`} as one place (${resolved}), ` +
        `so they share one set of DecayHarness tools and one run's tool calls can land on another. Keep article folders outside any git repository.`,
    };
  }

  /** Detach a run's tools, unless another run still uses the same place: then they're pointed at that run. */
  async detach(directory: string): Promise<void> {
    const mine = this.attached.get(directory);
    this.attached.delete(directory);
    const resolved = mine?.resolved ?? directory;
    const still = [...this.attached].find(([, a]) => a.resolved === resolved);
    if (still) {
      await this.mcp.add(still[0], still[1].url).catch(() => {});
      return;
    }
    await this.mcp.remove(directory);
  }

  /** Check a folder's tools are there and connected; put them back if not. */
  async ensure(directory: string, url: string): Promise<ToolCheck> {
    const known = this.attached.get(directory);
    const s = await this.mcp.status(directory);
    if (!known || known.url !== url) this.attached.set(directory, { url, resolved: s.resolved });
    if (s.state === "connected") return { repaired: false };
    const was = s.state === "failed" || s.state === "needs_auth" ? `${s.state === "failed" ? "connection failed" : "needs auth"}${s.error ? `: ${s.error}` : ""}` : s.state;
    if (s.state === "pending") {
      // Still connecting: give it a moment before calling it dropped.
      await Bun.sleep(1500);
      const again = await this.mcp.status(directory).catch(() => s);
      if (again.state === "connected") return { repaired: false };
    }
    await this.mcp.add(directory, url);
    return { repaired: true, was };
  }

  /** Folders whose tools live at `location` (as the service names it), or are that folder. */
  foldersAt(location: string | undefined): string[] {
    if (!location) return [];
    return [...this.attached].filter(([d, a]) => d === location || a.resolved === location).map(([d]) => d);
  }

  urlOf(directory: string): string | undefined {
    return this.attached.get(directory)?.url;
  }

  folders(): string[] {
    return [...this.attached.keys()];
  }
}
