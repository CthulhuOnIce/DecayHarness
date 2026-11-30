/** Automatic graph layout with dagre (kept apart so dagre only loads with the graph views). */
import { Graph, layout } from "@dagrejs/dagre";
import { type GPipeline, NODE_W, happyOutcome, nodeHeight, stageOrder } from "./graph-model";

/** Auto layout (left to right). Positions in `fixed` are kept. */
export function autoLayout(g: GPipeline, fixed: Record<string, [number, number]> = {}, direction: "LR" | "TB" = "LR"): Record<string, [number, number]> {
  const dg = new Graph({ multigraph: true });
  dg.setGraph({ rankdir: direction, nodesep: 40, ranksep: 70, edgesep: 14, marginx: 10, marginy: 10 });
  dg.setDefaultEdgeLabel(() => ({}));
  const order = stageOrder(g);
  const byId = new Map(g.stages.map((s) => [s.id, s]));
  for (const id of order) {
    const s = byId.get(id)!;
    dg.setNode(id, { width: NODE_W, height: nodeHeight(s) });
  }
  // Forward edges only (by happy-path order) so loops don't distort ranks;
  // the happy path gets extra weight so it lays out as a straight line.
  const rank = new Map(order.map((id, i) => [id, i]));
  for (const s of g.stages) {
    const happy = happyOutcome(s);
    for (const [o, t] of Object.entries(s.on)) {
      if (!byId.has(t)) continue;
      if ((rank.get(t) ?? 0) > (rank.get(s.id) ?? 0)) dg.setEdge(s.id, t, { weight: o === happy ? 8 : 1, minlen: 1 }, `${s.id}:${o}`);
    }
  }
  layout(dg);
  const out: Record<string, [number, number]> = {};
  for (const id of order) {
    if (fixed[id]) out[id] = fixed[id];
    else {
      const n = dg.node(id) as { x: number; y: number; width: number; height: number };
      out[id] = [Math.round(n.x - n.width / 2), Math.round(n.y - n.height / 2)];
    }
  }
  return out;
}

