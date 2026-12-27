/** The source registry: every source in the catalog (src/core/lookups.ts) and the code that looks things up in it. */
import { SOURCE_CATALOG, type SourceInfo } from "../../core/lookups";
import { indianaAerials, naip } from "./aerials";
import { commons, flickr, streetview } from "./photos";
import { geocode, garyHeritage, lakeCountyParcels, shaard } from "./records";
import { internetArchive, locNewspapers, wikidata, wikipedia } from "./texts";
import { loc, sanborn } from "./loc";
import { corpusSource } from "./corpus";
import { allmaps, hoosierChronicles, indianaParcelHistory, openHistoricalMap } from "./history";
import { dpla, hathitrust, nrhp, usgsTopo } from "./more";
export { useCorpus } from "./corpus";
export { cropUrl, useMaps, yourMaps } from "./mymaps";
import type { LookupItem, SourceImpl } from "./types";
import { clip } from "./util";

export * from "./types";

export const SOURCE_IMPLS: Record<string, SourceImpl> = {
  indiana_aerials: indianaAerials,
  naip,
  streetview,
  commons,
  flickr,
  sanborn,
  loc,
  loc_newspapers: locNewspapers,
  internet_archive: internetArchive,
  wikipedia,
  wikidata,
  shaard,
  gary_heritage_survey: garyHeritage,
  lake_county_parcels: lakeCountyParcels,
  geocode,
  allmaps,
  openhistoricalmap: openHistoricalMap,
  indiana_parcel_history: indianaParcelHistory,
  hoosier_chronicles: hoosierChronicles,
  corpus: corpusSource,
  usgs_topo: usgsTopo,
  nrhp,
  dpla,
  hathitrust,
};

// Every catalog entry has code, and the other way round.
for (const s of SOURCE_CATALOG) if (!SOURCE_IMPLS[s.id]) throw new Error(`source ${s.id} has no implementation`);
for (const id of Object.keys(SOURCE_IMPLS)) if (!SOURCE_CATALOG.some((s) => s.id === id)) throw new Error(`source ${id} is not in the catalog`);

export interface FormattedItem extends LookupItem {
  /** The library entry it was saved as, for agents to cite or read. */
  libraryId?: string;
}

/** A lookup's results as markdown, for the dossier, the conversation and agents. */
export function formatLookup(info: SourceInfo, query: string, items: FormattedItem[], opts: { notes?: string[]; error?: string; textChars?: number } = {}): string {
  const head = `**${info.title}**: ${query}`;
  if (opts.error) return `${head}\n\nFailed: ${opts.error}`;
  if (!items.length) return `${head}\n\nNothing found.${opts.notes?.length ? `\n\n${opts.notes.join(" ")}` : ""}`;
  const lines = items.map((it, i) => {
    const meta = [it.date, it.distance !== undefined ? `${it.distance} m away` : null, it.author, it.license].filter(Boolean).join(" · ");
    // Titles are links (the URL stays in the markdown for agents, out of the way for people).
    const title = it.url ? `**[${it.title.replace(/[[\]]/g, "")}](${it.url})**` : `**${it.title}**`;
    const out = [`${i + 1}. ${title}${meta ? ` (${meta})` : ""}${it.image && it.image !== it.url ? ` · [image](${it.image})` : ""}`];
    if (it.libraryId) out.push(`   Library: \`${it.libraryId}\``);
    if (it.text) out.push(`   > ${clip(it.text, opts.textChars ?? 900).replace(/\n/g, "\n   > ")}`);
    return out.join("\n");
  });
  return [head, `${items.length} result${items.length === 1 ? "" : "s"}${info.citable === false ? "" : "; each is a candidate: check it is about this subject before using it"}.`, lines.join("\n"), ...(opts.notes?.length ? [`_${opts.notes.join(" ")}_`] : [])].join("\n\n");
}
