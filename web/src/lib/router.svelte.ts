/** Tiny history-API router. Paths: /, /new, /runs/:id, /batches, /batches/:id, /viewer, /pipelines, /pipelines/:id */

export type Route =
  | { name: "runs" }
  | { name: "new"; pipeline?: string; batch?: string }
  | { name: "run"; id: string; tab?: string }
  | { name: "batches" }
  | { name: "new-batch"; pipeline?: string; style?: string }
  | { name: "batch"; id: string }
  | { name: "viewer" }
  | { name: "library"; q?: string; tab?: string }
  | { name: "subjects"; q?: string }
  | { name: "subject"; id: string }
  | { name: "pipelines" }
  | { name: "settings" }
  | { name: "editor"; id: string; isNew: boolean }
  | { name: "notfound" };

function parse(loc: Location): Route {
  const path = loc.pathname.replace(/\/+$/, "") || "/";
  const q = new URLSearchParams(loc.search);
  let m: RegExpExecArray | null;
  if (path === "/") return { name: "runs" };
  if (path === "/new") return { name: "new", pipeline: q.get("pipeline") ?? undefined, batch: q.get("batch") ?? undefined };
  if ((m = /^\/runs\/([^/]+)$/.exec(path))) return { name: "run", id: decodeURIComponent(m[1]), tab: q.get("tab") ?? undefined };
  if (path === "/batches") return { name: "batches" };
  if (path === "/batches/new") return { name: "new-batch", pipeline: q.get("pipeline") ?? undefined, style: q.get("style") ?? undefined };
  if ((m = /^\/batches\/([^/]+)$/.exec(path))) return { name: "batch", id: decodeURIComponent(m[1]) };
  if (path === "/viewer") return { name: "viewer" };
  if (path === "/library") return { name: "library", q: q.get("q") ?? undefined, tab: q.get("tab") ?? undefined };
  if (path === "/subjects") return { name: "subjects", q: q.get("q") ?? undefined };
  if ((m = /^\/subjects\/([^/]+)$/.exec(path))) return { name: "subject", id: decodeURIComponent(m[1]) };
  if (path === "/pipelines") return { name: "pipelines" };
  if (path === "/settings") return { name: "settings" };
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
