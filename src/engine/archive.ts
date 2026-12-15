/**
 * A scanned book from the Internet Archive as one of your files: give its link (or identifier) and
 * DecayHarness downloads its OCR with every word's place on the page (the `_djvu.xml`), keeps it in
 * the corpus folder as one edition, and reads it into listings with the directory parser. Each
 * listing keeps its scan page and its words' boxes, so a result shows the printed listing cropped
 * from the scan, with what matched highlighted. Where a book has no word positions, its full text
 * (`_djvu.txt`) is used instead: the listings, without pages or crops.
 *
 * The folder: <corpus>/<collection>/<identifier>/
 *   ia.json         what the Archive says about it, and each scan page's size
 *   lines.json.gz   the OCR: [scan, text, [x0,y0,x1,y1 per word]] per line, in reading order
 *   source.json     what it is, for citing (title, publisher, year, link): yours to edit
 *   pages/          scan pages fetched for crops, kept
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { RawLine, WordBox } from "../core/directory-text";
import { download, mb } from "./maps/download";

export interface ArchiveInfo {
  identifier: string;
  title: string;
  year?: string;
  publisher?: string;
  url: string;
  /** Each scan page's size in the OCR's pixels. */
  pages: [number, number][];
  /** "xml": word positions; "text": the full text only. */
  ocr: "xml" | "text";
  file: string;
}

export interface ArchiveJob {
  identifier: string;
  state: "fetching" | "downloading" | "reading" | "indexing" | "done" | "failed";
  progress: number;
  message: string;
  error?: string;
  file?: string;
}

/** "https://archive.org/details/gary-city-directory-1922-images/page/n5" → "gary-city-directory-1922-images". */
export function archiveIdentifier(input: string): string {
  const s = input.trim();
  const m = /archive\.org\/(?:details|download|stream|embed|metadata)\/([^/?#\s]+)/i.exec(s);
  const id = m ? decodeURIComponent(m[1]!) : s;
  if (!/^[A-Za-z0-9][\w.-]{1,100}$/.test(id)) throw new Error(`“${input}” isn't an Internet Archive link or identifier`);
  return id;
}

export const isArchiveFolder = (dir: string) => existsSync(join(dir, "ia.json")) && existsSync(join(dir, "lines.json.gz"));

/** Read the stored OCR back as lines, with their words' boxes. */
export function readArchiveLines(dir: string): RawLine[] {
  const raw = JSON.parse(new TextDecoder().decode(Bun.gunzipSync(readFileSync(join(dir, "lines.json.gz"))))) as [number, string, number[]?][];
  return raw.map(([scan, text, flat]) => {
    if (!flat?.length) return { text, scan };
    const words = text.split(" ");
    const boxes: WordBox[] = [];
    for (let k = 0; k < words.length && k * 4 + 3 < flat.length; k++) boxes.push({ text: words[k]!, x0: flat[k * 4]!, y0: flat[k * 4 + 1]!, x1: flat[k * 4 + 2]!, y1: flat[k * 4 + 3]! });
    return { text, scan, boxes };
  });
}

const decode = (s: string) =>
  s
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)))
    .replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCodePoint(parseInt(n, 16)))
    .replace(/&amp;/g, "&");

/**
 * The OCR of a `_djvu.xml`: its lines in reading order, each word with its box (djvu gives
 * left,bottom,right,top; kept as x0,y0 top-left, x1,y1 bottom-right), and each page's size.
 */
export function parseDjvuXml(xml: string): { pages: [number, number][]; lines: [number, string, number[]][] } {
  const pages: [number, number][] = [];
  const lines: [number, string, number[]][] = [];
  const objects = xml.split(/<OBJECT\b/).slice(1);
  objects.forEach((obj, scan) => {
    const w = Number(/\bwidth="(\d+)"/.exec(obj)?.[1] ?? 0);
    const h = Number(/\bheight="(\d+)"/.exec(obj)?.[1] ?? 0);
    pages.push([w, h]);
    for (const lm of obj.matchAll(/<LINE>([\s\S]*?)<\/LINE>/g)) {
      const words: string[] = [];
      const flat: number[] = [];
      for (const wm of lm[1]!.matchAll(/<WORD\s+coords="(\d+),(\d+),(\d+),(\d+)[^"]*"[^>]*>([\s\S]*?)<\/WORD>/g)) {
        const t = decode(wm[5]!).replace(/\s+/g, "");
        if (!t) continue;
        words.push(t);
        const [l, b, r, tp] = [Number(wm[1]), Number(wm[2]), Number(wm[3]), Number(wm[4])];
        flat.push(l, Math.min(tp, b), r, Math.max(tp, b));
      }
      if (words.length) lines.push([scan, words.join(" "), flat]);
    }
  });
  return { pages, lines };
}

