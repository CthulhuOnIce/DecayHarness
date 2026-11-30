<script lang="ts">
  import type { Diagnostic } from "$core/graph";
  import {
    Background,
    BackgroundVariant,
    Controls,
    type Connection,
    type Edge,
    MarkerType,
    type Node,
    SvelteFlow,
  } from "@xyflow/svelte";
  import "@xyflow/svelte/dist/style.css";
  import { type GPipeline, isBack, nodeHeight, outcomeColor, primary, stageOrder, visibleOutcomes } from "../lib/graph-model";
  import { autoLayout } from "../lib/graph-layout";
  import LaneEdge from "./LaneEdge.svelte";
  import StageNode, { type LiveInfo, type StageNodeData } from "./StageNode.svelte";

  let {
    graph,
    editable = false,
    selected = null,
    diagnostics = [],
    live,
    edgeCounts,
    onselect,
    onconnect,
    onremoveedge,
    onremovestage,
    onmove,
    onselectedge,
  }: {
    graph: GPipeline;
    editable?: boolean;
    selected?: string | null;
    diagnostics?: Diagnostic[];
    live?: Record<string, LiveInfo>;
    /** "from:outcome" -> times taken */
    edgeCounts?: Record<string, number>;
    onselect?: (id: string | null) => void;
    onconnect?: (from: string, outcome: string, to: string) => void;
    onremoveedge?: (from: string, outcome: string) => void;
    onremovestage?: (id: string) => void;
    onmove?: (positions: Record<string, [number, number]>) => void;
    onselectedge?: (from: string, outcome: string) => void;
  } = $props();

  const nodeTypes = { stage: StageNode };
  const edgeTypes = { lane: LaneEdge };

  let nodes = $state.raw<Node<StageNodeData>[]>([]);
  let edges = $state.raw<Edge[]>([]);

  const diagByStage = $derived.by(() => {
    const m = new Map<string, "error" | "warning">();
    for (const d of diagnostics) {
      if (!d.stage) continue;
      if (d.severity === "error") m.set(d.stage, "error");
      else if (d.severity === "warning" && !m.has(d.stage)) m.set(d.stage, "warning");
    }
    return m;
  });

  // Rebuild nodes/edges from the pipeline whenever it (or live status) changes.
  $effect(() => {
    // Read-only views hide unrouted error/exhausted handles to keep nodes compact.
    const shown: GPipeline = { ...graph, stages: graph.stages.map((s) => ({ ...s, outcomes: visibleOutcomes(s, editable) })) };
    const pos = autoLayout(shown, graph.layout);
    const order = stageOrder(shown);
    const ids = new Set(shown.stages.map((s) => s.id));
    nodes = shown.stages.map((s) => ({
      id: s.id,
      type: "stage",
      position: { x: pos[s.id]?.[0] ?? 0, y: pos[s.id]?.[1] ?? 0 },
      selected: s.id === selected,
      draggable: editable,
      data: {
        stage: s,
        isStart: s.id === graph.start,
        diag: diagByStage.get(s.id) ?? null,
        live: live?.[s.id],
        editable,
      },
    }));
    // Loop-backs run in lanes under the lowest node so they never cross a stage.
    const bottom = Math.max(0, ...shown.stages.map((s) => (pos[s.id]?.[1] ?? 0) + nodeHeight(s)));
    let lane = 0;
    const out: Edge[] = [];
    for (const s of shown.stages) {
      for (const [o, t] of Object.entries(s.on)) {
        if (!ids.has(t)) continue;
        const key = `${s.id}:${o}`;
        const count = edgeCounts?.[key] ?? 0;
        const color = outcomeColor(o);
        const back = isBack(order, s.id, t) || (pos[t]?.[0] ?? 0) <= (pos[s.id]?.[0] ?? 0);
        out.push({
          id: key,
          source: s.id,
          sourceHandle: o,
          target: t,
          targetHandle: "in",
          label: count ? `${o} ×${count}` : o,
          type: back ? "lane" : "smoothstep",
          data: back ? { lane: bottom + 30 + lane++ * 22 } : undefined,
          style: `stroke:${color};stroke-width:${count ? 2.4 : 1.6};${primary(o) ? "" : "stroke-dasharray:5 4;"}${live && !count ? "opacity:.4;" : ""}`,
          labelStyle: `color:${color}`,
          markerEnd: { type: MarkerType.ArrowClosed, color, width: 16, height: 16 } as unknown as string,
          deletable: editable,
          selectable: editable,
        });
      }
    }
    edges = out;
  });

  // Phones: a whole pipeline fitted into 360px is unreadable, so open zoomed in
  // on where the action is (the current stage, else the start) and let the
  // user pan and pinch from there.
  const narrow = typeof matchMedia !== "undefined" && matchMedia("(max-width: 700px)").matches;
  const focusIds = $derived.by(() => {
    const order = stageOrder(graph);
    const cur = live ? Object.entries(live).find(([, v]) => v?.current)?.[0] : undefined;
    const at = Math.max(0, order.indexOf(cur ?? graph.start ?? order[0] ?? ""));
    return order.slice(at, at + 1);
  });
  const fitOptions = $derived(
    narrow && focusIds.length ? { padding: 0.35, maxZoom: 0.95, minZoom: 0.75, nodes: focusIds.map((id) => ({ id })) } : { padding: 0.15, maxZoom: 1.1 },
  );

  function handleConnect(c: Connection) {
    if (!editable || !c.sourceHandle) return;
    onconnect?.(c.source, c.sourceHandle, c.target);
  }
