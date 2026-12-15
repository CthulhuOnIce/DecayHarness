/**
 * The Library of Congress beyond newspapers: its Sanborn fire insurance map
 * atlases (with their street indexes and sheets), and the general catalogue
 * (photographs, maps, HABS drawings, manuscripts, books).
 */
import type { LookupItem, LookupQuery, SourceImpl } from "./types";
import { LookupRefused } from "./types";
import { allPages, clip, first, inYears, stripHtml, yearOf } from "./util";
import { yourMaps } from "./mymaps";

const STATES: Record<string, string> = {
  AL: "Alabama", AK: "Alaska", AZ: "Arizona", AR: "Arkansas", CA: "California", CO: "Colorado", CT: "Connecticut", DE: "Delaware", DC: "District of Columbia",
  FL: "Florida", GA: "Georgia", HI: "Hawaii", ID: "Idaho", IL: "Illinois", IN: "Indiana", IA: "Iowa", KS: "Kansas", KY: "Kentucky", LA: "Louisiana", ME: "Maine",
  MD: "Maryland", MA: "Massachusetts", MI: "Michigan", MN: "Minnesota", MS: "Mississippi", MO: "Missouri", MT: "Montana", NE: "Nebraska", NV: "Nevada",
  NH: "New Hampshire", NJ: "New Jersey", NM: "New Mexico", NY: "New York", NC: "North Carolina", ND: "North Dakota", OH: "Ohio", OK: "Oklahoma", OR: "Oregon",
  PA: "Pennsylvania", RI: "Rhode Island", SC: "South Carolina", SD: "South Dakota", TN: "Tennessee", TX: "Texas", UT: "Utah", VT: "Vermont", VA: "Virginia",
  WA: "Washington", WV: "West Virginia", WI: "Wisconsin", WY: "Wyoming",
};

/** "IN" or "indiana" → "indiana" (the Library's facet value). */
export function stateName(s: string | undefined): string | undefined {
  const t = s?.trim().replace(/\.$/, "");
  if (!t) return undefined;
  return (STATES[t.toUpperCase()] ?? t).toLowerCase();
}

/** The town and state for a lookup: given, from the address ("791 Broadway, Gary, IN 46402"), or from Settings' region. */
export function townOf(q: LookupQuery): { city?: string; state?: string } {
  const parts = (q.args.address ?? "")
    .split(",")
    .map((x) => x.trim())
    .filter(Boolean);
  const region = (q.args._region ?? "").split(",").map((x) => x.trim());
  const fromAddress = parts.length >= 2 ? { city: parts[1], state: parts[2]?.replace(/\s*\d{5}(-\d{4})?$/, "") } : {};
  return {
    city: q.args.city ?? fromAddress.city ?? (region[0] || undefined) ?? q.args.q,
    state: stateName(q.args.state ?? fromAddress.state ?? region[1]),
  };
}

const LOC = "https://www.loc.gov";
const title = (s: string) => s.replace(/\b\w/g, (c) => c.toUpperCase());
const pad4 = (n: number) => String(n).padStart(4, "0");

interface LocFile {
  mimetype?: string;
  url?: string;
}

