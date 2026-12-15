/** Written sources: Library of Congress newspapers, the Internet Archive, Wikipedia, Wikidata. */
import { metersBetween } from "../../core/geo";
import { type LookupItem, type SourceImpl, WIKIMEDIA_HEADERS } from "./types";
import { allPages, clip, enc, first, needText, stripHtml, wikiPages } from "./util";

export const locNewspapers: SourceImpl = async (q, ctx) => {
  const t = needText(q);
  const p = new URLSearchParams({ q: t, fo: "json", at: "results,pagination" });
  if (q.from || q.to) p.set("dates", `${q.from ?? 1690}/${q.to ?? 1963}`);
  if (q.args.state) p.set("fa", `location_state:${q.args.state.toLowerCase()}`);
  // More than a page: in date order. The Library of Congress orders results of equal relevance differently
  // from one request to the next, so paging by relevance repeats some and skips others (55 of 857 for
  // "Gary Land Company"), and fails on some pages outright; by date, every result comes once.
  if (q.limit > 100) p.set("sb", "date");
  let of = 0;
  const all = await allPages(q.limit, 100, async (page, size) => {
    p.set("c", String(size));
    p.set("sp", String(page + 1));
    const d = await ctx.json<{ results?: Record<string, unknown>[]; pagination?: { of?: number; next?: string | null } }>(`https://www.loc.gov/collections/chronicling-america/?${p}`, { timeoutMs: 60_000 });
    of = d.pagination?.of ?? of;
    return { items: d.results ?? [], more: !!d.pagination?.next, total: d.pagination?.of };
  }, ctx);
  const items: LookupItem[] = all.items.map((r) => {
    const paper = first(r.partof_title)?.replace(/\b\w/g, (ch) => ch.toUpperCase());
    const date = first(r.date);
    const page = Number(first(r.number_page)) || undefined;
    return {
      title: `${paper ?? "Newspaper"}, ${date ?? "undated"}${page ? `, page ${page}` : ""}`,
      date,
      url: String(r.url ?? r.id ?? "").replace(/&q=[^&]*/, "") || undefined,
      kind: "newspaper",
      publisher: paper,
      text: clip(stripHtml(first(r.description)), 600) || undefined,
      license: "Public domain (Library of Congress, Chronicling America)",
    };
  });
  return { query: `newspaper pages matching "${t}"`, items, notes: [of ? `${of} pages match in all${items.length < of ? ` (${items.length} fetched)` : ""}.` : "", all.pages > 1 ? `${all.pages} pages of results.` : ""].filter(Boolean) };
};

const IA_KIND: Record<string, string> = { texts: "book", movies: "film", image: "photograph", audio: "oral_history" };

export const internetArchive: SourceImpl = async (q, ctx) => {
  const t = needText(q);
  let query = `(${t})`;
  if (q.args.mediatype) query += ` AND mediatype:(${q.args.mediatype})`;
  if (q.from || q.to) query += ` AND year:[${q.from ?? 1600} TO ${q.to ?? 2100}]`;
  const fl = ["identifier", "title", "date", "year", "creator", "description", "mediatype", "publisher"].map((f) => `fl[]=${f}`).join("&");
  let found = 0;
  const all = await allPages(q.limit, 100, async (page, size) => {
    const d = await ctx.json<{ response?: { numFound?: number; docs?: Record<string, unknown>[] } }>(
      // More than a page: in a fixed order, so pages neither repeat nor skip items.
      `https://archive.org/advancedsearch.php?q=${enc(query)}&${fl}${q.limit > 100 ? "&sort[]=identifier+asc" : ""}&rows=${size}&page=${page + 1}&output=json`,
    );
    found = d.response?.numFound ?? found;
    return { items: d.response?.docs ?? [], more: (page + 1) * size < found, total: d.response?.numFound };
  }, ctx);
  const items: LookupItem[] = all.items.map((r) => ({
    title: String(first(r.title) ?? r.identifier),
    date: first(r.date)?.slice(0, 10) ?? first(r.year),
    url: `https://archive.org/details/${r.identifier}`,
    author: first(r.creator),
    publisher: first(r.publisher),
    kind: IA_KIND[String(r.mediatype)] ?? "archive",
    text: clip(stripHtml(first(r.description)), 400) || undefined,
  }));
  return { query: `Internet Archive items matching "${t}"`, items, notes: found ? [`${found} items match in all.`] : [] };
};

