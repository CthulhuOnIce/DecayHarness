<script lang="ts">
  /** Loop-back edge: drops into a lane under the graph and returns to its target. */
  import { BaseEdge, type EdgeProps } from "@xyflow/svelte";

  let { id, sourceX, sourceY, targetX, targetY, data, style, markerEnd, label, labelStyle, interactionWidth }: EdgeProps = $props();

  const OFF = 18;
  const R = 10;

  function rounded(pts: [number, number][]): string {
    let d = `M ${pts[0][0]} ${pts[0][1]}`;
    for (let i = 1; i < pts.length - 1; i++) {
      const [px, py] = pts[i - 1];
      const [x, y] = pts[i];
      const [nx, ny] = pts[i + 1];
      const r = Math.min(R, Math.hypot(x - px, y - py) / 2, Math.hypot(nx - x, ny - y) / 2);
      const ax = x - Math.sign(x - px) * r;
      const ay = y - Math.sign(y - py) * r;
      const bx = x + Math.sign(nx - x) * r;
      const by = y + Math.sign(ny - y) * r;
      d += ` L ${ax} ${ay} Q ${x} ${y} ${bx} ${by}`;
    }
    const last = pts[pts.length - 1];
    return d + ` L ${last[0]} ${last[1]}`;
  }

  const lane = $derived(Number((data as { lane?: number } | undefined)?.lane ?? Math.max(sourceY, targetY) + 60));
  const path = $derived(
    rounded([
      [sourceX, sourceY],
      [sourceX + OFF, sourceY],
      [sourceX + OFF, lane],
      [targetX - OFF, lane],
      [targetX - OFF, targetY],
      [targetX, targetY],
    ]),
  );
</script>

<BaseEdge {id} {path} {style} {markerEnd} {label} {labelStyle} {interactionWidth} labelX={(sourceX + targetX) / 2} labelY={lane} />
