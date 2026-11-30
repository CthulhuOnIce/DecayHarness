<script lang="ts">
  /**
   * The subject's footprint on today's map (OpenStreetMap tiles), with what the
   * Decaynet site's map showed around it in each snapshot year.
   */
  import { onDestroy } from "svelte";
  import type { Place } from "$core/place";

  let { place, shapes = [], site = null, height = 280 }: { place: Place | null; shapes?: unknown[]; site?: string | null; height?: number } = $props();

  let el = $state<HTMLDivElement>();
  let map: import("leaflet").Map | null = null;
  let L: typeof import("leaflet") | null = null;
  let layer: import("leaflet").LayerGroup | null = null;
  let failed = $state("");
  const years = $derived([...new Set((place?.snapshots ?? []).map((s) => s.at.slice(0, 4)))]);
  let year = $state<string | null>(null);
  $effect(() => {
    if (!year || !years.includes(year)) year = years[0] ?? null;
  });

  const subjectShapes = $derived(shapes.length ? shapes : (place?.subject.shapes ?? []));
  const hasAnything = $derived(subjectShapes.length > 0 || !!place?.center);

  async function ensure() {
    if (map || !el) return;
    try {
      L = (await import("leaflet")).default ?? (await import("leaflet"));
      await import("leaflet/dist/leaflet.css");
      map = L.map(el, { zoomControl: true, attributionControl: true, scrollWheelZoom: false });
      L.tileLayer("https://tile.openstreetmap.org/{z}/{x}/{y}.png", {
        maxZoom: 20,
        maxNativeZoom: 19,
        attribution: '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a>',
      }).addTo(map);
      layer = L.layerGroup().addTo(map);
      draw();
    } catch (err) {
      failed = (err as Error).message;
    }
  }

  const esc = (s: unknown) => String(s ?? "").replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]!);

  function draw() {
    if (!map || !L || !layer) return;
    layer.clearLayers();
    const bounds = L.latLngBounds([]);
    for (const f of (place?.features.features ?? []) as { geometry: GeoJSON.Geometry; properties: Record<string, any> }[]) {
      const p = f.properties ?? {};
      if (year && Array.isArray(p.years) && !p.years.includes(year)) continue;
      const street = p.kind === "street";
      const color = p.color || (street ? "#7a7f87" : p.kind === "district" ? "#8b6fd6" : "#a0703c");
      const g = L.geoJSON(f as GeoJSON.Feature, {
        style: {
          color,
          weight: street ? 4 : p.kind === "district" ? 1.5 : 1.5,
          opacity: p.ghost ? 0.45 : 0.9,
          dashArray: p.ghost ? "4 4" : p.kind === "district" ? "6 4" : undefined,
          fillOpacity: p.kind === "district" ? 0.04 : p.ghost ? 0.08 : 0.28,
        },
        pointToLayer: (_f, ll) => L!.circleMarker(ll, { radius: 5, color, weight: 1.5, fillOpacity: 0.6 }),
      });
      const link = site && p.slug ? `<br><a href="${esc(site)}/e/${encodeURIComponent(p.slug)}" target="_blank" rel="noopener">${esc(p.slug)}</a>` : "";
      g.bindPopup(`<strong>${esc(p.name ?? "(unnamed)")}</strong><br>${esc(p.kind)}${p.status_label ? ` · ${esc(p.status_label)}` : ""}${p.ghost ? " · gone" : ""}${p.tenant && p.tenant !== p.name ? `<br>${esc(p.tenant)}` : ""}${link}`);
      g.addTo(layer);
    }
    for (const s of subjectShapes) {
      try {
        const g = L.geoJSON(s as GeoJSON.Geometry, {
          style: { color: "#e0482f", weight: 3, fillOpacity: 0.35 },
          pointToLayer: (_f, ll) => L!.circleMarker(ll, { radius: 7, color: "#e0482f", weight: 3, fillOpacity: 0.5 }),
        });
        g.bindPopup(`<strong>${esc(place?.subject.name ?? "The subject")}</strong>`);
        g.addTo(layer);
        bounds.extend(g.getBounds());
      } catch {}
    }
    for (const s of place?.linkedShapes ?? []) {
      try {
        const g = L.geoJSON(s as GeoJSON.Geometry, { style: { color: "#e0482f", weight: 2, dashArray: "5 4", fillOpacity: 0.15 } });
        g.bindPopup(`<strong>${esc(place?.via?.target)}</strong><br>${esc(place?.subject.name)} ${esc(place?.via?.predicate?.replace(/_/g, " "))} it`);
        g.addTo(layer);
        bounds.extend(g.getBounds());
      } catch {}
    }
    if (!subjectShapes.length && !place?.linkedShapes?.length && place?.center) {
      const ll = L.latLng(place.center[1], place.center[0]);
      L.circleMarker(ll, { radius: 7, color: "#e0482f", weight: 3, fillOpacity: 0.5 })
        .bindPopup(`<strong>${esc(place.subject.name)}</strong><br>${place.source === "geocode" ? `geocoded: ${esc(place.geocode?.label)}` : ""}`)
        .addTo(layer);
      bounds.extend(ll);
    }
    if (bounds.isValid()) map.fitBounds(bounds.pad(subjectShapes.length || place?.linkedShapes?.length ? 2.5 : 0), { maxZoom: 18 });
    if (!subjectShapes.length && !place?.linkedShapes?.length && place?.center) map.setView([place.center[1], place.center[0]], 17);
  }

  $effect(() => {
    void year;
    void subjectShapes;
    void place;
    if (hasAnything) void ensure().then(draw);
  });

  onDestroy(() => map?.remove());
</script>

{#if hasAnything}
  <div class="placemap">
    <div class="map" bind:this={el} style="height:{height}px"></div>
    {#if failed}<p class="small muted">The map didn't load: {failed}</p>{/if}
    {#if years.length > 1}
      <div class="years" role="group" aria-label="Year">
        <span class="small muted">The site's map in</span>
        {#each years as y (y)}
          <button class="chip" class:on={year === y} onclick={() => (year = y)}>{y}</button>
        {/each}
      </div>
    {/if}
    {#if place?.via}<p class="small muted note">Placed by its link: {place.via.predicate.replace(/_/g, " ")} <b>{place.via.target}</b> (dashed).</p>{/if}
    {#if place?.notes.length}
      {#each place.notes as n (n)}<p class="small muted note">{n}</p>{/each}
    {/if}
  </div>
{:else}
  <p class="small muted">No footprint or address to place on the map.</p>
{/if}

<style>
  .placemap {
    display: grid;
    gap: 6px;
  }
  .map {
    width: 100%;
    border-radius: var(--radius-sm);
    border: 1px solid var(--border);
    background: var(--bg-sunk);
    z-index: 0;
  }
  .years {
    display: flex;
    gap: 6px;
    align-items: center;
    flex-wrap: wrap;
  }
  .chip.on {
    background: var(--accent);
    color: var(--on-accent);
    border-color: var(--accent);
  }
  .note {
    margin: 0;
  }
</style>
