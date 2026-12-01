/**
 * A run's article folder: where its agents write the Decaynet bundle and the
 * images file. DecayHarness reads these files after every submission, checks
 * them, and keeps each version as a revision.
 *
 *   <articles>/<slug>-<id>/
 *     bundle.json      the page bundle being written
 *     images.md        every image as a remote URL with source, date, description
 *     FORMAT.md        how a bundle is written (for agents)
 *     VOCABULARY.md    the site's ids (for agents)
 *     seed.json        the bundle the run started from, when it rewrites a page
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { asBundle, starterBundle } from "../core/bundle";
import type { Subject } from "../core/types";

export const BUNDLE_FILE = "bundle.json";
export const IMAGES_FILE = "images.md";
export const FORMAT_FILE = "FORMAT.md";
export const VOCAB_FILE = "VOCABULARY.md";
export const SEED_FILE = "seed.json";

export const IMAGES_TEMPLATE = `<!--
Images of the subject, one per heading, linked (never downloaded):

## Image 1

![What it shows, year](https://example.org/photo.jpg)

**Source URL**: https://example.org/record-page
**Taken Date**: c. 1925
**Description**: What it shows, the collection and catalog number, the credit and rights.

Photographs of the subject only: no maps, locators or aerials. Leave this
file without entries if no photograph can be found.
-->
`;

export function slugify(s: string, max = 32): string {
  return (
    s
      .toLowerCase()
      .normalize("NFKD")
      .replace(/[̀-ͯ]/g, "")
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, max)
      .replace(/-+$/, "") || "article"
  );
}

/** "<slug>-<short id>": says what it is, and never clashes. */
export function articleDirName(title: string, id: string): string {
  return `${slugify(title, 40)}-${id.slice(-6)}`;
}

export function prepareArticle(opts: {
  root: string;
  runId: string;
  title: string;
  seed?: unknown;
  seedImages?: string;
  subjects?: Subject[];
  format: string;
  vocabulary: string;
}): string {
  const dir = join(resolve(opts.root), articleDirName(opts.title, opts.runId));
  mkdirSync(dir, { recursive: true });
  const bundle = opts.seed ? withSubjects(asBundle(opts.seed), opts.subjects ?? []) : starterBundle(opts.subjects?.length ? opts.subjects : [{ name: opts.title }]);
  if (!existsSync(join(dir, BUNDLE_FILE))) writeFileSync(join(dir, BUNDLE_FILE), JSON.stringify(bundle, null, 2) + "\n");
  if (opts.seed && !existsSync(join(dir, SEED_FILE))) writeFileSync(join(dir, SEED_FILE), JSON.stringify(opts.seed, null, 2) + "\n");
  if (!existsSync(join(dir, IMAGES_FILE))) writeFileSync(join(dir, IMAGES_FILE), opts.seedImages?.trim() ? opts.seedImages.trim() + "\n" : IMAGES_TEMPLATE);
  writeArticleDocs(dir, opts.format, opts.vocabulary);
  return dir;
}

/** A seed plus a starter page for every subject it doesn't have yet (one writer, several articles). */
function withSubjects(b: ReturnType<typeof asBundle>, subjects: Subject[]) {
  const have = new Set(b.pages.map((p) => String(p.name ?? "").toLowerCase()));
  const missing = subjects.filter((s) => !have.has(s.name.toLowerCase()));
  return missing.length ? { ...b, pages: [...b.pages, ...starterBundle(missing).pages] } : b;
}

export const PLACE_FILE = "PLACE.md";
export const PLACE_JSON = "place.json";
/** What lookups found for the article (lookup stages and decay_lookup). */
export const DOSSIER_FILE = "DOSSIER.md";

/** The reference files agents read (refreshed on every start, so a new vocabulary reaches them). */
export function writeArticleDocs(dir: string, format: string, vocabulary: string) {
  if (!existsSync(dir)) return;
  writeFileSync(join(dir, FORMAT_FILE), format);
  writeFileSync(join(dir, VOCAB_FILE), vocabulary);
}

export interface ArticleFiles {
  bundle: string;
  images: string;
  /** False when the folder (or bundle.json) is gone. */
  exists: boolean;
}

export function readArticle(dir: string): ArticleFiles {
  const read = (f: string) => {
    try {
      return readFileSync(join(dir, f), "utf8");
    } catch {
      return null;
    }
  };
  const bundle = dir ? read(BUNDLE_FILE) : null;
  const images = dir ? read(IMAGES_FILE) : null;
  return { bundle: bundle ?? "", images: stripTemplate(images ?? ""), exists: bundle !== null };
}

/** The template comment isn't part of the images file's content. */
export function stripTemplate(images: string): string {
  return images.replace(/<!--[\s\S]*?-->/g, "").trim();
}

export function writeBundle(dir: string, text: string) {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, BUNDLE_FILE), text);
}

export function truncateMiddle(s: string, max: number): string {
  if (s.length <= max) return s;
  const half = Math.floor((max - 60) / 2);
  return `${s.slice(0, half)}\n\n… [${s.length - 2 * half} characters omitted] …\n\n${s.slice(-half)}`;
}

/** Resolve a path written in a pipeline (relative to the pipelines folder). */
export function resolveFrom(base: string, p: string): string {
  return resolve(base, p);
}

export { dirname };