const WP = "https://en.wikipedia.org/w/api.php";

export const wikipedia: SourceImpl = async (q, ctx) => {
  const props = "&prop=extracts%7Cpageprops%7Ccoordinates&exintro=1&explaintext=1&exlimit=max&ppprop=wikibase_item&redirects=1";
  const n = q.limit;
  let url: string;
  let query: string;
  if (q.center && !q.args.q) {
    const radius = Math.min(10_000, Math.max(10, q.radius ?? 500));
    url = `${WP}?action=query&format=json&generator=geosearch&ggscoord=${q.center[1]}%7C${q.center[0]}&ggsradius=${radius}&ggslimit=${Math.min(500, n)}${props}`;
    query = `articles within ${radius} m of ${q.center[1].toFixed(5)}, ${q.center[0].toFixed(5)}`;
  } else {
    const t = needText(q);
    url = `${WP}?action=query&format=json&generator=search&gsrsearch=${enc(t)}&gsrlimit=${Math.min(50, n)}${props}`;
    query = `articles matching "${t}"`;
  }
  const pages = (await wikiPages(ctx, url, n, WIKIMEDIA_HEADERS)).sort((a, b) => (a.index ?? 0) - (b.index ?? 0));
  const items: LookupItem[] = pages.map((p) => {
    const co = p.coordinates?.[0];
    return {
      title: String(p.title),
      url: `https://en.wikipedia.org/wiki/${enc(String(p.title).replace(/ /g, "_"))}`,
      kind: "website",
      publisher: "Wikipedia",
      license: "CC BY-SA 4.0",
      text: clip(String(p.extract ?? "").trim(), 1200) || undefined,
      distance: q.center && co ? Math.round(metersBetween(q.center, [co.lon, co.lat])) : undefined,
      data: p.pageprops?.wikibase_item ? { wikidata: p.pageprops.wikibase_item } : undefined,
    };
  });
  if (q.center && !q.args.q) items.sort((a, b) => (a.distance ?? 1e9) - (b.distance ?? 1e9));
  return { query, items };
};

const WD = "https://www.wikidata.org/w/api.php";
/** The properties worth showing for a place, a building, an organization or an event. */
const PROPS: Record<string, string> = {
  P31: "instance of",
  P571: "inception",
  P1619: "official opening",
  P3999: "official closure",
  P576: "dissolved, abolished or demolished",
  P5817: "state of use",
  P6375: "street address",
  P131: "located in",
  P84: "architect",
  P149: "architectural style",
  P1435: "heritage designation",
  P649: "NRHP reference number",
  P625: "coordinates",
  P580: "start time",
  P582: "end time",
  P585: "point in time",
  P276: "location",
  P159: "headquarters location",
  P112: "founded by",
  P569: "date of birth",
  P570: "date of death",
  P19: "place of birth",
  P20: "place of death",
};

