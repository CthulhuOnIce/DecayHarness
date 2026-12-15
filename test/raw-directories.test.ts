// Directories as raw OCR (an Internet Archive full text, or a book by its link) read back into
// listings, searched past OCR's misreadings, and shown with what matched highlighted.
import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import sharp from "sharp";
import { listingAddresses, looksLikeDirectory, parseDirectoryText } from "../src/core/directory-text";
import { markMatches, matchName, ocrFold } from "../src/core/names";
import { ArchiveImports, archiveIdentifier, cropListing, parseDjvuXml } from "../src/engine/archive";
import { Corpus } from "../src/engine/corpus";
import { boldMarks, buildDigest, digestMarkdown, markedImage } from "../src/engine/digest";
import { searchNames, searchPhrases, ownNames } from "../src/engine/research-run";
import { tempDir } from "./helpers";

const OCR = readFileSync(join(import.meta.dir, "fixtures", "gary-1922-ocr.txt"), "utf8");
const marked = (text: string, qs: string[]) => markMatches(text, qs).map(([a, b]) => text.slice(a, b));

test("OCR's misreadings: folded alike, matched a little lower, and marked where they are", () => {
  expect(ocrFold("Srnith")).toBe(ocrFold("Smith"));
  expect(ocrFold("Wa1nut")).toBe(ocrFold("Walnut"));
  const m = matchName("John A. Smith", "Srnith Jno A (Mary) foreman r 712 Bway");
  expect(m.score).toBeGreaterThanOrEqual(0.85);
  expect(m.why).toContain("srnith");
  // A street a letter off is a lead, not taken as it.
  const b = matchName("791 Broadway", "Palace Theatre 791 Broadwav");
  expect(b.score).toBeGreaterThanOrEqual(0.6);
  expect(b.score).toBeLessThan(0.85);
  expect(marked("Srnith Jno A (Mary) foreman r 712 Bway", ["John A. Smith", "712 Broadway"])).toEqual(["Srnith Jno A", "712 Bway"]);
  expect(marked("Schneider Albert (Minnie) grocer 1816 Washington h same", ["Albert Schneider", "1816 Washington St"])).toEqual(["Schneider Albert", "1816 Washington"]);
  // A range covers its numbers on the same side.
  expect(marked("Lake Hotel 908-12 Bway", ["910 Broadway"])).toEqual(["908-12 Bway"]);
  expect(boldMarks("Smith Jno A lab h 712 Bway", ["John A. Smith"])).toBe("**Smith Jno A** lab h 712 Bway");
});

test("raw OCR of a 1922 directory read back into listings", () => {
  expect(looksLikeDirectory(OCR)).toBe(true);
  expect(looksLikeDirectory("Once upon a time.\n\nThere was a house.\n".repeat(30))).toBe(false);
  const ls = parseDirectoryText(OCR.split("\n").map((text) => ({ text })));
  const find = (re: RegExp) => ls.find((l) => re.test(l.text));
  // A wrapped entry put back together, and its address read across the break.
  expect(find(/^Allen Arthur/)).toMatchObject({ kind: "person", name: "Allen Arthur", address: "436 Maryland" });
  // A word split at the line's end, rejoined.
  expect(find(/^Allen Prank/)?.text).toContain("437 Madison");
  // The surname carried down a ditto, and past a given name before the spouse in brackets.
  expect(find(/Carl millwkr/)).toMatchObject({ name: "Allen Carl", address: "425 Jackson" });
  expect(find(/Carroll \(Estella\)/)).toMatchObject({ name: "Allen Carroll", address: "2180 Adams" });
  // The printed page from the running head.
  expect(find(/^Allen Alonzo/)?.page).toBe("137");
  // The street in the street guide gives its households their numbers, occupants without one the last.
  expect(find(/Doran John W/)).toMatchObject({ kind: "household", name: "Doran John W", address: "330 Adams", section: "Street guide" });
  expect(find(/Turnipseed/)).toMatchObject({ address: "337 Adams" });
  expect(find(/Welke George H/)?.address).toBe("348 Adams");
  // Back in the alphabetical list: an address finished on the next line, more after it.
  expect(find(/^Schneider Albert/)).toMatchObject({ address: "1816 Washington", section: "Alphabetical" });
  expect(find(/^Schneider Anthony/)).toMatchObject({ name: "Schneider Anthony", address: "412 Connecticut" });
  // Nothing thrown away: every line is in some listing (but the running heads).
  const used = new Set(ls.flatMap((l) => l.lines));
  const lines = OCR.split("\n");
  const missing = lines.map((l, i) => [l, i] as const).filter(([l, i]) => l.trim() && !used.has(i) && !/DIRECTORY \(1922\)/.test(l));
  expect(missing).toEqual([]);
  expect(listingAddresses("1605-11 Broadway Telephone 1095")).toEqual(["1605-11 Broadway"]);
  expect(listingAddresses("Allen Brnest V (Laura) foremn I S Co h 629 W 6th av")).toEqual(["629 W 6th av"]);
});

