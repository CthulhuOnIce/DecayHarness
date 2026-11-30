/** Readable text from a fetched page, for agents and the source library. */

const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ", ndash: "–", mdash: "—", hellip: "…", rsquo: "’", lsquo: "‘", rdquo: "”", ldquo: "“", copy: "©" };

export function decodeEntities(s: string): string {
  return s.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, e: string) => {
    if (e[0] === "#") {
      const n = e[1] === "x" || e[1] === "X" ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
      return Number.isFinite(n) ? String.fromCodePoint(n) : m;
    }
    return ENTITIES[e.toLowerCase()] ?? m;
  });
}

export function htmlTitle(html: string): string | null {
  const og = /<meta[^>]+property=["']og:title["'][^>]+content=["']([^"']+)/i.exec(html)?.[1];
  const t = og ?? /<title[^>]*>([\s\S]*?)<\/title>/i.exec(html)?.[1];
  return t ? decodeEntities(t).replace(/\s+/g, " ").trim() || null : null;
}

export function htmlToText(html: string, max = 200_000): string {
  let s = html
    .replace(/<!--[\s\S]*?-->/g, " ")
    .replace(/<(script|style|noscript|svg|nav|footer|header|form|iframe|template)\b[\s\S]*?<\/\1>/gi, " ")
    .replace(/<(br|hr)\s*\/?>/gi, "\n")
    .replace(/<\/(p|div|section|article|li|tr|h[1-6]|blockquote|pre|table|ul|ol|dd|dt|figcaption)>/gi, "\n")
    .replace(/<h([1-6])[^>]*>/gi, (_m, n: string) => `\n${"#".repeat(Number(n))} `)
    .replace(/<li[^>]*>/gi, "\n- ")
    .replace(/<[^>]+>/g, " ");
  s = decodeEntities(s)
    .replace(/[ \t\f\v ]+/g, " ")
    .replace(/ *\n */g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  return s.length > max ? s.slice(0, max) + "\n… (cut)" : s;
}

/** Text from any fetched body: HTML is reduced, JSON pretty-printed, text kept. */
export function bodyToText(body: string, contentType: string | null): { title: string | null; text: string } {
  const ct = (contentType ?? "").toLowerCase();
  if (ct.includes("html") || /^\s*<(!doctype|html)/i.test(body)) return { title: htmlTitle(body), text: htmlToText(body) };
  if (ct.includes("json")) {
    try {
      return { title: null, text: JSON.stringify(JSON.parse(body), null, 1).slice(0, 200_000) };
    } catch {}
  }
  if (ct.startsWith("text/") || !ct) return { title: null, text: body.slice(0, 200_000) };
  return { title: null, text: `(${ct} content, ${body.length} bytes; not text)` };
}