</script>

<div class="graph" class:readonly={!editable}>
  <SvelteFlow
    bind:nodes
    bind:edges
    {nodeTypes}
    {edgeTypes}
    fitView
    fitViewOptions={fitOptions}
    minZoom={0.2}
    maxZoom={1.8}
    nodesDraggable={editable}
    nodesConnectable={editable}
    elementsSelectable={true}
    deleteKey={editable ? ["Delete", "Backspace"] : null}
    proOptions={{ hideAttribution: true }}
    onnodeclick={({ node }) => onselect?.(node.id)}
    onpaneclick={() => onselect?.(null)}
    onedgeclick={({ edge }) => {
      const [from, outcome] = edge.id.split(":");
      onselectedge?.(from, outcome);
    }}
    onconnect={handleConnect}
    ondelete={({ nodes: ns, edges: es }) => {
      for (const e of es) {
        const [from, outcome] = e.id.split(":");
        if (!ns.some((n) => n.id === from)) onremoveedge?.(from, outcome);
      }
      for (const n of ns) onremovestage?.(n.id);
    }}
    onnodedragstop={({ nodes: moved }) => {
      if (!editable || !onmove) return;
      const all: Record<string, [number, number]> = {};
      for (const n of nodes) all[n.id] = [n.position.x, n.position.y];
      for (const n of moved) all[n.id] = [n.position.x, n.position.y];
      onmove(all);
    }}
  >
    <Background variant={BackgroundVariant.Dots} gap={18} size={1.2} />
    <Controls showLock={false} />
  </SvelteFlow>
</div>

<style>
  .graph {
    position: relative;
    width: 100%;
    height: 100%;
    min-height: 320px;
    background: var(--bg);
    --xy-background-color: var(--bg);
    --xy-background-pattern-color: var(--border-strong);
    --xy-edge-label-background-color: var(--surface);
    --xy-edge-label-color: var(--text-2);
    --xy-controls-button-background-color: var(--surface);
    --xy-controls-button-background-color-hover: var(--surface-2);
    --xy-controls-button-color: var(--text);
    --xy-controls-button-border-color: var(--border);
    --xy-node-background-color: transparent;
    --xy-node-border: none;
    --xy-node-boxshadow-selected: none;
    --xy-selection-background-color: color-mix(in srgb, var(--accent) 10%, transparent);
    --xy-selection-border: 1px dotted var(--accent);
  }
  .graph :global(.svelte-flow__node-stage) {
    padding: 0;
    border: 0;
    background: transparent;
    width: auto;
    border-radius: 10px;
  }
  .graph :global(.svelte-flow__edge-text) {
    font: 600 10.5px var(--mono);
  }
  .graph :global(.svelte-flow__edge.selected .svelte-flow__edge-path) {
    stroke-width: 3.2 !important;
    filter: drop-shadow(0 0 3px var(--accent));
  }
  .graph :global(.svelte-flow__controls) {
    box-shadow: var(--shadow);
    border-radius: 8px;
    overflow: hidden;
  }
  .graph :global(.svelte-flow__controls-button svg) {
    fill: var(--text);
  }
</style>
