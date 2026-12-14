/**
 * Big downloads onto this machine: a map zip from a link, a county's aerials. Resumable (what came
 * before a dropped connection is kept and the rest asked for), with no time limit, and refusing a
 * web page where a zip was expected.
 */
import { createWriteStream, existsSync, renameSync, rmSync, statSync } from "node:fs";

/** A share link made into its file's direct download: Dropbox, Google Drive, GitHub. */
export function directLink(link: string): string {
  let u: URL;
  try {
    u = new URL(link.trim());
  } catch {
    throw new Error(`“${link}” isn't a link`);
  }
  if (!/^https?:$/.test(u.protocol)) throw new Error("the link must start with http:// or https://");
  const host = u.hostname.replace(/^www\./, "");
  if (host === "dropbox.com" || host.endsWith(".dropbox.com")) {
    u.searchParams.delete("dl");
    u.searchParams.set("dl", "1");
    return u.toString();
  }
  if (host === "drive.google.com" || host === "docs.google.com") {
    const id = /\/file\/d\/([\w-]+)/.exec(u.pathname)?.[1] ?? u.searchParams.get("id");
    if (id) return `https://drive.usercontent.google.com/download?id=${encodeURIComponent(id)}&export=download&confirm=t`;
  }
  if (host === "github.com") {
    const m = /^\/([^/]+)\/([^/]+)\/blob\/(.+)$/.exec(u.pathname);
    if (m) return `https://github.com/${m[1]}/${m[2]}/raw/${m[3]}`;
  }
  return u.toString();
}

/** The file name a link points at, if it has one: …/gary-sanborn-1915.zip?dl=1 → gary-sanborn-1915.zip. */
export function linkName(link: string): string {
  try {
    const last = decodeURIComponent(new URL(link).pathname.split("/").filter(Boolean).at(-1) ?? "");
    return /\.zip$/i.test(last) ? last : "";
  } catch {
    return "";
  }
}

export interface DownloadOptions {
  /** The expected size, when known (it says how far along it is before the server does). */
  size?: number;
  /** 0–1, and the bytes so far and in all. */
  progress?: (p: number, got: number, total: number) => void;
  /** Refuse anything that isn't a zip (a sign-in or share page, say). */
  zip?: boolean;
}

const NOT_A_ZIP = "the link gives a web page, not the zip: use the file's direct download link (in Dropbox, Google Drive or GitHub, the share link works too)";

/** Download to `path`, picking up where an earlier try stopped (kept as `<path>.part`). */
export async function download(fetchFn: typeof fetch, url: string, path: string, opts: DownloadOptions = {}): Promise<void> {
  const progress = opts.progress ?? (() => {});
  if (opts.size && existsSync(path) && statSync(path).size === opts.size) return progress(1, opts.size, opts.size);
  const part = `${path}.part`;
  let have = existsSync(part) ? statSync(part).size : 0;
  if (opts.size && have >= opts.size) have = 0;
  // timeout: false is Bun's: no time limit on a long download.
  const res = await fetchFn(url, { ...(have ? { headers: { range: `bytes=${have}-` } } : {}), redirect: "follow", timeout: false } as RequestInit);
  if (!res.ok || !res.body) throw new Error(`the server answered ${res.status}${res.statusText ? ` ${res.statusText}` : ""}`);
  if (opts.zip && /text\/html/i.test(res.headers.get("content-type") ?? "")) {
    await res.body.cancel().catch(() => {});
    throw new Error(NOT_A_ZIP);
  }
  // The server may not resume: then it starts again.
  if (res.status !== 206) have = 0;
  const length = Number(res.headers.get("content-length")) || 0;
  const total = length ? have + length : opts.size ?? 0;
  const file = createWriteStream(part, { flags: have ? "a" : "w" });
  let got = have;
  let last = got;
  let first = !have;
  try {
    for await (const chunk of res.body as unknown as AsyncIterable<Uint8Array>) {
      if (first && opts.zip) {
        first = false;
        // A zip starts with "PK".
        if (chunk.length >= 2 && !(chunk[0] === 0x50 && chunk[1] === 0x4b)) throw Object.assign(new Error(NOT_A_ZIP), { notZip: true });
      }
      got += chunk.length;
      if (!file.write(chunk)) await new Promise((r) => file.once("drain", r));
      if (!total || got - last > total / 200) {
        last = got;
        progress(total ? got / total : 0, got, total);
      }
    }
  } catch (err) {
    await new Promise((r) => file.end(r));
    if ((err as { notZip?: boolean }).notZip) rmSync(part, { force: true });
    throw err;
  }
  await new Promise((r) => file.end(r));
  if (total && got < total) throw new Error(`the download stopped at ${mb(got)} of ${mb(total)}; try again to carry on from there`);
  renameSync(part, path);
  progress(1, got, total || got);
}

export const mb = (n: number) => (n >= 1e9 ? `${(n / 1e9).toFixed(1)} GB` : `${Math.max(1, Math.round(n / 1e6))} MB`);
