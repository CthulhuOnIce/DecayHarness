<script lang="ts">
  import { onMount } from "svelte";
  import Icon from "./components/Icon.svelte";
  import { auth, signIn } from "./lib/auth.svelte";
  import { live } from "./lib/live.svelte";
  import { router } from "./lib/router.svelte";
  import { toasts } from "./lib/toast.svelte";
  import NewRun from "./routes/NewRun.svelte";
  import Pipelines from "./routes/Pipelines.svelte";
  import RunPage from "./routes/Run.svelte";
  import Runs from "./routes/Runs.svelte";
  import SettingsPage from "./routes/SettingsPage.svelte";
  import BatchPage from "./routes/BatchPage.svelte";
  import Batches from "./routes/Batches.svelte";
  import NewBatch from "./routes/NewBatch.svelte";
  import Library from "./routes/Library.svelte";

  onMount(() => live.start());
  let token = $state("");

  let theme = $state(document.documentElement.dataset.theme ?? "auto");
  function cycleTheme() {
    theme = theme === "auto" ? "light" : theme === "light" ? "dark" : "auto";
    if (theme === "auto") delete document.documentElement.dataset.theme;
    else document.documentElement.dataset.theme = theme;
    try {
      localStorage.setItem("decayharness.theme", theme);
    } catch {}
  }

  const section = $derived(
    router.route.name === "pipelines" || router.route.name === "editor"
      ? "pipelines"
      : router.route.name === "settings"
        ? "settings"
        : router.route.name.includes("batch")
          ? "batches"
          : router.route.name === "viewer"
            ? "viewer"
            : router.route.name === "library"
              ? "library"
              : "runs",
  );
</script>

<header class="top">
  <a class="brand" href="/" aria-label="DecayHarness home">
    <span class="logo" aria-hidden="true"><Icon name="file" size={16} stroke={2.6} /></span>
    <span>DecayHarness</span>
  </a>
  <nav>
    <a href="/" class:active={section === "runs"}><Icon name="runs" /><span>Articles</span></a>
    <a href="/batches" class:active={section === "batches"}><Icon name="layout" /><span>Batches</span></a>
    <a href="/library" class:active={section === "library"}><Icon name="search" /><span>Library</span></a>
    <a href="/viewer" class:active={section === "viewer"}><Icon name="eye" /><span>Viewer</span></a>
    <a href="/pipelines" class:active={section === "pipelines"}><Icon name="graph" /><span>Pipelines</span></a>
    <a href="/settings" class:active={section === "settings"}><Icon name="settings" /><span>Settings</span></a>
  </nav>
  <div class="grow"></div>
  <span class="conn" title={live.connected ? "Live updates connected" : "Reconnecting…"}>
    <span class="dot {live.connected ? 'idle' : 'paused'}"></span>
  </span>
  <button class="btn ghost icon" onclick={cycleTheme} aria-label="Theme: {theme}" title="Theme: {theme}">
    <Icon name={theme === "dark" ? "moon" : theme === "light" ? "sun" : "eye"} />
  </button>
  <a class="btn primary sm new" href="/new"><Icon name="plus" size={16} /><span>New article</span></a>
</header>

