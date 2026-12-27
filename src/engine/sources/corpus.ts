/** Your own files (CSV and text) as a source: see src/engine/corpus.ts. */
import type { NameShape } from "../../core/names";
import type { Corpus } from "../corpus";
import { LookupRefused, type SourceImpl } from "./types";
import { clip } from "./util";

let corpus: Corpus | null = null;
/** The engine's corpus, which lookups search. */
export function useCorpus(c: Corpus | null) {
  corpus = c;
}

export const corpusSource: SourceImpl = async (q) => {
  if (!corpus) throw new LookupRefused("no corpus folder is set up");
  if (!q.q) throw new LookupRefused("needs words to search for (q): a name, an address, or words");
  const match = (q.args.match ?? "auto") as NameShape | "text" | "auto";
  const hits = corpus.search({
    q: q.q,
    collection: q.args.collection,
    file: q.args.file,
    match,
    from: q.from,
    to: q.to,
    limit: q.limit,
    minScore: q.args.min_score ? Number(q.args.min_score) : undefined,
  });
  const notes: string[] = [];
  const stats = corpus.stats();
  if (!stats.files) notes.push("There are no files in the corpus yet (Library › Files, or <data>/corpus/).");
  return {
    query: `"${q.q}"${q.args.collection ? ` in ${q.args.collection}` : ""}${match !== "auto" ? ` (${match})` : ""}`,
    notes,
    items: hits.map((h) => {
      const doc = h.file.meta;
      const where = [h.page ? `p. ${h.page}` : "", h.file.type === "text" && !h.page ? `line ${h.unit + 1}` : ""].filter(Boolean).join(", ");
      const label = h.name ?? h.address ?? clip(h.text, 80);
      return {
        title: h.row ? `${label}${h.name && h.address ? `, ${h.address}` : ""} (${doc.title}${where ? `, ${where}` : ""})` : `${doc.title}${where ? `, ${where}` : ""}: ${clip(h.text, 80)}`,
        date: h.year ?? doc.published,
        kind: doc.kind ?? "other",
        text: `${h.text}\n(${h.why}; score ${h.score}; from ${h.file.path})`,
        // Not the document's URL: every row would be one result.
        ...(doc.publisher ? { publisher: doc.publisher } : {}),
        ...(h.image ? { image: `/api/corpus/${h.file.id}/asset?path=${encodeURIComponent(h.image)}` } : doc.image ? { image: doc.image } : {}),
        // A clipping is the newspaper's: its own page is what to read.
        ...(doc.kind === "newspaper" && doc.url ? { url: doc.url } : {}),
        // A scanned book's listing: cut from its page, what was searched highlighted.
        ...(h.scan !== undefined && !h.image ? { image: `/api/corpus/${h.file.id}/listing/${h.unit}.jpg?mark=${encodeURIComponent(q.q ?? "")}` } : {}),
        data: {
          // The row's own columns, then what DecayHarness read from it (the printed page, not a PDF's).
          ...(h.row ?? {}),
          ...(h.row?.page && doc.polkadot ? { pdf_page: h.row.page } : {}),
          ...(doc.url ? { document_url: doc.url } : {}),
          ...(h.name ? { name: h.name } : {}),
          ...(h.address ? { address: h.address } : {}),
          ...(h.year ? { year: h.year } : {}),
          ...(h.page ? { page: h.page } : {}),
          score: h.score,
          why: h.why,
          file: h.file.path,
          collection: h.file.collection,
          unit: h.unit,
        },
        cite: {
          title: doc.title,
          kind: doc.kind ?? "other",
          ...(doc.url ? { url: doc.url } : {}),
          ...(doc.publisher ? { publisher: doc.publisher } : {}),
          ...(doc.published ? { published: doc.published } : {}),
          ...(doc.notes ? { notes: doc.notes } : {}),
          ...(where ? { detail: where } : {}),
        },
      };
    }),
  };
};