const yearOf = (s: unknown) => /\b(1[6-9]\d\d|20\d\d)\b/.exec(String(s ?? ""))?.[1];
const first = (v: unknown) => (Array.isArray(v) ? v[0] : v) as string | undefined;

export class ArchiveImports {
  readonly jobs = new Map<string, ArchiveJob>();

  constructor(
    private corpusDir: string,
    private reindex: () => void,
    private fetchFn: typeof fetch = fetch,
  ) {}

  /** Where an identifier's folder is (in the "archive" collection unless one is given). */
  folder(identifier: string, collection = "archive") {
    return join(this.corpusDir, collection.replace(/[^\w.\- ]+/g, "_") || "archive", identifier);
  }

  /** Import a book from the Archive: in the background, its progress in `jobs`. */
  start(input: string, opts: { collection?: string; title?: string; published?: string; kind?: string; notes?: string } = {}): ArchiveJob {
    const identifier = archiveIdentifier(input);
    const running = this.jobs.get(identifier);
    if (running && !["done", "failed"].includes(running.state)) return running;
    const job: ArchiveJob = { identifier, state: "fetching", progress: 0, message: "Asking the Internet Archive about it…" };
    this.jobs.set(identifier, job);
    void this.run(job, opts).catch((err) => {
      job.state = "failed";
      job.error = (err as Error).message;
      job.message = `Couldn't add it: ${job.error}`;
    });
    return job;
  }

  private async run(job: ArchiveJob, opts: { collection?: string; title?: string; published?: string; kind?: string; notes?: string }) {
    const id = job.identifier;
    const res = await this.fetchFn(`https://archive.org/metadata/${encodeURIComponent(id)}`);
    if (!res.ok) throw new Error(`the Internet Archive answered ${res.status}`);
    const meta = (await res.json()) as { metadata?: Record<string, unknown>; files?: { name: string; size?: string; format?: string }[]; is_dark?: boolean };
    if (!meta.metadata || !meta.files) throw new Error(`no item “${id}” on the Internet Archive`);
    const xmlFile = meta.files.find((f) => /_djvu\.xml$/i.test(f.name));
    const txtFile = meta.files.find((f) => /_djvu\.txt$/i.test(f.name));
    const file = xmlFile ?? txtFile;
    if (!file) throw new Error("it has no OCR text (no _djvu.xml or _djvu.txt): the Archive hasn't read this item's scans");
    const dir = this.folder(id, opts.collection);
    mkdirSync(dir, { recursive: true });
    // Not a .txt: the corpus would read it as a file of its own before the book is ready.
    const local = join(dir, xmlFile ? "ocr_djvu.xml" : "ocr_djvu.text");
    job.state = "downloading";
    const size = Number(file.size) || undefined;
    job.message = `Downloading its OCR${size ? ` (${mb(size)})` : ""}…`;
    await download(this.fetchFn, `https://archive.org/download/${encodeURIComponent(id)}/${file.name.split("/").map(encodeURIComponent).join("/")}`, local, {
      size,
      progress: (p, got, total) => {
        job.progress = p * 0.8;
        job.message = `Downloading its OCR… ${mb(got)}${total ? ` of ${mb(total)}` : ""}`;
      },
    });
    job.state = "reading";
    job.message = "Reading the pages…";
    const text = readFileSync(local, "utf8");
    let pages: [number, number][] = [];
    let lines: [number, string, number[]?][];
    if (xmlFile) {
      const parsed = parseDjvuXml(text);
      pages = parsed.pages;
      lines = parsed.lines;
    } else {
      // No word positions: the text's lines, each page one scan (form feeds, where it has them).
      let scan = 0;
      lines = [];
      for (const l of text.split(/\n/)) {
        if (l.includes("\f")) scan++;
        const t = l.replace(/\f/g, "").trim();
        if (t) lines.push([scan, t]);
      }
    }
    writeFileSync(join(dir, "lines.json.gz"), Bun.gzipSync(new TextEncoder().encode(JSON.stringify(lines))));
    const m = meta.metadata;
    const title = opts.title || first(m.title) || id;
    const info: ArchiveInfo = {
      identifier: id,
      title,
      ...(yearOf(first(m.date)) || yearOf(first(m.year)) || yearOf(title) ? { year: yearOf(first(m.date)) ?? yearOf(first(m.year)) ?? yearOf(title) } : {}),
      ...(first(m.publisher) ? { publisher: first(m.publisher) } : {}),
      url: `https://archive.org/details/${id}`,
      pages,
      ocr: xmlFile ? "xml" : "text",
      file: file.name,
    };
    writeFileSync(join(dir, "ia.json"), `${JSON.stringify(info, null, 2)}\n`);
    const source = join(dir, "source.json");
    if (!existsSync(source))
      writeFileSync(
        source,
        `${JSON.stringify(
          {
            title,
            kind: opts.kind || "directory",
            ...(info.publisher ? { publisher: info.publisher } : {}),
            ...((opts.published ?? info.year) ? { published: opts.published ?? info.year } : {}),
            url: info.url,
            notes: opts.notes || `Scanned by the Internet Archive (${id}); OCR read into listings by DecayHarness.`,
          },
          null,
          2,
        )}\n`,
      );
    job.state = "indexing";
    job.progress = 0.85;
    job.message = `Indexing ${lines.length.toLocaleString("en-US")} lines…`;
    this.reindex();
    job.state = "done";
    job.progress = 1;
    job.file = id;
    job.message = `Added ${title}${pages.length ? `: ${pages.length} pages` : ""}.`;
  }