<main>
  {#if auth.needed}
    <div class="page signin">
      <form class="card card-pad" onsubmit={(e) => (e.preventDefault(), token.trim() && signIn(token))}>
        <h1>Access token</h1>
        <p class="muted small">This DecayHarness server needs its token. You only enter it once per browser (or home-screen app).</p>
        <!-- svelte-ignore a11y_autofocus -->
        <input type="password" autocomplete="current-password" bind:value={token} placeholder="Token" autofocus />
        <button class="btn primary" type="submit" disabled={!token.trim()}>Continue</button>
      </form>
    </div>
  {:else}
  {#key ["run", "editor", "batch", "new", "new-batch"].includes(router.route.name) ? JSON.stringify(router.route) : router.route.name}
  <!-- Inside the key, so going to another page clears a crash. -->
  <svelte:boundary onerror={(e) => console.error(e)}>
    {#if router.route.name === "runs"}
      <Runs />
    {:else if router.route.name === "new"}
      <NewRun pipeline={router.route.pipeline} batch={router.route.batch} />
    {:else if router.route.name === "run"}
      <RunPage id={router.route.id} initialTab={router.route.tab} />
    {:else if router.route.name === "pipelines"}
      <Pipelines />
    {:else if router.route.name === "batches"}
      <Batches />
    {:else if router.route.name === "new-batch"}
      <NewBatch pipeline={router.route.pipeline} style={router.route.style} />
    {:else if router.route.name === "batch"}
      <BatchPage id={router.route.id} />
    {:else if router.route.name === "library"}
      <Library q={router.route.q} />
    {:else if router.route.name === "viewer"}
      {#await import("./routes/Viewer.svelte")}
        <div class="page empty"><div class="spinner" style="margin:auto"></div></div>
      {:then { default: Viewer }}
        <Viewer />
      {/await}
    {:else if router.route.name === "settings"}
      <SettingsPage />
    {:else if router.route.name === "editor"}
      {#await import("./routes/Editor.svelte")}
        <div class="page empty"><div class="spinner" style="margin:auto"></div></div>
      {:then { default: Editor }}
        <Editor id={router.route.id} isNew={router.route.isNew} />
      {:catch err}
        <div class="page crash">
          <h1>The editor didn't load</h1>
          <pre>{err instanceof Error ? err.message : String(err)}</pre>
          <button class="btn primary" onclick={() => location.reload()}>Reload</button>
        </div>
      {/await}
    {:else}
      <div class="page empty">
        <h1>Not found</h1>
        <p><a href="/">Back to articles</a></p>
      </div>
    {/if}
    {#snippet failed(error, reset)}
      <div class="page crash">
        <h1>This page hit an error</h1>
        <p class="muted">The rest of DecayHarness still works: go back, or try again. If it keeps happening, the message below says what broke.</p>
        <pre>{error instanceof Error ? `${error.message}\n\n${error.stack ?? ""}` : String(error)}</pre>
        <div class="row">
          <button class="btn primary" onclick={reset}>Try again</button>
          <button class="btn" onclick={() => history.back()}>Go back</button>
          <button class="btn ghost" onclick={() => location.reload()}>Reload</button>
        </div>
      </div>
    {/snippet}
  </svelte:boundary>
  {/key}
  {/if}
</main>

<div class="toast-host" aria-live="polite">
  {#each toasts.list as t (t.id)}
    <div class="toast {t.kind}">{t.text}</div>
  {/each}
</div>

<style>
  .crash {
    max-width: 760px;
  }
  .crash pre {
    white-space: pre-wrap;
    overflow-wrap: anywhere;
    background: var(--bg-sunk);
    padding: 10px 12px;
    border-radius: var(--radius-sm);
    font-size: 0.78rem;
    max-height: 50vh;
    overflow: auto;
  }
  .crash .row {
    gap: 8px;
    flex-wrap: wrap;
  }
  .signin {
    max-width: 420px;
    padding-top: 10vh;
  }
  .signin form {
    display: grid;
    gap: 12px;
  }
  .signin h1 {
    margin: 0;
  }
  .signin input {
    width: 100%;
    min-height: 44px;
    padding: 8px 12px;
    border: 1px solid var(--border-strong);
    border-radius: var(--radius-sm);
    background: var(--surface);
    color: var(--text);
    font-size: 16px;
  }
  .top {
    position: sticky;
    top: 0;
    z-index: 20;
    display: flex;
    align-items: center;
    gap: 8px;
    height: calc(var(--header-h) + env(safe-area-inset-top));
    padding: env(safe-area-inset-top) max(12px, env(safe-area-inset-right)) 0 max(12px, env(safe-area-inset-left));
    background: color-mix(in srgb, var(--surface) 88%, transparent);
    backdrop-filter: saturate(1.4) blur(10px);
    border-bottom: 1px solid var(--border);
  }
  .brand {
    display: flex;
    align-items: center;
    gap: 8px;
    font-weight: 700;
    color: var(--text);
    margin-right: 8px;
  }
  .brand:hover {
    text-decoration: none;
  }
  .logo {
    display: grid;
    place-items: center;
    width: 26px;
    height: 26px;
    border-radius: 7px;
    background: var(--accent);
    color: var(--on-accent);
  }
  nav {
    display: flex;
    gap: 2px;
  }
  nav a {
    display: flex;
    align-items: center;
    gap: 6px;
    padding: 6px 10px;
    border-radius: var(--radius-sm);
    color: var(--text-2);
    font-weight: 600;
    font-size: 0.9rem;
    min-height: 36px;
  }
  nav a:hover {
    background: var(--bg-sunk);
    text-decoration: none;
  }
  nav a.active {
    color: var(--text);
    background: var(--bg-sunk);
  }
  .conn {
    display: grid;
    place-items: center;
    width: 24px;
  }
  @media (max-width: 640px) {
    .brand span:last-child,
    nav a span,
    .new span {
      display: none;
    }
    .new {
      width: 36px;
      padding: 0;
      min-height: 36px;
    }
  }
</style>