export const wikidata: SourceImpl = async (q, ctx) => {
  const t = needText(q);
  // Full-text search over labels, aliases and descriptions ("Palace Theater Gary" finds "Palace Theater", a theater in Gary).
  const found = await allPages(q.limit, 500, async (page, size) => {
    const s = await ctx.json<{ query?: { search?: { title: string }[] }; continue?: unknown }>(
      `${WD}?action=query&list=search&format=json&srnamespace=0&srlimit=${size}&sroffset=${page * size}&srsearch=${enc(t)}`,
      { headers: WIKIMEDIA_HEADERS },
    );
    return { items: s.query?.search ?? [], more: !!s.continue };
  }, ctx);
  const ids = found.items.map((x) => x.title).filter((id) => /^Q\d+$/.test(id));
  if (!ids.length) return { query: `items matching "${t}"`, items: [] };
  const got: Record<string, any> = {};
  for (let i = 0; i < ids.length; i += 50) {
    const d = await ctx.json<{ entities?: Record<string, any> }>(`${WD}?action=wbgetentities&format=json&ids=${ids.slice(i, i + 50).join("%7C")}&props=labels%7Cdescriptions%7Cclaims%7Csitelinks%2Furls&languages=en&sitefilter=enwiki`, { headers: WIKIMEDIA_HEADERS });
    Object.assign(got, d.entities ?? {});
  }
  const entities = ids.map((id) => got[id]).filter(Boolean);
  // Labels for the items the claims point at, in one request.
  const refs = new Set<string>();
  for (const e of entities) for (const p of Object.keys(PROPS)) for (const c of e.claims?.[p] ?? []) if (c.mainsnak?.datavalue?.value?.id) refs.add(c.mainsnak.datavalue.value.id);
  const labels: Record<string, string> = {};
  const refList = [...refs];
  for (let i = 0; i < refList.length; i += 50) {
    const l = await ctx.json<{ entities?: Record<string, any> }>(`${WD}?action=wbgetentities&format=json&ids=${refList.slice(i, i + 50).join("%7C")}&props=labels&languages=en`, { headers: WIKIMEDIA_HEADERS });
    for (const [id, e] of Object.entries(l.entities ?? {})) labels[id] = e.labels?.en?.value ?? id;
  }
  const items: LookupItem[] = entities.map((e) => {
    const facts: string[] = [];
    const data: Record<string, unknown> = { id: e.id };
    for (const [p, label] of Object.entries(PROPS)) {
      const vals = (e.claims?.[p] ?? []).map((c: any) => value(c.mainsnak?.datavalue, labels)).filter(Boolean) as string[];
      if (vals.length) {
        facts.push(`${label}: ${vals.join("; ")}`);
        data[label] = vals;
      }
    }
    const label = e.labels?.en?.value ?? e.id;
    const desc = e.descriptions?.en?.value;
    const wp = e.sitelinks?.enwiki?.url;
    return {
      title: `${label}${desc ? ` (${desc})` : ""}`,
      url: `https://www.wikidata.org/wiki/${e.id}`,
      date: (data["inception"] as string[] | undefined)?.[0] ?? (data["official opening"] as string[] | undefined)?.[0],
      kind: "website",
      publisher: "Wikidata",
      license: "CC0",
      text: [...facts, ...(wp ? [`Wikipedia: ${wp}`] : [])].join("\n") || undefined,
      data,
    };
  });
  return { query: `items matching "${t}"`, items };
};

/** A Wikidata value as text: a label, a date at its precision, coordinates, a string. */
function value(dv: any, labels: Record<string, string>): string | undefined {
  if (!dv) return undefined;
  const v = dv.value;
  switch (dv.type) {
    case "wikibase-entityid":
      return labels[v.id] ?? v.id;
    case "time": {
      const m = /^([+-]\d+)-(\d\d)-(\d\d)/.exec(v.time);
      if (!m) return undefined;
      const y = String(Number(m[1]));
      return v.precision >= 11 ? `${y}-${m[2]}-${m[3]}` : v.precision === 10 ? `${y}-${m[2]}` : v.precision === 9 ? y : v.precision === 8 ? `${y.slice(0, -1)}0s` : y;
    }
    case "globecoordinate":
      return `${v.latitude.toFixed(5)}, ${v.longitude.toFixed(5)}`;
    case "monolingualtext":
      return v.text;
    case "string":
      return v;
    default:
      return typeof v === "string" ? v : undefined;
  }
}