test("a directory's raw text dropped in your files is read as listings, and found past misreadings", () => {
  const root = tempDir();
  const corpus = new Corpus(new Database(":memory:"), join(root, "corpus"));
  const f = corpus.add({ collection: "gary", name: "GaryCityDirectory1922_images_djvu.txt", content: `${OCR}\nSrnith Jno A (Mary) foreman h 712 Broadwav\n`, meta: { title: "Polk's Gary City Directory 1922", published: "1922" } });
  expect(f.meta.units).toBe("listings");
  const allen = corpus.search({ q: "Carl Allen" });
  expect(allen[0]).toMatchObject({ name: "Allen Carl", address: "425 Jackson", year: "1922", page: "137" });
  // "Srnith" (rn for m) is Smith; "Broadwav" a letter off Broadway.
  const smith = corpus.search({ q: "John A. Smith" });
  expect(smith.map((h) => h.text)).toContain("Srnith Jno A (Mary) foreman h 712 Broadwav");
  const at = corpus.search({ q: "712 Broadway" });
  expect(at.map((h) => h.text)).toContain("Srnith Jno A (Mary) foreman h 712 Broadwav");
  expect(corpus.search({ q: "1816 Washington" })[0]?.name).toBe("Schneider Albert");
});

/** A two-page djvu XML: the running head and two listings with their words' boxes. */
function djvuXml() {
  const word = (x: number, y: number, t: string) => `<WORD coords="${x},${y + 20},${x + t.length * 12},${y}">${t}</WORD>`;
  const line = (y: number, ws: string[]) => {
    let x = 100;
    return `<LINE>${ws.map((w) => { const s = word(x, y, w); x += w.length * 12 + 10; return s; }).join("")}</LINE>`;
  };
  const page = (lines: string) => `<OBJECT data="x" type="image/x.djvu" usemap="b_0000.djvu" width="1000" height="1400"><PARAM name="PAGE" value="b"/><HIDDENTEXT><PAGECOLUMN><REGION><PARAGRAPH>${lines}</PARAGRAPH></REGION></PAGECOLUMN></HIDDENTEXT></OBJECT>`;
  return `<?xml version="1.0"?><DjVuXML><BODY>${page(line(50, ["GARY", "CITY", "DIRECTORY", "(1922)", "136"]) + line(100, ["Smith", "Jno", "A", "(Mary)", "lab", "h", "712"]) + line(130, ["Bway"]))}${page(line(50, ["GARY", "CITY", "DIRECTORY", "(1922)", "137"]) + line(200, ["Srnith", "Paul", "&amp;", "Co", "grocers", "910", "Bway"]))}</BODY></DjVuXML>`;
}

