<script lang="ts">
  const paths: Record<string, string> = {
    runs: "M4 6h16M4 12h10M4 18h16",
    graph: "M6 6m-2.5 0a2.5 2.5 0 1 0 5 0a2.5 2.5 0 1 0 -5 0M18 12m-2.5 0a2.5 2.5 0 1 0 5 0a2.5 2.5 0 1 0 -5 0M6 18m-2.5 0a2.5 2.5 0 1 0 5 0a2.5 2.5 0 1 0 -5 0M8.3 7.2l7.4 3.6M8.3 16.8l7.4-3.6",
    plus: "M12 5v14M5 12h14",
    play: "M7 5l12 7-12 7z",
    pause: "M8 5v14M16 5v14",
    stop: "M6 6h12v12H6z",
    x: "M6 6l12 12M18 6L6 18",
    check: "M5 12l5 5 9-10",
    back: "M15 6l-6 6 6 6",
    bot: "M12 3v3M6 9h12a2 2 0 0 1 2 2v6a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2v-6a2 2 0 0 1 2-2zM9 13h.01M15 13h.01",
    terminal: "M4 6l5 6-5 6M12 18h8",
    gate: "M12 3l8 4v5c0 5-3.5 8-8 9-4.5-1-8-4-8-9V7z",
    flag: "M5 21V4h11l-2 4 2 4H5",
    eye: "M2 12s4-7 10-7 10 7 10 7-4 7-10 7S2 12 2 12zM12 12m-3 0a3 3 0 1 0 6 0a3 3 0 1 0 -6 0",
    edit: "M4 20h4L19 9l-4-4L4 16zM14 6l4 4",
    trash: "M5 7h14M10 7V4h4v3M7 7l1 13h8l1-13",
    save: "M5 4h11l3 3v13H5zM8 4v5h7V4M8 20v-6h8v6",
    branch: "M6 3v12M6 15a3 3 0 1 0 0 6 3 3 0 0 0 0-6zM18 9a3 3 0 1 0 0-6 3 3 0 0 0 0 6zM18 9c0 6-12 3-12 6",
    commit: "M12 12m-3 0a3 3 0 1 0 6 0a3 3 0 1 0 -6 0M3 12h6M15 12h6",
    file: "M6 3h8l4 4v14H6zM14 3v4h4",
    download: "M12 4v11M7 10l5 5 5-5M5 20h14",
    code: "M9 8l-5 4 5 4M15 8l5 4-5 4",
    repeat: "M17 2l4 4-4 4M3 11V9a3 3 0 0 1 3-3h15M7 22l-4-4 4-4M21 13v2a3 3 0 0 1-3 3H3",
    layout: "M4 4h7v7H4zM13 4h7v4h-7zM13 10h7v10h-7zM4 13h7v7H4z",
    fit: "M4 9V4h5M20 9V4h-5M4 15v5h5M20 15v5h-5",
    settings: "M12 15a3 3 0 1 0 0-6 3 3 0 0 0 0 6zM19.4 15a1.7 1.7 0 0 0 .3 1.8l.1.1a2 2 0 1 1-2.8 2.8l-.1-.1a1.7 1.7 0 0 0-1.8-.3 1.7 1.7 0 0 0-1 1.5V21a2 2 0 1 1-4 0v-.1a1.7 1.7 0 0 0-1.1-1.5 1.7 1.7 0 0 0-1.8.3l-.1.1a2 2 0 1 1-2.8-2.8l.1-.1a1.7 1.7 0 0 0 .3-1.8 1.7 1.7 0 0 0-1.5-1H3a2 2 0 1 1 0-4h.1a1.7 1.7 0 0 0 1.5-1.1 1.7 1.7 0 0 0-.3-1.8l-.1-.1a2 2 0 1 1 2.8-2.8l.1.1a1.7 1.7 0 0 0 1.8.3H9a1.7 1.7 0 0 0 1-1.5V3a2 2 0 1 1 4 0v.1a1.7 1.7 0 0 0 1 1.5 1.7 1.7 0 0 0 1.8-.3l.1-.1a2 2 0 1 1 2.8 2.8l-.1.1a1.7 1.7 0 0 0-.3 1.8V9a1.7 1.7 0 0 0 1.5 1H21a2 2 0 1 1 0 4h-.1a1.7 1.7 0 0 0-1.5 1z",
    chevron: "M9 6l6 6-6 6",
    down: "M6 9l6 6 6-6",
    warn: "M12 4l9 16H3zM12 10v4M12 17h.01",
    info: "M12 12m-9 0a9 9 0 1 0 18 0a9 9 0 1 0 -18 0M12 11v5M12 8h.01",
    sun: "M12 12m-4 0a4 4 0 1 0 8 0a4 4 0 1 0 -8 0M12 2v2M12 20v2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M2 12h2M20 12h2M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4",
    moon: "M20 14.5A8.5 8.5 0 0 1 9.5 4 8.5 8.5 0 1 0 20 14.5z",
    send: "M4 12l16-8-6 16-3-7z",
    copy: "M9 9h11v11H9zM5 15H4V4h11v1",
    bolt: "M13 3L5 14h6l-1 7 8-11h-6z",
    dots: "M5 12h.01M12 12h.01M19 12h.01",
    search: "M11 11m-7 0a7 7 0 1 0 14 0a7 7 0 1 0 -14 0M21 21l-5-5",
    plan: "M9 4h6v3H9zM7 5H5v16h14V5h-2M9 12l1.5 1.5L13 11M9 17h6",
    question: "M12 12m-9 0a9 9 0 1 0 18 0a9 9 0 1 0 -18 0M9.5 9a2.5 2.5 0 1 1 3.5 2.3c-.6.3-1 .9-1 1.6V14M12 17h.01",
  };
  let { name, size = 18, stroke = 2 }: { name: string; size?: number; stroke?: number } = $props();
</script>

<svg
  width={size}
  height={size}
  viewBox="0 0 24 24"
  fill="none"
  stroke="currentColor"
  stroke-width={stroke}
  stroke-linecap="round"
  stroke-linejoin="round"
  aria-hidden="true"
  style="flex:none"
>
  <path d={paths[name] ?? paths.info} />
</svg>
