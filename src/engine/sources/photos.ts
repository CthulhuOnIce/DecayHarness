/** Photographs of the place: Google Street View (dates and links only), Wikimedia Commons, Flickr (free licences). */
import { bearing, metersBetween } from "../../core/geo";
import { type LookupItem, LookupRefused, type SourceImpl, WIKIMEDIA_HEADERS } from "./types";
import { allPages, clip, enc, inYears, needPlace, needText, stripHtml, wikiPages } from "./util";

export const streetview: SourceImpl = async (q, ctx) => {
  const key = ctx.key("google");
  if (!key) throw new LookupRefused("needs a Google Maps Platform API key (Settings › Sources)");
  const c = needPlace(q);
  const radius = Math.min(500, Math.max(10, q.radius ?? 60));
  const d = await ctx.json<{ status: string; date?: string; pano_id?: string; location?: { lat: number; lng: number }; copyright?: string; error_message?: string }>(
    `https://maps.googleapis.com/maps/api/streetview/metadata?location=${c[1]},${c[0]}&radius=${radius}&source=outdoor&key=${enc(key)}`,
    { secret: key },
  );
  const query = `Street View within ${radius} m of ${c[1].toFixed(5)}, ${c[0].toFixed(5)}`;
  if (d.status === "ZERO_RESULTS" || d.status === "NOT_FOUND") return { query, items: [] };
  if (d.status !== "OK" || !d.pano_id || !d.location) throw new Error(`Google answered ${d.status}${d.error_message ? `: ${d.error_message}` : ""}`);
  const from: [number, number] = [d.location.lng, d.location.lat];
  const heading = Math.round(headingTo(from, c));
  const item: LookupItem = {
    title: `Google Street View${d.date ? `, imagery dated ${d.date}` : ""}`,
    date: d.date,
    url: `https://www.google.com/maps/@?api=1&map_action=pano&pano=${enc(d.pano_id)}&heading=${heading}&pitch=5&fov=80`,
    kind: "photograph",
    publisher: "Google Street View",
    license: "Link and cite only (Google's terms)",
    distance: Math.round(metersBetween(from, c)),
    text: `Captured ${Math.round(metersBetween(from, c))} m ${bearing(c, from)} of the subject, facing it (heading ${heading}°). ${d.copyright ?? ""}`.trim(),
    data: { pano: d.pano_id, heading },
  };
  return { query, items: [item], notes: ["Only the latest capture is listed; the link's time slider shows older ones."] };
};

/** Compass heading (degrees) from a to b. */
function headingTo(a: [number, number], b: [number, number]): number {
  const r = Math.PI / 180;
  const y = Math.sin((b[0] - a[0]) * r) * Math.cos(b[1] * r);
  const x = Math.cos(a[1] * r) * Math.sin(b[1] * r) - Math.sin(a[1] * r) * Math.cos(b[1] * r) * Math.cos((b[0] - a[0]) * r);
  return ((Math.atan2(y, x) / r) + 360) % 360;
}

const COMMONS = "https://commons.wikimedia.org/w/api.php";

export const commons: SourceImpl = async (q, ctx) => {
  const props = "&prop=imageinfo%7Ccoordinates&iiprop=url%7Cextmetadata&iiurlwidth=1024&iiextmetadatafilter=DateTimeOriginal%7CArtist%7CLicenseShortName%7CImageDescription%7CObjectName";
  let url: string;
  let query: string;
  const want = q.limit === Infinity ? Infinity : q.limit * 2;
  if (q.center && !q.args.q) {
    const radius = Math.min(10_000, Math.max(10, q.radius ?? 300));
    // Geosearch gives up to 500 at once, nearest first (it doesn't page further).
    url = `${COMMONS}?action=query&format=json&generator=geosearch&ggscoord=${q.center[1]}%7C${q.center[0]}&ggsradius=${radius}&ggsnamespace=6&ggslimit=${Math.min(500, want)}${props}`;
    query = `photos within ${radius} m of ${q.center[1].toFixed(5)}, ${q.center[0].toFixed(5)}`;
  } else {
    const t = needText(q);
    url = `${COMMONS}?action=query&format=json&generator=search&gsrsearch=${enc(`${t} filetype:bitmap`)}&gsrnamespace=6&gsrlimit=${Math.min(50, want)}${props}`;
    query = `photos matching "${t}"`;
  }
  const all = { items: await wikiPages(ctx, url, want, WIKIMEDIA_HEADERS) };
  const items: LookupItem[] = [];
  for (const p of all.items) {
    const ii = p.imageinfo?.[0];
    if (!ii) continue;
    const m = ii.extmetadata ?? {};
    const val = (k: string) => stripHtml(m[k]?.value);
    const coords = p.coordinates?.[0];
    const name = String(p.title ?? "").replace(/^File:/, "").replace(/\.[a-z]+$/i, "");
    items.push({
      title: val("ObjectName") || name,
      date: val("DateTimeOriginal").slice(0, 10) || undefined,
      url: ii.descriptionurl,
      image: ii.thumburl ?? ii.url,
      author: val("Artist") || undefined,
      license: val("LicenseShortName") || undefined,
      kind: "photograph",
      publisher: "Wikimedia Commons",
      text: clip(val("ImageDescription"), 400) || undefined,
      distance: q.center && coords ? Math.round(metersBetween(q.center, [coords.lon, coords.lat])) : undefined,
    });
  }
  items.sort((a, b) => (a.distance ?? 1e9) - (b.distance ?? 1e9));
  return { query, items: inYears(items, q).slice(0, q.limit) };
};

