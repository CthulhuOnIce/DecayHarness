/**
 * The images of an article: one markdown file next to the bundle, every image a
 * remote URL with where it came from, when it was taken and what it shows.
 *
 *   ## Image 1
 *
 *   ![Palace Theater, 1925](https://example.org/palace-1925.jpg)
 *
 *   **Source URL**: https://example.org/record/palace-1925
 *   **Taken Date**: c. 1925
 *   **Description**: Postcard view of the facade, Indiana Album. Public domain.
 *
 * Browser-safe.
 */

export interface ImageEntry {
  n: number;
  heading: string;
  alt: string;
  url: string;
  sourceUrl: string;
  takenDate: string;
  description: string;
  /** Problems with this entry. */
  problems: string[];
}

const field = (block: string, name: string): string | null => {
  const m = new RegExp(`^\\*\\*${name}\\*\\*\\s*:\\s*(.*)$`, "im").exec(block);
  if (!m) return null;
  // A description may continue on the following lines, up to the next field or heading.
  const rest = block.slice((m.index ?? 0) + m[0].length).split(/\r?\n/);
  const more: string[] = [];
  for (const line of rest.slice(1)) {
    if (/^\s*(\*\*[^*]+\*\*\s*:|#{1,6}\s|!\[)/.test(line)) break;
    more.push(line);
  }
  return [m[1]!, ...more].join(" ").replace(/\s+/g, " ").trim();
};

const MAPPY = /\b(sanborn|fire.?insurance map|plat( map)?|locator|openstreetmap|osm|google maps|map screenshot|aerial map)\b/i;

export function parseImageDoc(text: string): { images: ImageEntry[]; problems: string[] } {
  const problems: string[] = [];
  const t = (text ?? "").replace(/\r\n/g, "\n");
  if (!t.trim()) return { images: [], problems };
  const parts = t.split(/^##\s+/m);
  const before = parts.shift() ?? "";
  if (/!\[[^\]]*\]\(/.test(before)) problems.push("An image is embedded before the first `## Image N` heading.");
  const images: ImageEntry[] = [];
  parts.forEach((part, i) => {
    const nl = part.indexOf("\n");
    const heading = (nl < 0 ? part : part.slice(0, nl)).trim();
    const block = nl < 0 ? "" : part.slice(nl + 1);
    const embeds = [...block.matchAll(/!\[([^\]]*)\]\(\s*([^)\s]+)[^)]*\)/g)];
    const e: ImageEntry = {
      n: i + 1,
      heading,
      alt: embeds[0]?.[1]?.trim() ?? "",
      url: embeds[0]?.[2]?.trim() ?? "",
      sourceUrl: field(block, "Source URL") ?? "",
      takenDate: field(block, "Taken Date") ?? "",
      description: field(block, "Description") ?? "",
      problems: [],
    };
    const m = /^Image\s+(\d+)$/i.exec(heading);
    if (!m) e.problems.push(`heading "## ${heading}" should be "## Image ${i + 1}"`);
    else if (Number(m[1]) !== i + 1) e.problems.push(`numbered ${m[1]}, expected ${i + 1}`);
    if (!embeds.length) e.problems.push("no `![alt](https://…)` embed");
    if (embeds.length > 1) e.problems.push(`${embeds.length} embeds; one image per heading`);
    if (e.url && !/^https?:\/\//i.test(e.url)) e.problems.push(`the image "${e.url}" is not a remote http(s) URL (images are linked, never downloaded)`);
    if (!e.sourceUrl) e.problems.push("no **Source URL**");
    else if (!/^https?:\/\//i.test(e.sourceUrl)) e.problems.push("**Source URL** is not an http(s) URL");
    else if (e.sourceUrl === e.url) e.problems.push("**Source URL** is the image file itself; give the record page");
    if (!e.takenDate) e.problems.push("no **Taken Date** (write `unknown` and say why in the description)");
    if (!e.description) e.problems.push("no **Description**");
    if (MAPPY.test(`${e.alt} ${e.description}`)) e.problems.push("looks like a map or locator graphic; use photographs of the subject");
    images.push(e);
  });
  return { images, problems };
}
