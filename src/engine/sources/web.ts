/** Google's web results, through the Custom Search JSON API (an existing key and a Programmable Search Engine ID). */
import { type LookupItem, LookupRefused, type SourceImpl } from "./types";
import { clip, enc, needText, stripHtml } from "./util";

export const googleSearch: SourceImpl = async (q, ctx) => {
  const key = ctx.key("google_search");
  const cx = ctx.key("google_cx");
  if (!key || !cx) throw new LookupRefused(`needs ${!key ? "a Google Custom Search API key" : ""}${!key && !cx ? " and " : ""}${!cx ? "a Programmable Search Engine ID" : ""} (Settings › Sources)`);
  const t = needText(q);
  const num = Math.min(10, Math.max(1, q.limit));
  const page = Math.max(1, Number(q.args.page) || 1);
  let url = `https://www.googleapis.com/customsearch/v1?key=${enc(key)}&cx=${enc(cx)}&q=${enc(t)}&num=${num}&start=${(page - 1) * num + 1}`;
  if (q.args.site) url += `&siteSearch=${enc(q.args.site)}&siteSearchFilter=i`;
  if (q.args.exact) url += `&exactTerms=${enc(q.args.exact)}`;
  const r = await ctx.get(url, { secret: key, timeoutMs: 20_000 });
  let d: { items?: Record<string, any>[]; searchInformation?: { totalResults?: string }; error?: { code?: number; message?: string; status?: string } };
  try {
    d = JSON.parse(r.body);
  } catch {
    throw new Error(`Google answered HTTP ${r.status} without JSON`);
  }
  if (d.error || r.status >= 400) {
    const m = d.error?.message ?? `HTTP ${r.status}`;
    const closed = r.status === 403 || d.error?.status === "PERMISSION_DENIED";
    throw new Error(`Google: ${m}${closed ? " (the Custom Search JSON API is closed to new customers and ends on 1 January 2027; a key from before then is needed)" : ""}`);
  }
  const items: LookupItem[] = (d.items ?? []).map((it) => {
    const meta = (it.pagemap?.metatags?.[0] ?? {}) as Record<string, string>;
    const date = (meta["article:published_time"] ?? meta["og:updated_time"] ?? meta["date"] ?? meta["dc.date"] ?? "").slice(0, 10) || undefined;
    return {
      title: stripHtml(it.title) || String(it.link),
      url: String(it.link),
      date,
      publisher: String(it.displayLink ?? "") || undefined,
      kind: "website",
      text: clip(stripHtml(it.snippet), 400) || undefined,
    };
  });
  const total = Number(d.searchInformation?.totalResults);
  return {
    query: `Google results for "${t}"${q.args.site ? ` on ${q.args.site}` : ""}${page > 1 ? `, page ${page}` : ""}`,
    items,
    notes: [
      ...(total ? [`About ${total.toLocaleString("en-US")} results in all.`] : []),
      "Snippets only: read a page with decay_fetch before citing it.",
    ],
  };
};
