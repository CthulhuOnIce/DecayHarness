import { auth } from "./auth.svelte";

export interface Toast {
  id: number;
  text: string;
  kind: "info" | "error";
}

class Toasts {
  list = $state<Toast[]>([]);
  private n = 0;

  show(text: string, kind: Toast["kind"] = "info") {
    const id = ++this.n;
    this.list.push({ id, text, kind });
    setTimeout(() => (this.list = this.list.filter((t) => t.id !== id)), kind === "error" ? 6000 : 3000);
  }

  error(err: unknown) {
    // The sign-in screen already explains a missing token.
    if (auth.needed) return;
    this.show(err instanceof Error ? err.message : String(err), "error");
  }
}

export const toasts = new Toasts();

/** Run an async action, reporting failures as a toast. */
export async function attempt<T>(fn: () => Promise<T>, ok?: string): Promise<T | undefined> {
  try {
    const r = await fn();
    if (ok) toasts.show(ok);
    return r;
  } catch (err) {
    toasts.error(err);
    return undefined;
  }
}
