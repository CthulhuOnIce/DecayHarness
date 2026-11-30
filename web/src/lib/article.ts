/**
 * A page bundle's article as a reader sees it on Decaynet: markdown with
 * [cite:key] footnotes numbered in order of use, [[slug|text]] page links and
 * {{banner|note}} lines, and the headings as a table of contents.
 */
import DOMPurify from "dompurify";
import { Marked, type Tokens, type TokenizerAndRendererExtension } from "marked";
import { type BundlePage, type BundleSource, articleOf, sourceKey, sourceResolver } from "$core/bundle";

export interface Reference {
  n: number;
  key: string;
  source: BundleSource | null;
  /** How many times the article cites it. */
  uses: number;
}

export interface RenderedArticle {
  html: string;
  toc: { id: string; text: string; level: number }[];
  /** Cited sources in order of first use, then the bundle's uncited ones (n = 0). */
  refs: Reference[];
  banners: { template: string; note: string }[];
}

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);

export function renderArticle(page: BundlePage, sources: BundleSource[], opts: { site?: string | null; pages?: string[] } = {}): RenderedArticle {
  const body = articleOf(page).body;
  const resolve = sourceResolver(sources);
  const order = new Map<BundleSource | string, Reference>();
  const toc: RenderedArticle["toc"] = [];
  const banners: RenderedArticle["banners"] = [];
  const used = new Set<string>();
  const slugId = (t: string) => {
    let id = "h-" + t.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
    for (let n = 2; used.has(id); n++) id = `${id.replace(/-\d+$/, "")}-${n}`;
    used.add(id);
    return id;
  };

  const cite: TokenizerAndRendererExtension = {
    name: "cite",
    level: "inline",
    start: (src) => {
      const i = src.indexOf("[cite:");
      return i < 0 ? undefined : i;
    },
    tokenizer(src) {
      const m = /^\[cite:([^\]|\n]+?)(?:\|([^\]\n]*))?\]/.exec(src);
      if (m) return { type: "cite", raw: m[0], key: m[1]!.trim(), detail: (m[2] ?? "").trim() } as Tokens.Generic;
    },
    renderer(t) {
      const key = String((t as Tokens.Generic).key);
      const detail = String((t as Tokens.Generic).detail ?? "");
      const s = resolve(key) ?? null;
      const k = s ?? key;
      let ref = order.get(k);
      if (!ref) {
        ref = { n: order.size + 1, key, source: s, uses: 0 };
        order.set(k, ref);
      }
      ref.uses++;
      const tip = esc(`${s?.title ?? `${key} (not in the bundle's sources)`}${detail ? `, ${detail}` : ""}`);
      return `<sup class="cite${s ? "" : " missing"}"><a href="#ref-${ref.n}" title="${tip}">[${ref.n}]</a></sup>`;
    },
  };

  const wiki: TokenizerAndRendererExtension = {
    name: "wiki",
    level: "inline",
    start: (src) => {
      const i = src.indexOf("[[");
      return i < 0 ? undefined : i;
    },
    tokenizer(src) {
      const m = /^\[\[([^\]|\n]+)(?:\|([^\]\n]+))?\]\]/.exec(src);
      if (m) return { type: "wiki", raw: m[0], slug: m[1]!.trim(), text: (m[2] ?? m[1]!).trim() } as Tokens.Generic;
    },
    renderer(t) {
      const slug = String((t as Tokens.Generic).slug);
      const text = esc(String((t as Tokens.Generic).text));
      const here = opts.pages?.some((p) => p.toLowerCase() === slug.toLowerCase());
      if (opts.site) return `<a class="wikilink${here ? " here" : ""}" href="${esc(opts.site)}/e/${encodeURIComponent(slug)}" target="_blank" rel="noopener" title="${esc(slug)}">${text}</a>`;
      return `<span class="wikilink${here ? " here" : ""}" title="${esc(slug)}">${text}</span>`;
    },
  };

  const banner: TokenizerAndRendererExtension = {
    name: "banner",
    level: "block",
    start: (src) => {
      const m = /(^|\n)\{\{/.exec(src);
      return m ? m.index + m[1]!.length : undefined;
    },
    tokenizer(src) {
      const m = /^\{\{([a-z0-9]+(?:-[a-z0-9]+)*)(?:\|([^}\n]*))?\}\}[ \t]*(?:\n+|$)/.exec(src);
      if (m) return { type: "banner", raw: m[0], template: m[1]!, note: (m[2] ?? "").trim() } as Tokens.Generic;
    },
    renderer(t) {
      const g = t as Tokens.Generic;
      banners.push({ template: String(g.template), note: String(g.note) });
      return `<div class="mbox"><strong>${esc(String(g.template))}</strong>${g.note ? ` · ${esc(String(g.note))}` : ""}</div>`;
    },
  };

  const m = new Marked({ gfm: true, breaks: false });
  m.use({
    extensions: [cite, wiki, banner],
    renderer: {
      heading({ tokens, depth }) {
        const text = this.parser.parseInline(tokens);
        const plain = text.replace(/<[^>]+>/g, "").replace(/\[\d+\]/g, "").trim();
        const id = slugId(plain);
        if (depth <= 3) toc.push({ id, text: plain, level: depth });
        return `<h${depth + 1} id="${id}">${text}</h${depth + 1}>`;
      },
      link({ href, title, tokens }) {
        const text = this.parser.parseInline(tokens);
        return `<a href="${esc(href)}"${title ? ` title="${esc(title)}"` : ""} target="_blank" rel="noopener">${text}</a>`;
      },
    },
  });
  const raw = m.parse(body ?? "", { async: false }) as string;
  const html = DOMPurify.sanitize(raw, { ADD_ATTR: ["target"] });
  const refs = [...order.values()];
  for (const s of sources) if (!refs.some((r) => r.source === s)) refs.push({ n: 0, key: sourceKey(s), source: s, uses: 0 });
  return { html, toc, refs, banners };
}
