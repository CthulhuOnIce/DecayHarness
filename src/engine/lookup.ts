/**
 * Lookups: one of the sources (src/engine/sources) run for a run's subject,
 * through the shared cache, with its citable results saved to the source
 * library and written to the article's DOSSIER.md. Used by lookup stages (no
 * agent), by agents (decay_lookup) and by MCP clients (lookup).
 */
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { asBundle, pageName, shapesOf } from "../core/bundle";
import { type VarValue, expandTemplate } from "../core/hydrate";
import { type BBox, type Pos, bboxOf, centerOf } from "../core/geo";
import { SOURCE_CATALOG, type SourceInfo, describeSources, resolveSource, sourceInfo } from "../core/lookups";
import type { Place } from "../core/place";
import type { Run, Subject } from "../core/types";
import { DOSSIER_FILE } from "./article";
import type { HttpCache } from "./cache";
import type { Library } from "./library";
import type { SettingsStore } from "./settings";
import { type FormattedItem, type LookupContext, type LookupQuery, LookupRefused, SOURCE_IMPLS, formatLookup } from "./sources";

export interface SourceStatus extends SourceInfo {
  enabled: boolean;
  /** For a source that needs a key: whether it's set. */
  keySet?: boolean;
}

export interface LookupOutcome {
  source: string;
  title: string;
  query: string;
  items: FormattedItem[];
  notes: string[];
  /** The source failed (the service, the network). */
  error?: string;
  /** It couldn't be done as asked (no place, no key, turned off). */
  refused?: boolean;
  markdown: string;
  ms: number;
}

export interface LookupDeps {
  cache: HttpCache;
  library: Library;
  settings: SettingsStore;
  /** The run's place (place.json), built if it hasn't been. */
  placeOf: (run: Run) => Promise<Place | null>;
  /** The run's article files. */
  bundleOf: (run: Run) => string;
}

const DOSSIER_HEAD =
  "# Dossier\n\nWhat DecayHarness looked up for this article, without an agent: aerial photos, records, newspapers, photographs. " +
  "Every result is a candidate. Check that it is about this subject before you use it, and cite it like any source (most are in the library already).\n";

export class Lookups {
  constructor(private deps: LookupDeps) {}

  catalog(): SourceStatus[] {
    const s = this.deps.settings.get();
    return SOURCE_CATALOG.map((info) => ({
      ...info,
      enabled: !s.disabledSources?.includes(info.id),
      ...(info.key ? { keySet: [info.key, ...(info.alsoNeeds ?? [])].every((k) => !!this.deps.settings.key(k)) } : {}),
    }));
  }

  /**
   * Look something up. `args` are the caller's (q, lat, lon, radius, from, to,
   * limit and the source's own); what they leave out comes from the run's
   * subject and place.
   */
  async run(sourceId: string, args: Record<string, unknown>, run: Run | null, opts: { subject?: Subject; subjectIndex?: number; patient?: boolean } = {}): Promise<LookupOutcome> {
    const started = Date.now();
    sourceId = resolveSource(sourceId) ?? sourceId;
    const info = sourceInfo(sourceId);
    const done = (o: Omit<LookupOutcome, "markdown" | "ms" | "source" | "title">): LookupOutcome => {
      const out = { ...o, source: sourceId, title: info?.title ?? sourceId, ms: Date.now() - started };
      return {
        ...out,
        markdown: info
          ? formatLookup(info, o.query, o.items, { notes: o.notes, error: o.error })
          : `There's no source called "${sourceId}". The sources (call with \`source\` set to an id; several at once with a list):\n\n${describeSources()}\n\nExample: { "source": "indiana_aerials" } looks up the subject's place; { "source": ["shaard", "wikidata"], "q": "Palace Theater" } searches by name.`,
      };
    };
    if (!info) return done({ query: "", items: [], notes: [], error: `unknown source "${sourceId}"; the sources are ${SOURCE_CATALOG.map((s) => s.id).join(", ")}`, refused: true });
    if (this.deps.settings.get().disabledSources?.includes(sourceId)) return done({ query: "", items: [], notes: [], error: "this source is turned off (Settings › Sources)", refused: true });
    let q: LookupQuery;
    try {
      q = await this.query(info, args, run, opts);
    } catch (err) {
      return done({ query: "", items: [], notes: [], error: (err as Error).message, refused: true });
    }
    try {
      const extra: string[] = [];
      const res = await SOURCE_IMPLS[sourceId]!(q, { ...this.context(), note: (t) => extra.push(t), ...(opts.patient ? { patient: true } : {}) });
      const items: FormattedItem[] = res.items;
      if (info.citable !== false)
        for (const it of items) {
          // A transcription isn't a source (what it was made from is): it stays out of the library.
          if (!it.url || it.cite) continue;
          try {
            const saved = this.deps.library.upsert(
              { title: it.title, url: it.url, kind: it.kind, published: it.date, author: it.author, publisher: it.publisher, notes: [it.license, it.image && it.image !== it.url ? `Image: ${it.image}` : ""].filter(Boolean).join(". ") || undefined, text: it.text },
              "lookup",
            );
            if (saved) it.libraryId = saved.id;
          } catch {}
        }
      return done({ query: res.query, items, notes: [...(q.args._placed ? [String(q.args._placed)] : []), ...(res.notes ?? []), ...extra] });
    } catch (err) {
      const refused = err instanceof LookupRefused;
      return done({ query: describe(q), items: [], notes: [], error: (err as Error).message, refused });
    }
  }