const FLICKR_LICENSES: Record<string, string> = {
  "1": "CC BY-NC-SA 2.0",
  "2": "CC BY-NC 2.0",
  "3": "CC BY-NC-ND 2.0",
  "4": "CC BY 2.0",
  "5": "CC BY-SA 2.0",
  "6": "CC BY-ND 2.0",
  "7": "No known copyright restrictions",
  "8": "United States Government Work",
  "9": "CC0 1.0",
  "10": "Public Domain Mark 1.0",
  "11": "CC BY 4.0",
  "12": "CC BY-SA 4.0",
  "13": "CC BY-ND 4.0",
  "14": "CC BY-NC 4.0",
  "15": "CC BY-NC-SA 4.0",
  "16": "CC BY-NC-ND 4.0",
};

export const flickr: SourceImpl = async (q, ctx) => {
  const key = ctx.key("flickr");
  if (!key) throw new LookupRefused("needs a Flickr API key (Settings › Sources)");
  const p = new URLSearchParams({
    method: "flickr.photos.search",
    api_key: key,
    format: "json",
    nojsoncallback: "1",
    license: Object.keys(FLICKR_LICENSES).join(","),
    extras: "date_taken,license,owner_name,url_c,url_z,geo,description",
    per_page: "100",
    content_type: "1",
  });
  let query: string;
  if (q.center && !q.args.q) {
    const km = Math.min(32, Math.max(0.05, (q.radius ?? 300) / 1000));
    p.set("lat", String(q.center[1]));
    p.set("lon", String(q.center[0]));
    p.set("radius", String(km));
    p.set("radius_units", "km");
    p.set("sort", "date-taken-asc");
    query = `photos within ${Math.round(km * 1000)} m of ${q.center[1].toFixed(5)}, ${q.center[0].toFixed(5)}`;
  } else {
    const t = needText(q);
    p.set("text", t);
    p.set("sort", "relevance");
    query = `photos matching "${t}"`;
  }
  if (q.from) p.set("min_taken_date", `${q.from}-01-01`);
  if (q.to) p.set("max_taken_date", `${q.to}-12-31`);
  const all = await allPages(q.limit === Infinity ? Infinity : q.limit * 2, 500, async (page, size) => {
    p.set("per_page", String(size));
    p.set("page", String(page + 1));
    const d = await ctx.json<{ stat: string; message?: string; photos?: { photo: any[]; pages?: number } }>(`https://api.flickr.com/services/rest/?${p}`, { secret: key });
    if (d.stat !== "ok") throw new Error(`Flickr: ${d.message ?? d.stat}`);
    return { items: d.photos?.photo ?? [], more: page + 1 < (d.photos?.pages ?? 0) };
  }, ctx);
  const items: LookupItem[] = all.items.map((ph) => ({
    title: stripHtml(ph.title) || `Photo ${ph.id}`,
    date: String(ph.datetaken ?? "").slice(0, 10) || undefined,
    url: `https://www.flickr.com/photos/${ph.owner}/${ph.id}`,
    image: ph.url_c ?? ph.url_z,
    author: ph.ownername,
    license: FLICKR_LICENSES[String(ph.license)] ?? `licence ${ph.license}`,
    kind: "photograph",
    publisher: "Flickr",
    text: clip(stripHtml(ph.description?._content), 300) || undefined,
    distance: q.center && ph.latitude && ph.longitude && Number(ph.latitude) ? Math.round(metersBetween(q.center, [Number(ph.longitude), Number(ph.latitude)])) : undefined,
  }));
  return { query, items: items.slice(0, q.limit) };
};
