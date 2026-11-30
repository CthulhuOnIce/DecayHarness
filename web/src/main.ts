import { mount } from "svelte";
import "./app.css";
import App from "./App.svelte";

try {
  const t = localStorage.getItem("gauntlet.theme");
  if (t === "light" || t === "dark") document.documentElement.dataset.theme = t;
} catch {}

try {
  mount(App, { target: document.getElementById("app")! });
  try {
    sessionStorage.removeItem("gauntlet.reloaded");
  } catch {}
} catch (err) {
  const fail = (window as unknown as { __gauntletFail?: (what: string, detail?: string) => void }).__gauntletFail;
  fail?.("The app hit an error while starting.", err instanceof Error ? `${err.message}\n\n${err.stack ?? ""}` : String(err));
  throw err;
}

// A lazily loaded part (the editor, the graph) from a build that's gone: reload once for the new one.
window.addEventListener("vite:preloadError", (e) => {
  try {
    if (sessionStorage.getItem("gauntlet.reloaded")) return;
    sessionStorage.setItem("gauntlet.reloaded", "1");
  } catch {
    return;
  }
  e.preventDefault();
  location.reload();
});
