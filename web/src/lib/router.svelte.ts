/** Tiny history-API router. Paths: /, /new, /runs/:id, /pipelines, /pipelines/:id */

export type Route =
  | { name: "runs" }
  | { name: "new"; pipeline?: string; sequence?: string; phase?: number }
  | { name: "sequences" }
  | { name: "sequence"; id: string }
  | { name: "run"; id: string; tab?: string }
  | { name: "pipelines" }
  | { name: "settings" }
  | { name: "merges" }
  | { name: "new-merge"; runs: string[] }
  | { name: "merge"; id: string }
  | { name: "editor"; id: string; isNew: boolean }
  | { name: "notfound" };

function parse(loc: Location): Route {
  const path = loc.pathname.replace(/\/+$/, "") || "/";
  const q = new URLSearchParams(loc.search);
  let m: RegExpExecArray | null;
  if (path === "/") return { name: "runs" };
  if (path === "/new")
    return {
      name: "new",
      pipeline: q.get("pipeline") ?? undefined,
      sequence: q.get("sequence") ?? undefined,
      phase: q.has("phase") ? Number(q.get("phase")) : undefined,
    };
  if (path === "/sequences") return { name: "sequences" };
  if ((m = /^\/sequences\/([^/]+)$/.exec(path))) return { name: "sequence", id: decodeURIComponent(m[1]) };
  if ((m = /^\/runs\/([^/]+)$/.exec(path))) return { name: "run", id: decodeURIComponent(m[1]), tab: q.get("tab") ?? undefined };
  if (path === "/pipelines") return { name: "pipelines" };
  if (path === "/settings") return { name: "settings" };
  if (path === "/merges") return { name: "merges" };
  if (path === "/merges/new") return { name: "new-merge", runs: q.getAll("run") };
  if ((m = /^\/merges\/([^/]+)$/.exec(path))) return { name: "merge", id: decodeURIComponent(m[1]) };
  if ((m = /^\/pipelines\/([^/]+)$/.exec(path))) return { name: "editor", id: decodeURIComponent(m[1]), isNew: q.has("new") };
  return { name: "notfound" };
}

class Router {
  route = $state<Route>(parse(location));
  /** Returns false to cancel navigation (e.g. unsaved changes). */
  guard: (() => boolean) | null = null;

  constructor() {
    addEventListener("popstate", () => {
      this.route = parse(location);
    });
    document.addEventListener("click", (e) => {
      const a = (e.target as HTMLElement).closest("a");
      if (!a || a.target || a.hasAttribute("download") || e.metaKey || e.ctrlKey || e.shiftKey || e.button !== 0) return;
      const url = new URL(a.href);
      if (url.origin !== location.origin || url.pathname.startsWith("/api/")) return;
      // In-page anchors (#log-123) scroll natively.
      if (url.hash && url.pathname === location.pathname && url.search === location.search) return;
      e.preventDefault();
      this.go(url.pathname + url.search);
    });
  }

  go(path: string, replace = false) {
    if (this.guard && !this.guard()) return;
    this.guard = null;
    if (replace) history.replaceState(null, "", path);
    else history.pushState(null, "", path);
    this.route = parse(location);
    scrollTo(0, 0);
  }
}

export const router = new Router();