test("a book from the Internet Archive: downloaded by its link, read with its pages, each listing cut from its scan", async () => {
  expect(archiveIdentifier("https://archive.org/details/gary-city-directory-1922-images/page/n5/mode/2up")).toBe("gary-city-directory-1922-images");
  expect(archiveIdentifier("gary-city-directory-1922-images")).toBe("gary-city-directory-1922-images");
  expect(() => archiveIdentifier("not a link at all")).toThrow();
  const parsed = parseDjvuXml(djvuXml());
  expect(parsed.pages).toEqual([[1000, 1400], [1000, 1400]]);
  expect(parsed.lines[1]).toEqual([0, "Smith Jno A (Mary) lab h 712", expect.any(Array)]);
  // djvu's left,bottom,right,top kept as top-left, bottom-right.
  expect(parsed.lines[1]![2]!.slice(0, 4)).toEqual([100, 100, 160, 120]);

  const root = tempDir();
  const xml = djvuXml();
  const pageJpg = await sharp({ create: { width: 500, height: 700, channels: 3, background: "#ffffff" } }).jpeg().toBuffer();
  const asked: string[] = [];
  const fake = (async (u: string | URL | Request) => {
    const url = String(u);
    asked.push(url);
    if (url.includes("/metadata/")) return Response.json({ metadata: { title: "Polk's Gary City Directory", date: "1922", publisher: "R. L. Polk & Co." }, files: [{ name: "book_djvu.xml", size: String(xml.length) }, { name: "book_djvu.txt" }] });
    if (url.endsWith("book_djvu.xml")) return new Response(xml, { headers: { "content-length": String(xml.length) } });
    if (/\/page\/n\d+\.jpg$/.test(url)) return new Response(new Uint8Array(pageJpg), { headers: { "content-type": "image/jpeg" } });
    return new Response("no", { status: 404 });
  }) as typeof fetch;
  const corpus = new Corpus(new Database(":memory:"), join(root, "corpus"));
  const ia = new ArchiveImports(join(root, "corpus"), () => corpus.sync(), fake);
  const job = ia.start("https://archive.org/details/book");
  for (let i = 0; i < 100 && !["done", "failed"].includes(job.state); i++) await Bun.sleep(20);
  expect(job).toMatchObject({ state: "done", identifier: "book" });
  const [f] = corpus.list();
  expect(f).toMatchObject({ collection: "archive", units: 2 });
  expect(f!.meta).toMatchObject({ title: "Polk's Gary City Directory", published: "1922", publisher: "R. L. Polk & Co.", url: "https://archive.org/details/book", archive: true, units: "listings" });

  const smith = corpus.search({ q: "John A. Smith" });
  expect(smith[0]).toMatchObject({ name: "Smith Jno A", address: "712 Bway", page: "136", scan: 0 });
  // A misread surname found by its folded form, a business on another page.
  const paul = corpus.search({ q: "Smith Paul & Co", match: "business" });
  expect(paul[0]).toMatchObject({ page: "137", scan: 1 });

  const l = corpus.listing(f!.id, smith[0]!.unit)!;
  expect(l).toMatchObject({ scan: 0, page: [1000, 1400] });
  expect(l.boxes.map((b) => b.text)).toEqual(["Smith", "Jno", "A", "(Mary)", "lab", "h", "712", "Bway"]);
  const crop = await cropListing(l, ["John A. Smith", "712 Broadway"], (d, s) => ia.page(d, s));
  const m = await sharp(crop).metadata();
  expect(m.format).toBe("jpeg");
  // The page image is half the OCR's size: the crop is the listing's two lines, scaled, padded.
  expect(m.width).toBeLessThan(500);
  expect(m.height).toBeLessThan(80);
  // Highlighted: the crop isn't plain white any more.
  const { channels } = await sharp(crop).stats();
  expect(channels[2]!.min).toBeLessThan(200);
  // The scan page fetched once and kept.
  await cropListing(l, ["712 Broadway"], (d, s) => ia.page(d, s));
  expect(asked.filter((u) => u.includes("/page/n0.jpg")).length).toBe(1);

  // Removing it removes its folder.
  expect(corpus.remove(f!.id)).toBe(true);
  expect(corpus.list()).toEqual([]);
});