  /** The source's way of reaching the web: the shared cache, with keys kept out of it. */
  private context(): LookupContext {
    const get: LookupContext["get"] = async (url, o = {}) => {
      const cacheUrl = o.secret ? url.split(encodeURIComponent(o.secret)).join("KEY").split(o.secret).join("KEY") : undefined;
      const r = await this.deps.cache.get(url, "web", { timeoutMs: o.timeoutMs ?? 30_000, cacheUrl, headers: o.headers });
      return { status: r.status, body: r.body, fromCache: r.fromCache, ...(r.retryAfter ? { retryAfter: r.retryAfter } : {}) };
    };
    return {
      get,
      json: async (url, o) => {
        const r = await get(url, o);
        const host = (() => {
          try {
            return new URL(url).host;
          } catch {
            return url;
          }
        })();
        if (r.status >= 400) {
          let msg = r.body.replace(/<[^>]*>/g, " ").replace(/\s+/g, " ").trim().slice(0, 160);
          try {
            const j = JSON.parse(r.body);
            msg = String(j?.error?.message ?? j?.error_message ?? j?.message ?? msg);
          } catch {}
          const wait = r.retryAfter ? ` (retry after ${r.retryAfter} s)` : "";
          if (r.status === 429) throw new Error(`${host} is rate-limiting requests from this network (HTTP 429); try again later${wait}`);
          if (r.status >= 500) throw new Error(`${host} is having trouble (HTTP ${r.status}); try again later${wait}`);
          throw new Error(`${host} answered HTTP ${r.status}${msg ? `: ${msg}` : ""}`);
        }
        try {
          return JSON.parse(r.body);
        } catch {
          throw new Error(`${host} didn't answer with JSON`);
        }
      },
      key: (name) => this.deps.settings.key(name),
    };
  }

  /** The query: the caller's arguments, then the subject and its place. */
  private async query(info: SourceInfo, raw: Record<string, unknown>, run: Run | null, opts: { subject?: Subject; subjectIndex?: number }): Promise<LookupQuery> {
    const args: Record<string, string> = {};
    for (const [k, v] of Object.entries(raw)) if (v !== undefined && v !== null && v !== "" && typeof v !== "object") args[k] = String(v);
    if (raw.params && typeof raw.params === "object") for (const [k, v] of Object.entries(raw.params as Record<string, unknown>)) if (v !== undefined && v !== null && v !== "") args[k] = String(v);
    const num = (k: string) => (args[k] !== undefined && Number.isFinite(Number(args[k])) ? Number(args[k]) : undefined);
    const subject = opts.subject ?? (run ? (run.meta?.subjects?.[opts.subjectIndex ?? 0] ?? { name: run.title }) : undefined);
    if (subject?.address && !args.address && run) args.address = subject.address;
    const region = this.deps.settings.get().region;
    if (region) args._region = region;
    if (args.address) args.address = this.withRegion(args.address);
    const q: LookupQuery = {
      q: args.q ?? subject?.name,
      radius: num("radius"),
      from: num("from"),
      to: num("to"),
      // Your files are local and cheap: a directory search across editions needs more than a page of results.
      // "all": every result the source has, page after page. A number: at most that many. Neither: one page
      // (your files are local and cheap, so more of them).
      limit: /^(all|every|max)$/i.test(String(args.limit ?? "")) ? Infinity : Math.max(1, num("limit") ?? (info.id === "corpus" ? 50 : 8)),
      args,
    };
    if (info.id === "geocode") {
      const a = args.q ?? args.address ?? subject?.address;
      q.q = a ? this.withRegion(a) : undefined;
    }
    const wantsPlace = info.needs.includes("place");
    if (wantsPlace) {
      const lat = num("lat");
      const lon = num("lon");
      if (lat !== undefined && lon !== undefined) q.center = [lon, lat];
      else if (run) {
        const p = await this.placeFor(run, subject, opts.subjectIndex ?? 0);
        if (p) {
          q.center = p.center;
          q.bbox = p.bbox ?? undefined;
          if (p.note) args._placed = p.note;
        }
      } else if (args.address) {
        const g = await this.geocode(args.address);
        if (g) q.center = g;
      }
      // A source that needs a place and has none: say so (one that can search words instead will).
      if (!q.center && !info.needs.includes("text")) throw new LookupRefused(`needs a place: the subject has no footprint, place or address that could be placed; give lat and lon`);
    }
    return q;
  }

