<script lang="ts">
  import { yaml as yamlLang } from "@codemirror/lang-yaml";
  import { type Diagnostic as CmDiagnostic, linter, lintGutter } from "@codemirror/lint";
  import { Compartment, EditorState } from "@codemirror/state";
  import { EditorView, keymap } from "@codemirror/view";
  import type { Diagnostic } from "$core/graph";
  import { basicSetup } from "codemirror";
  import { onDestroy, onMount } from "svelte";

  let {
    value,
    diagnostics = [],
    onchange,
    onsave,
    jumpTo = null,
  }: {
    value: string;
    diagnostics?: Diagnostic[];
    onchange: (v: string) => void;
    onsave?: () => void;
    /** Set to a 1-based line to scroll there. */
    jumpTo?: { line: number; n: number } | null;
  } = $props();

  let host: HTMLDivElement;
  let view: EditorView | null = null;
  let latestDiags: Diagnostic[] = [];
  const lintComp = new Compartment();

  const theme = EditorView.theme({
    "&": { height: "100%", fontSize: "13px", backgroundColor: "var(--surface)", color: "var(--text)" },
    ".cm-scroller": { fontFamily: "var(--mono)", lineHeight: "1.55" },
    ".cm-gutters": { backgroundColor: "var(--surface-2)", color: "var(--text-3)", borderRight: "1px solid var(--border)" },
    ".cm-activeLine": { backgroundColor: "color-mix(in srgb, var(--accent) 6%, transparent)" },
    ".cm-activeLineGutter": { backgroundColor: "color-mix(in srgb, var(--accent) 10%, transparent)" },
    ".cm-cursor": { borderLeftColor: "var(--text)" },
    "&.cm-focused .cm-selectionBackground, .cm-selectionBackground": { backgroundColor: "color-mix(in srgb, var(--accent) 22%, transparent) !important" },
    ".cm-tooltip": { backgroundColor: "var(--surface)", border: "1px solid var(--border)", color: "var(--text)" },
    ".cm-panels": { backgroundColor: "var(--surface-2)", color: "var(--text)" },
  });

  function toCm(state: EditorState): CmDiagnostic[] {
    const out: CmDiagnostic[] = [];
    const lines = state.doc.lines;
    for (const d of latestDiags) {
      if (!d.line) continue;
      const line = state.doc.line(Math.min(Math.max(d.line, 1), lines));
      const from = Math.min(line.from + Math.max((d.col ?? 1) - 1, 0), line.to);
      let to = line.to;
      if (d.endLine && d.endLine <= lines) {
        const el = state.doc.line(d.endLine);
        to = Math.min(el.from + Math.max((d.endCol ?? 1) - 1, 0), el.to);
      }
      if (to <= from) to = line.to;
      out.push({ from, to: Math.max(to, from), severity: d.severity, message: d.message });
    }
    return out;
  }

  const lintExt = () => linter((v) => toCm(v.state), { delay: 0 });

  onMount(() => {
    view = new EditorView({
      parent: host,
      state: EditorState.create({
        doc: value,
        extensions: [
          basicSetup,
          yamlLang(),
          theme,
          lintGutter(),
          lintComp.of(lintExt()),
          EditorView.lineWrapping,
          keymap.of([
            {
              key: "Mod-s",
              preventDefault: true,
              run: () => {
                onsave?.();
                return true;
              },
            },
          ]),
          EditorView.updateListener.of((u) => {
            if (u.docChanged) onchange(u.state.doc.toString());
          }),
        ],
      }),
    });
  });

  onDestroy(() => view?.destroy());

  // External edits (graph/forms) replace the document; keep the cursor near where it was.
  $effect(() => {
    const v = value;
    if (!view) return;
    const cur = view.state.doc.toString();
    if (cur === v) return;
    const sel = Math.min(view.state.selection.main.head, v.length);
    view.dispatch({ changes: { from: 0, to: cur.length, insert: v }, selection: { anchor: sel } });
  });

  $effect(() => {
    latestDiags = diagnostics;
    view?.dispatch({ effects: lintComp.reconfigure(lintExt()) });
  });

  $effect(() => {
    if (!jumpTo || !view) return;
    const line = view.state.doc.line(Math.min(Math.max(jumpTo.line, 1), view.state.doc.lines));
    view.dispatch({ selection: { anchor: line.from }, effects: EditorView.scrollIntoView(line.from, { y: "center" }) });
    view.focus();
  });
</script>

<div class="yaml" bind:this={host}></div>

<style>
  .yaml {
    height: 100%;
    min-height: 300px;
    border: 1px solid var(--border);
    border-radius: var(--radius);
    overflow: hidden;
    background: var(--surface);
  }
  .yaml :global(.cm-editor) {
    height: 100%;
  }
  .yaml :global(.cm-editor.cm-focused) {
    outline: none;
  }
</style>
