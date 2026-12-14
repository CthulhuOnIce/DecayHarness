/**
 * Your maps (src/engine/maps/library.ts) inside the regular map lookups: the Sanborn lookup returns
 * your Sanborn books' sheets at the place, the historic maps lookup your other maps, the aerial
 * photos lookup your aerials (the county's 1978, 1980, 1998 flights), each cropped at the place,
 * north up, alongside what the online sources have. Not a lookup of its own.
 */
import type { MapKind, MapLibrary } from "../maps/library";
import type { LookupItem, LookupQuery } from "./types";
import { inYears } from "./util";

let library: MapLibrary | null = null;
/** The engine's map library, which the map lookups crop. */
export function useMaps(l: MapLibrary | null) {
  library = l;
}

/** Where a crop is served (same origin as the app, so the token cookie goes with it). */
export const cropUrl = (file: string) => `/api/maps/crops/${file}`;

/** Your maps of these kinds that show the lookup's place, cropped there. */
export async function yourMaps(q: LookupQuery, kind: MapKind, radius: number): Promise<{ items: LookupItem[]; notes: string[] }> {
  const items: LookupItem[] = [];
  const notes: string[] = [];
  if (!library || !q.center) return { items, notes };
  const [lon, lat] = q.center;
  for (const { map, sheet } of library.at(lon, lat)) {
    if (map.kind !== kind) continue;
    try {
      const crop = await library.crop(sheet, lon, lat, radius);
      if (!crop) continue;
      const year = map.year ?? sheet.depicts;
      const sheetLabel = map.sheets.length > 1 ? `sheet ${sheet.name.replace(/\.[^.]+$/, "")}` : "";
      const title = [map.title, sheetLabel].filter(Boolean).join(", ");
      const kindOf = kind === "aerial" ? "photograph" : "map";
      items.push({
        title,
        date: year,
        url: cropUrl(crop.file),
        image: cropUrl(crop.file),
        kind: kindOf,
        ...(map.license ? { license: map.license } : {}),
        publisher: "Your maps",
        text: [map.description, map.citation ? `Cite: ${map.citation}` : "", `A crop of ${radius * 2} m around the place, north up.`].filter(Boolean).join("\n"),
        data: { yours: true, mapId: map.id, sheet: sheet.name, file: crop.path, ...(sheet.depicts ? { depicts: sheet.depicts } : {}) },
        cite: { title, kind: kindOf, ...(year ? { published: year } : {}), ...(map.citation ? { notes: map.citation } : {}) },
      });
    } catch (err) {
      notes.push(`${map.title}, ${sheet.name}: ${(err as Error).message}`);
    }
  }
  return { items: inYears(items, q), notes };
}
