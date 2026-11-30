// A tiny stand-in for a Decaynet site's read-only API, around Gary's 700 block of Broadway.
// Used by scripts/screenshots.mjs (and handy for trying the place features): bun scripts/fake-decaynet.ts [port]
const B = (w: number, s: number, e: number, n: number) => ({ type: "Polygon", coordinates: [[[w, s], [e, s], [e, n], [w, n], [w, s]]] });
const features = [
  { type: "Feature", geometry: { type: "LineString", coordinates: [[-87.33725, 41.5985], [-87.33725, 41.6035]] }, properties: { id: "s1", slug: "broadway", kind: "street", name: "Broadway" } },
  { type: "Feature", geometry: { type: "LineString", coordinates: [[-87.3410, 41.6012], [-87.3330, 41.6012]] }, properties: { id: "s2", slug: "7th-avenue", kind: "street", name: "7th Avenue" } },
  { type: "Feature", geometry: B(-87.3385, 41.5990, -87.3360, 41.6030), properties: { id: "d1", slug: "downtown-gary", kind: "district", name: "Downtown Gary", color: "#8b6fd6" } },
  { type: "Feature", geometry: B(-87.33700, 41.60135, -87.33665, 41.60160), properties: { id: "b2", slug: "hotel-gary", kind: "building", name: "Hotel Gary", status: "restored", status_label: "Restored", tenant: "Genesis Towers", color: "#2f9e55" } },
  { type: "Feature", geometry: B(-87.33700, 41.60085, -87.33670, 41.60105), properties: { id: "b3", slug: "kresge-building", kind: "building", name: "Kresge Building", status: "abandoned", status_label: "Abandoned", color: "#e0782f" } },
  { type: "Feature", geometry: B(-87.33785, 41.60080, -87.33755, 41.60110), properties: { id: "b4", slug: "gary-state-bank", kind: "building", name: "Gary State Bank", status: "vacant", status_label: "Vacant", color: "#d9a21b", ghost: false } },
];
const pages = [
  { slug: "broadway", name: "Broadway", kind: "street" },
  { slug: "hotel-gary", name: "Hotel Gary", kind: "building" },
  { slug: "kresge-building", name: "Kresge Building", kind: "building" },
  { slug: "downtown-gary", name: "Downtown Gary", kind: "district" },
  { slug: "rapp-and-rapp", name: "Rapp & Rapp", kind: "organization" },
];
Bun.serve({
  port: Number(process.argv[2] ?? 7400),
  fetch(req) {
    const u = new URL(req.url);
    const json = (v: unknown) => Response.json(v);
    if (u.pathname === "/api/vocabulary") return json({ kinds: [], conditions: [] });
    if (u.pathname === "/api/snapshot") {
      const yr = Number(u.searchParams.get("at")!.slice(0, 4));
      return json({ type: "FeatureCollection", features: features.filter((f) => !(f.properties.slug === "gary-state-bank" && yr < 1930)) });
    }
    if (u.pathname === "/api/geocode") return json([{ lon: -87.3369, lat: 41.6010, display_name: "791 Broadway, Gary, Indiana", exact: true }]);
    if (u.pathname === "/api/search") {
      const q = (u.searchParams.get("q") ?? "").toLowerCase().replace(/-/g, " ");
      return json(pages.filter((p) => p.name.toLowerCase().includes(q.split(" ")[0]!)).map((p) => ({ ...p, matched_name: p.name })));
    }
    if (u.pathname === "/api/bundle") return json({ decaynet_bundle: 1, pages: [{ id: "6b0f0a8e-1111-4222-8333-444455556666", slug: u.searchParams.get("slugs"), name: "Palace Theater", kind: "building", from: "2025", shapes: [{ role: "footprint", geometry: B(-87.33710, 41.60110, -87.33675, 41.60130) }], article: { body: "A theater on Broadway.", status: "stub" } }] });
    return new Response("not found", { status: 404 });
  },
});
console.log(`fake decaynet on :${process.argv[2] ?? 7400}`);