  /** Where a subject is: its page's shapes, the run's place (the first subject), or its address, geocoded. */
  private async placeFor(run: Run, subject: Subject | undefined, index: number): Promise<{ center: Pos; bbox?: BBox | null; note?: string } | null> {
    try {
      const b = asBundle(JSON.parse(this.deps.bundleOf(run) || "{}"));
      const page = b.pages.find((p) => subject && pageName(p).toLowerCase() === subject.name.toLowerCase()) ?? (index === 0 ? b.pages[0] : undefined);
      const shapes = page ? shapesOf(page).map((s) => s.geometry).filter(Boolean) : [];
      const c = shapes.length ? centerOf(shapes) : null;
      if (c) return { center: c, bbox: bboxOf(shapes) };
    } catch {}
    if (index === 0) {
      const p = await this.deps.placeOf(run).catch(() => null);
      if (p?.center) return { center: p.center, bbox: p.bbox && p.source !== "geocode" ? p.bbox : null };
    }
    if (subject?.address) {
      const g = await this.geocode(subject.address);
      if (g) return { center: g, note: `Placed by its address (${this.withRegion(subject.address)}), geocoded.` };
    }
    return null;
  }

  private withRegion(address: string): string {
    const region = this.deps.settings.get().region;
    return region && !address.includes(",") ? `${address}, ${region}` : address;
  }

  private async geocode(address: string): Promise<Pos | null> {
    try {
      const r = await SOURCE_IMPLS.geocode!({ q: this.withRegion(address), limit: 1, args: {} }, this.context());
      const d = r.items[0]?.data as { lat?: number; lon?: number } | undefined;
      return d?.lat !== undefined && d?.lon !== undefined ? [d.lon, d.lat] : null;
    } catch {
      return null;
    }
  }

  /** Add (or replace) a section of the run's DOSSIER.md. */
  dossier(run: Run, heading: string, markdown: string): void {
    if (!run.workspace || !existsSync(run.workspace)) return;
    const file = join(run.workspace, DOSSIER_FILE);
    let text = existsSync(file) ? readFileSync(file, "utf8") : DOSSIER_HEAD;
    const h = `## ${heading.replace(/\n/g, " ").trim()}`;
    const section = `${h}\n\n${markdown.replace(/^\*\*[^\n]*\*\*:[^\n]*\n\n/, "").trim()}\n`;
    const at = text.indexOf(`\n${h}\n`);
    if (at >= 0) {
      const next = text.indexOf("\n## ", at + h.length + 1);
      text = text.slice(0, at + 1) + section + (next >= 0 ? text.slice(next) : "");
    } else text = `${text.trimEnd()}\n\n${section}`;
    writeFileSync(file, text);
  }
}

function describe(q: LookupQuery): string {
  return [q.q ? `"${q.q}"` : null, q.center ? `at ${q.center[1].toFixed(5)}, ${q.center[0].toFixed(5)}` : null].filter(Boolean).join(" ");
}

/**
 * ${subject.name}, ${subject.address}, ${subject.kind}, ${run.title}, ${region},
 * pipeline and run variables, a for_each value, filters (${term:quote}) in a
 * lookup stage's args.
 */
export function expandArgs(args: Record<string, string | number | boolean>, vars: Record<string, VarValue>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(args)) {
    if (typeof v !== "string") {
      out[k] = v;
      continue;
    }
    // Unknown or empty variables become nothing; an argument left empty is dropped (the source's default applies).
    const s = expandTemplate(v, (name) => vars[name])
      .replace(/""/g, "")
      .replace(/\s+/g, " ")
      .trim();
    if (s) out[k] = s;
  }
  return out;
}
