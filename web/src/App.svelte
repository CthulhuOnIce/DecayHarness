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
  import Subjects from "./routes/Subjects.svelte";
  import SubjectPage from "./routes/SubjectPage.svelte";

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
              ? `library-${router.route.tab ?? "library"}`
              : router.route.name === "subjects" || router.route.name === "subject"
                ? "subjects"
                : router.route.name === "new" && router.route.pipeline === "search"
                  ? "search"
                  : "runs",
  );
  /** The phone's bottom bar: which of its tabs is lit. */
  const bottom = $derived(section === "subjects" || section.startsWith("library") || section === "search" ? "research" : section === "settings" ? "more" : "writing");
  let more = $state(false);
  let newMenu = $state(false);
  $effect(() => {
    void router.route;
    more = false;
    newMenu = false;
  });

  const RESEARCH = [
    { href: "/subjects", icon: "flag", label: "Subjects", id: "subjects" },
    { href: "/new?pipeline=search", icon: "search", label: "Search", id: "search" },
    { href: "/library?tab=files", icon: "file", label: "Your files", id: "library-files" },
    { href: "/library?tab=maps", icon: "layout", label: "Your maps", id: "library-maps" },
    { href: "/library", icon: "copy", label: "Sources", id: "library-library" },
  ];
  const WRITING = [
    { href: "/", icon: "runs", label: "Articles", id: "runs" },
    { href: "/batches", icon: "layout", label: "Batches", id: "batches" },
    { href: "/pipelines", icon: "graph", label: "Pipelines", id: "pipelines" },
    { href: "/viewer", icon: "eye", label: "Viewer", id: "viewer" },
  ];
</script>