  /**
   * A scan page for crops: fetched from the Archive once (its `page/n<k>.jpg`) and kept in the
   * folder's pages/.
   */
  async page(dir: string, scan: number): Promise<string> {
    const p = join(dir, "pages", `n${scan}.jpg`);
    if (existsSync(p)) return p;
    const info = JSON.parse(readFileSync(join(dir, "ia.json"), "utf8")) as ArchiveInfo;
    mkdirSync(join(dir, "pages"), { recursive: true });
    const res = await this.fetchFn(`https://archive.org/download/${encodeURIComponent(info.identifier)}/page/n${scan}.jpg`);
    if (!res.ok) throw new Error(`the Internet Archive answered ${res.status} for scan page ${scan}`);
    const buf = Buffer.from(await res.arrayBuffer());
    if (buf[0] !== 0xff || buf[1] !== 0xd8) throw new Error(`the Internet Archive sent no picture for scan page ${scan}`);
    writeFileSync(p, buf);
    return p;
  }
}

/**
 * A listing cut from its scan page, the words that match `marks` (names, addresses: what was
 * searched) highlighted. Kept in the book's crops/ folder once made.
 */
export async function cropListing(
  l: { dir: string; scan: number; page: [number, number]; boxes: WordBox[] },
  marks: string[],
  pagePath: (dir: string, scan: number) => Promise<string>,
): Promise<Buffer> {
  const { default: sharp } = await import("sharp");
  const { markMatches } = await import("../core/names");
  const key = Bun.hash(JSON.stringify([l.scan, l.boxes.map((b) => [b.x0, b.y0]), [...marks].sort()])).toString(36);
  const cached = join(l.dir, "crops", `${l.scan}-${key}.jpg`);
  if (existsSync(cached)) return readFileSync(cached);
  const src = await pagePath(l.dir, l.scan);
  const img = sharp(src);
  const meta = await img.metadata();
  const W = meta.width ?? 0;
  const H = meta.height ?? 0;
  const scale = l.page[0] ? W / l.page[0] : 1;
  if (!l.boxes.length || !W) throw new Error("this listing has no place on its scan");
  const lineH = Math.max(...l.boxes.map((b) => b.y1 - b.y0)) * scale;
  const pad = Math.max(6, Math.round(lineH * 0.6));
  const x0 = Math.max(0, Math.floor(Math.min(...l.boxes.map((b) => b.x0)) * scale) - pad * 2);
  const y0 = Math.max(0, Math.floor(Math.min(...l.boxes.map((b) => b.y0)) * scale) - pad);
  const x1 = Math.min(W, Math.ceil(Math.max(...l.boxes.map((b) => b.x1)) * scale) + pad * 2);
  const y1 = Math.min(H, Math.ceil(Math.max(...l.boxes.map((b) => b.y1)) * scale) + pad);
  const w = Math.max(1, x1 - x0);
  const h = Math.max(1, y1 - y0);
  // Which words to mark: the spans markMatches finds in the words as printed, mapped back to their boxes.
  let text = "";
  const at: number[] = [];
  for (const b of l.boxes) {
    at.push(text.length);
    text += `${b.text} `;
  }
  const spans = marks.length ? markMatches(text, marks) : [];
  const rects = l.boxes
    .filter((_, k) => spans.some(([s, e]) => at[k]! < e && at[k]! + l.boxes[k]!.text.length > s))
    .map((b) => {
      const rx = Math.round(b.x0 * scale) - x0 - 2;
      const ry = Math.round(b.y0 * scale) - y0 - 2;
      return `<rect x="${rx}" y="${ry}" width="${Math.round((b.x1 - b.x0) * scale) + 4}" height="${Math.round((b.y1 - b.y0) * scale) + 4}" rx="3" fill="#ffd400" fill-opacity="0.38" stroke="#e08a00" stroke-width="2"/>`;
    });
  let out = sharp(src).extract({ left: x0, top: y0, width: w, height: h });
  if (rects.length) out = out.composite([{ input: Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}">${rects.join("")}</svg>`), top: 0, left: 0 }]);
  const buf = await out.jpeg({ quality: 86 }).toBuffer();
  mkdirSync(join(l.dir, "crops"), { recursive: true });
  writeFileSync(cached, buf);
  return buf;
}