test("directory rows carry what found them: marked in the readback, and on a scanned listing's crop", () => {
  const hit = {
    id: "h1",
    source: "corpus",
    sourceTitle: "Your files",
    terms: ["John A. Smith", "712 Broadway"],
    stages: [{ id: "r", title: "Research" }],
    first: 0,
    relevance: 1,
    relevanceBy: "both",
    item: { title: "Smith Jno A", date: "1922", text: "Smith Jno A lab h 712 Bway\n(why)", image: "/api/corpus/abc/listing/4.jpg?mark=John%20A.%20Smith", data: { year: "1922", name: "Smith Jno A", address: "712 Bway" } },
  } as never;
  const d = buildDigest([hit], [], { flow: "person", subject: "John A. Smith" });
  expect(d.timeline[0]!.marks).toEqual(["John A. Smith", "712 Broadway"]);
  expect(d.timeline[0]!.image).toBe(`/api/corpus/abc/listing/4.jpg?mark=${encodeURIComponent("John A. Smith|712 Broadway")}`);
  expect(markedImage("https://example.org/x.jpg", ["a"])).toBe("https://example.org/x.jpg");
  expect(digestMarkdown(d, "John A. Smith")).toContain("**Smith Jno A** lab h **712 Bway**");
});

test("a building's other names are a place's: never turned around like a person's, and searched by shorter forms with the town", () => {
  const own = ownNames(["Shangri-La Gentleman's Club", "Shangri La"]);
  const s = searchNames("building", own, "Gary");
  expect(s.names).toEqual(expect.arrayContaining(["Shangri La", "Shangri La Gentleman's Club", "Shangrila Gentleman's Club"]));
  for (const bad of ["La Shangri", "La, Shangri", "S. La"]) expect(s.names).not.toContain(bad);
  expect(s.short).toEqual(expect.arrayContaining(["Shangri-La", "Shangrila"]));
  const phrases = searchPhrases("building", own, s.names, ["6225 Melton Road"], s.short, "Gary");
  // The papers read the hyphen as a space: one search for "Shangri-La" and "Shangri La".
  expect(phrases).toContain('"Shangri-La Gentleman\'s Club"');
  expect(phrases).not.toContain('"Shangri La Gentleman\'s Club"');
  // Without its type (with the town), the address finds "6225 Melton Rd." and "6225 Melton" too.
  expect(phrases).toContain('"6225 Melton" Gary');
  expect(searchPhrases("building", own, s.names, ["500 Lake Street"], [], "")).toContain('"500 Lake Street"');
  expect(phrases).not.toContain('"6225 Melton Road"');
  // A shorter name with the town: "Shangri-La" is in every paper in the country.
  expect(phrases).toContain('"Shangri-La" Gary');
  const honey = searchNames("organization", ownNames(["Honey's Gentlemen's Club"]), "Gary");
  expect(searchPhrases("organization", ["Honey's Gentlemen's Club"], honey.names, [], honey.short, "Gary")).toContain('"Honey\'s" Gary');
});

test("a street guide by bare headings: '15th Ave', then its houses by number, dashed or dotted", () => {
  const ls = parseDirectoryText(
    ["Smith John (Mary) lab h 100 Broadway", "15th Ave", "101 - Smith John", "103 - Vacant", "Brown Mary Mrs", "W 15TH AV (Contd)", "201 Lee Sam ........ 882-1234", "203 Kowalski Stan", "Adams Ann (Joe) tchr h 14 Lake"].map((text) => ({ text })),
  );
  const at = (re: RegExp) => ls.find((l) => re.test(l.text));
  expect(at(/Smith John$/)).toMatchObject({ kind: "household", address: "101 15th Ave", name: "Smith John" });
  expect(at(/Brown Mary/)).toMatchObject({ address: "103 15th Ave" });
  expect(at(/Lee Sam/)).toMatchObject({ address: "201 W 15th Av", name: "Lee Sam" });
  expect(at(/^Adams Ann/)).toMatchObject({ kind: "person", address: "14 Lake" });
  // A listing's name that starts like a street isn't one.
  const not = parseDirectoryText(["JOHNSON JOHN A", "112 Main", "114 Main"].map((text) => ({ text })));
  expect(not.some((l) => l.kind === "household")).toBe(false);
});

test("an OCR line file written by hand is a directory too", () => {
  const root = tempDir();
  mkdirSync(join(root, "corpus", "notes"), { recursive: true });
  writeFileSync(join(root, "corpus", "notes", "trip.txt"), "Went to the library.\n\nFound the 1925 directory and the 1930 one.\n");
  const corpus = new Corpus(new Database(":memory:"), join(root, "corpus"));
  expect(corpus.list()[0]!.meta.units).toBe("paragraphs");
});