export const sanborn: SourceImpl = async (q, ctx) => {
  // Your own Sanborn books (Workbench exports) that show the place, cropped there. `mine: only` for just
  // those (they're local: at once), `mine: skip` for just the Library of Congress's atlases.
  const mine = q.args.mine === "skip" ? { items: [], notes: [] } : await yourMaps(q, "sanborn", Number(q.args.pad) || 80);
  if (q.args.mine === "only") return { query: "your Sanborn books at the place", items: mine.items, notes: mine.notes };
  const { city, state } = townOf(q);
  if (!city) {
    if (mine.items.length) return { query: "your Sanborn books at the place", items: mine.items, notes: mine.notes };
    throw new LookupRefused("needs a town: give `city` (and `state`), an address with its town, or set where the subjects are in Settings › Sources");
  }
  const p = new URLSearchParams({ q: city, fo: "json", at: "results,pagination" });
  if (state) p.set("fa", `location_state:${state}`);
  // In date order, so paging neither repeats nor skips an atlas (see locNewspapers).
  p.set("sb", "date");
  // Every atlas of the town, however many pages the search runs to.
  const found = await allPages(Infinity, 100, async (page, size) => {
    p.set("c", String(size));
    p.set("sp", String(page + 1));
    const d = await ctx.json<{ results?: Record<string, any>[]; pagination?: { next?: string | null; of?: number } }>(`${LOC}/collections/sanborn-maps/?${p}`, { timeoutMs: 60_000 });
    return { items: d.results ?? [], more: !!d.pagination?.next, total: d.pagination?.of };
  }, ctx);
  const want = city.toLowerCase();
  const atlases = found.items
    .filter((r) => [r.location_city].flat().some((c: unknown) => String(c).toLowerCase() === want) || String(r.title ?? "").toLowerCase().includes(`from ${want},`))
    .sort((a, b) => String(a.date).localeCompare(String(b.date)));
  const sheet = Number(q.args.sheet) || undefined;
  const picked = inYears(
    atlases.map((r) => ({ r, date: String(r.date ?? "") })),
    q,
  ).slice(0, Math.max(q.limit, 20));
  const items: LookupItem[] = new Array(picked.length);
  const one = async (i: number) => {
    const { r } = picked[i]!;
    const url = String(r.url ?? r.id).replace(/^http:/, "https:");
    let notes: string[] = [];
    let files: { name: string; image?: string; sp: number }[] = [];
    let viewer: string | undefined;
    let read = false;
    try {
      const it = await ctx.json<{ item?: { notes?: string[] }; resources?: { url?: string; files?: LocFile[][] }[] }>(`${url}${url.includes("?") ? "&" : "?"}fo=json`, { timeoutMs: 60_000 });
      notes = (it.item?.notes ?? []).map(String);
      const res = it.resources?.[0];
      viewer = res?.url;
      files = (res?.files ?? []).map((f, k) => {
        const jp2 = f.find((x) => x.mimetype === "image/jp2")?.url ?? f[0]?.url ?? "";
        const jpgs = f.filter((x) => x.mimetype === "image/jpeg").map((x) => x.url!);
        return { name: jp2.replace(/.*\//, "").replace(/\.\w+$/, ""), image: jpgs.find((u) => u.includes("pct:25")) ?? jpgs.at(-1), sp: k + 1 };
      });
      read = true;
    } catch (err) {
      notes = [`(Couldn't read the atlas's details: ${(err as Error).message})`];
    }
    const vol = /vol\.?\s*(\d+)/i.exec(notes.join(" "))?.[1];
    const count = /(\d+)\s+sheet/i.exec(notes.join(" "))?.[1];
    const index = files.filter((f) => /-ind\d*[a-z]?$/i.test(f.name) || /-key$/i.test(f.name));
    const theSheet = sheet ? files.find((f) => new RegExp(`-${pad4(sheet)}[a-z]?$`).test(f.name)) : undefined;
    const at = (f: { sp: number }) => (viewer ? `${viewer}?sp=${f.sp}` : url);
    const lines = [
      notes.join(" "),
      read && !files.length ? "Not scanned: only the catalogue record is online." : "",
      index.length ? `Street index (address → sheet): ${index.map((f) => at(f)).join(" ; ")}` : files.length ? `Browse: ${viewer ?? url}` : "",
      sheet && read ? (theSheet ? `Sheet ${sheet}: ${at(theSheet)}` : `Sheet ${sheet} isn't in this volume.`) : "",
    ].filter(Boolean);
    items[i] = {
      title: `Sanborn map of ${title(city)}${state ? `, ${title(state)}` : ""}, ${r.date}${vol ? `, vol. ${vol}` : ""}${count ? ` (${count} sheets)` : ""}${theSheet ? `: sheet ${sheet}` : ""}`,
      date: String(r.date ?? ""),
      url: theSheet ? at(theSheet) : url,
      image: theSheet?.image ?? index[0]?.image,
      kind: "map",
      publisher: "Sanborn Map Company; Library of Congress, Geography and Map Division",
      license: "No known restrictions on publication (Library of Congress)",
      text: lines.join("\n"),
      data: { sheets: count ? Number(count) : null, scanned: files.length > 0, ...(sheet ? { sheet, sheetFound: !!theSheet } : {}) },
    };
  };
  for (let i = 0; i < picked.length; i += 4) await Promise.all(picked.slice(i, i + 4).map((_, k) => one(i + k)));
  return {
    query: `Sanborn atlases of ${title(city)}${state ? `, ${title(state)}` : ""}${sheet ? `, sheet ${sheet}` : ""}${mine.items.length ? ", and your Sanborn books at the place" : ""}`,
    items: [...mine.items, ...items],
    notes: [...mine.notes, ...(atlases.length && !sheet && !mine.items.length ? ["Find the subject's address in an atlas's street index, then look up again with `sheet` to get that sheet in every edition."] : [])],
  };
};

const FORMATS: Record<string, string> = {
  photo: "original-format:photo, print, drawing",
  photos: "original-format:photo, print, drawing",
  photograph: "original-format:photo, print, drawing",
  map: "original-format:map",
  maps: "original-format:map",
  manuscript: "original-format:manuscript/mixed material",
  book: "original-format:book",
  film: "original-format:film, video",
};

const KIND: [RegExp, string][] = [
  [/photo|print|drawing/i, "photograph"],
  [/map/i, "map"],
  [/newspaper/i, "newspaper"],
  [/book|periodical/i, "book"],
  [/film|video/i, "film"],
  [/manuscript/i, "archive"],
];

export const loc: SourceImpl = async (q, ctx) => {
  const t = q.q?.trim();
  if (!t) throw new LookupRefused("needs words to search for: give q");
  const format = (q.args.format ?? "").toLowerCase();
  const p = new URLSearchParams({ q: t, fo: "json", at: "results,pagination" });
  const facets: string[] = [];
  if (FORMATS[format]) facets.push(FORMATS[format]!);
  const state = stateName(q.args.state);
  if (state) facets.push(`location_state:${state}`);
  if (facets.length) p.set("fa", facets.join("|"));
  if (q.from || q.to) p.set("dates", `${q.from ?? 1500}/${q.to ?? 2100}`);
  // HABS/HAER/HALS has its own collection.
  const base = /^habs|haer|hals$/.test(format) ? `${LOC}/collections/historic-american-buildings-landscapes-and-engineering-records/` : `${LOC}/search/`;
  // More than a page: in date order (see locNewspapers: by relevance, pages repeat and skip results).
  if (q.limit > 100) p.set("sb", "date");
  let of = 0;
  const all = await allPages(q.limit, 100, async (page, size) => {
    p.set("c", String(size));
    p.set("sp", String(page + 1));
    const d = await ctx.json<{ results?: Record<string, any>[]; pagination?: { of?: number; next?: string | null } }>(`${base}?${p}`, { timeoutMs: 60_000 });
    of = d.pagination?.of ?? of;
    return { items: d.results ?? [], more: !!d.pagination?.next, total: d.pagination?.of };
  }, ctx);
  const items: LookupItem[] = all.items
    .filter((r) => !/newspaper/i.test(String([r.original_format].flat()[0] ?? "")) || format === "newspaper")
    .map((r) => {
      const fmt = String([r.original_format].flat()[0] ?? "");
      return {
        title: clip(stripHtml(r.title), 200),
        date: first(r.date) ?? (yearOf(r.dates?.[0]) ? String(yearOf(r.dates?.[0])) : undefined),
        url: String(r.url ?? r.id ?? "").replace(/^http:/, "https:") || undefined,
        image: first(r.image_url)?.replace(/#.*$/, ""),
        kind: KIND.find(([re]) => re.test(fmt))?.[1] ?? "archive",
        publisher: first(r.partof) ? `Library of Congress: ${first(r.partof)}` : "Library of Congress",
        author: first(r.contributor),
        text: clip(stripHtml(first(r.description)), 500) || undefined,
      };
    });
  return { query: `Library of Congress items matching "${t}"${format ? ` (${format})` : ""}`, items, notes: of ? [`${of} items match in all.`] : [] };
};