{#snippet links(list: { href: string; icon: string; label: string; id: string }[])}
  {#each list as l (l.id)}
    <a href={l.href} class:active={section === l.id}><Icon name={l.icon} /><span>{l.label}</span></a>
  {/each}
{/snippet}

{#snippet newItems()}
  <a href="/new"><Icon name="file" size={16} /> New article</a>
  <a href="/batches/new"><Icon name="layout" size={16} /> New batch</a>
  <a href="/new?pipeline=research-pack"><Icon name="flag" size={16} /> Research a subject (no AI)</a>
  <a href="/new?pipeline=search"><Icon name="search" size={16} /> Search (no AI)</a>
{/snippet}

<!-- Desktop: a rail with the two halves of DecayHarness. -->
<aside class="rail" aria-label="DecayHarness">
  <a class="brand" href="/" aria-label="DecayHarness home">
    <span class="logo" aria-hidden="true"><Icon name="file" size={16} stroke={2.6} /></span>
    <span>DecayHarness</span>
  </a>
  <div class="new-wrap">
    <button class="btn primary sm newbtn" onclick={() => (newMenu = !newMenu)} aria-expanded={newMenu}><Icon name="plus" size={16} /> New</button>
    {#if newMenu}<div class="menu card">{@render newItems()}</div>{/if}
  </div>
  <nav>
    <div class="group">Research</div>
    {@render links(RESEARCH)}
    <div class="group">Writing</div>
    {@render links(WRITING)}
  </nav>
  <div class="grow"></div>
  <div class="rail-foot">
    <a href="/settings" class:active={section === "settings"}><Icon name="settings" /><span>Settings</span></a>
    <div class="row foot-tools">
      <span class="conn" title={live.connected ? "Live updates connected" : "Reconnecting…"}><span class="dot {live.connected ? 'idle' : 'paused'}"></span></span>
      <button class="btn ghost icon" onclick={cycleTheme} aria-label="Theme: {theme}" title="Theme: {theme}">
        <Icon name={theme === "dark" ? "moon" : theme === "light" ? "sun" : "eye"} />
      </button>
    </div>
  </div>
</aside>

<!-- Phone: a slim header, and a bottom bar. -->
<header class="top">
  <a class="brand" href="/" aria-label="DecayHarness home">
    <span class="logo" aria-hidden="true"><Icon name="file" size={16} stroke={2.6} /></span>
    <span>DecayHarness</span>
  </a>
  <div class="grow"></div>
  <span class="conn" title={live.connected ? "Live updates connected" : "Reconnecting…"}><span class="dot {live.connected ? 'idle' : 'paused'}"></span></span>
  <button class="btn ghost icon" onclick={cycleTheme} aria-label="Theme: {theme}" title="Theme: {theme}">
    <Icon name={theme === "dark" ? "moon" : theme === "light" ? "sun" : "eye"} />
  </button>
</header>

<nav class="bottombar" aria-label="Sections">
  <a href="/subjects" class:active={bottom === "research"}><Icon name="flag" /><span>Research</span></a>
  <a href="/" class:active={bottom === "writing"}><Icon name="runs" /><span>Writing</span></a>
  <button class="plus" onclick={() => ((newMenu = !newMenu), (more = false))} aria-label="New" aria-expanded={newMenu}><Icon name="plus" size={22} /></button>
  <a href="/library?tab=files" class:active={section.startsWith("library")}><Icon name="file" /><span>Files</span></a>
  <button onclick={() => ((more = !more), (newMenu = false))} class:active={bottom === "more" || more} aria-expanded={more}><Icon name="dots" /><span>More</span></button>
</nav>
{#if newMenu || more}
  <button class="scrim" aria-label="Close" onclick={() => ((more = false), (newMenu = false))}></button>
  <div class="sheet card" role="dialog" aria-label={more ? "More" : "New"}>
    {#if newMenu}
      <div class="group">New</div>
      {@render newItems()}
    {:else}
      <div class="group">Research</div>
      {@render links(RESEARCH)}
      <div class="group">Writing</div>
      {@render links(WRITING)}
      <a href="/settings" class:active={section === "settings"}><Icon name="settings" /><span>Settings</span></a>
    {/if}
  </div>
{/if}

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
  {#key ["run", "editor", "batch", "new", "new-batch", "subject", "library"].includes(router.route.name) ? JSON.stringify(router.route) : router.route.name}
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
      <Library q={router.route.q} initialTab={router.route.tab} />
    {:else if router.route.name === "subjects"}
      <Subjects q={router.route.q} />
    {:else if router.route.name === "subject"}
      <SubjectPage id={router.route.id} />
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
  /* Desktop: the rail. */
  .rail {
    position: fixed;
    inset: 0 auto 0 0;
    width: var(--rail-w);
    z-index: 20;
    display: flex;
    flex-direction: column;
    gap: 8px;
    padding: max(12px, env(safe-area-inset-top)) 10px 12px max(10px, env(safe-area-inset-left));
    background: var(--surface);
    border-right: 1px solid var(--border);
    overflow-y: auto;
  }
  .rail nav,
  .sheet {
    display: flex;
    flex-direction: column;
    gap: 1px;
  }
  .group {
    font-size: 0.72rem;
    font-weight: 700;
    letter-spacing: 0.04em;
    text-transform: uppercase;
    color: var(--text-2);
    padding: 12px 10px 4px;
  }
  .rail nav a,
  .rail-foot a,
  .sheet a {
    display: flex;
    align-items: center;
    gap: 9px;
    padding: 7px 10px;
    border-radius: var(--radius-sm);
    color: var(--text-2);
    font-weight: 600;
    font-size: 0.9rem;
    min-height: 36px;
  }
  .rail nav a:hover,
  .rail-foot a:hover,
  .sheet a:hover {
    background: var(--bg-sunk);
    text-decoration: none;
  }
  .rail nav a.active,
  .rail-foot a.active,
  .sheet a.active {
    color: var(--text);
    background: var(--accent-soft);
  }
  .new-wrap {
    position: relative;
  }
  .newbtn {
    width: 100%;
    justify-content: center;
  }
  .menu {
    position: absolute;
    top: calc(100% + 4px);
    left: 0;
    right: -60px;
    z-index: 30;
    display: flex;
    flex-direction: column;
    padding: 6px;
    gap: 2px;
  }
  .menu a {
    display: flex;
    align-items: center;
    gap: 8px;
    padding: 8px 10px;
    border-radius: var(--radius-sm);
    color: var(--text);
    font-size: 0.9rem;
  }
  .menu a:hover {
    background: var(--bg-sunk);
    text-decoration: none;
  }
  .foot-tools {
    justify-content: space-between;
    padding: 4px 6px 0;
  }
  .brand {
    display: flex;
    align-items: center;
    gap: 8px;
    font-weight: 700;
    color: var(--text);
    padding: 4px 6px;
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
  .conn {
    display: grid;
    place-items: center;
    width: 24px;
  }
  /* Phone: header and bottom bar (hidden on desktop). */
  .top,
  .bottombar {
    display: none;
  }
  .scrim {
    position: fixed;
    inset: 0;
    z-index: 25;
    background: rgb(0 0 0 / 0.25);
    border: 0;
  }
  .sheet {
    position: fixed;
    left: 8px;
    right: 8px;
    bottom: calc(var(--bar-h) + env(safe-area-inset-bottom) + 8px);
    z-index: 30;
    padding: 6px 8px 10px;
    max-height: 70vh;
    overflow-y: auto;
  }
  .sheet a {
    min-height: 44px;
  }
  @media (max-width: 899px) {
    .rail {
      display: none;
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
    .bottombar {
      position: fixed;
      left: 0;
      right: 0;
      bottom: 0;
      z-index: 30;
      display: grid;
      grid-template-columns: repeat(5, 1fr);
      align-items: center;
      height: calc(var(--bar-h) + env(safe-area-inset-bottom));
      padding: 0 max(4px, env(safe-area-inset-right)) env(safe-area-inset-bottom) max(4px, env(safe-area-inset-left));
      background: color-mix(in srgb, var(--surface) 94%, transparent);
      backdrop-filter: saturate(1.4) blur(10px);
      border-top: 1px solid var(--border);
    }
    .bottombar a,
    .bottombar button {
      display: flex;
      flex-direction: column;
      align-items: center;
      justify-content: center;
      gap: 2px;
      height: 100%;
      min-height: 44px;
      border: 0;
      background: none;
      color: var(--text-2);
      font: inherit;
      font-size: 0.68rem;
      font-weight: 600;
    }
    .bottombar a:hover {
      text-decoration: none;
    }
    .bottombar .active {
      color: var(--accent-text);
    }
    .bottombar .plus {
      justify-self: center;
      width: 48px;
      height: 48px;
      min-height: 0;
      border-radius: 50%;
      background: var(--accent);
      color: var(--on-accent);
    }
  }
</style>
