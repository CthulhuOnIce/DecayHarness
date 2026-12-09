import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { NoBackend } from "../src/backends/none";
import { type Bundle, namesOf } from "../src/core/bundle";
import { guessColumns, parseDelimited } from "../src/core/delimited";
import { loadPipeline } from "../src/core/yamlio";
import { Corpus } from "../src/engine/corpus";
import { setup, until } from "./helpers";

const DIRECTORY_CSV = `Name,Address,Listed in,Page,Note
"Smith Jno A (Mary)",512 Bway,1925,214,clk
Smith Wm H,12 Main,1925,214,lab
"Ridgely's Drug Store Inc",600 Bway,1947,88,
Gary Land Co,404-18 w 5th av,1947,91,"real estate, ""office"""
`;

const OCR = `--- p. 213 ---
Smith Geo W carp h 1100 Jackson
Smith J A clk Gary Hotel r 512 Bway
--- p. 214 ---
Smithers Saml lab h 77 Adams
Jones John A tailor 600 Bway
`;

const corpusIn = () => new Corpus(new Database(":memory:"), mkdtempSync(join(tmpdir(), "corpus-")));

describe("spreadsheets", () => {
  test("quotes, doubled quotes, separators; columns guessed from the header", () => {
    const rows = parseDelimited(DIRECTORY_CSV);
    expect(rows[1]).toEqual(["Smith Jno A (Mary)", "512 Bway", "1925", "214", "clk"]);
    expect(rows[4]![4]).toBe('real estate, "office"');
    expect(parseDelimited("a\tb\n1\t2\n")).toEqual([["a", "b"], ["1", "2"]]);
    expect(guessColumns(rows[0]!)).toEqual({ name: "Name", address: "Address", year: "Listed in", page: "Page", note: "Note" });
    expect(guessColumns(["Resident", "Residence", "Frame"])).toEqual({ name: "Resident", address: "Residence", page: "Frame" });
  });
});

describe("the corpus", () => {
  test("a person in any printed form, a business, an address in a range; text by line with its page", () => {
    const c = corpusIn();
    const csv = c.add({ collection: "directories", name: "polk.csv", content: DIRECTORY_CSV, meta: { title: "Polk's Gary City Directory", kind: "directory", published: "1925" } });
    expect(csv.units).toBe(4);
    expect(csv.meta.columns?.page).toBe("Page");
    c.add({ collection: "ocr", name: "calumet.txt", content: OCR, meta: { title: "Calumet District Directory 1947", kind: "directory", published: "1947" } });

    const smith = c.search({ q: "John A. Smith" });
    expect(smith.map((h) => [h.name ?? h.text, h.score])).toEqual([
      ["Smith Jno A (Mary)", 1],
      ["Smith J A clk Gary Hotel r 512 Bway", 0.85],
    ]);
    expect(smith[0]!.page).toBe("214");
    expect(smith[1]!.page).toBe("213");
    // Lower scores on request: the surname alone.
    expect(c.search({ q: "John A. Smith", minScore: 0.2 }).length).toBe(4);
    expect(c.search({ q: "Ridgelys Drug Store" })[0]!.address).toBe("600 Bway");
    expect(c.search({ q: "410 W. 5th Avenue" })[0]!.name).toBe("Gary Land Co");
    expect(c.search({ q: "600 Broadway" }).map((h) => h.name ?? h.text)).toEqual(["Ridgely's Drug Store Inc", "Jones John A tailor 600 Bway"]);
    expect(c.search({ q: "600 Broadway", collection: "ocr" })).toHaveLength(1);
    expect(c.search({ q: "600 Broadway", from: 1940 })).toHaveLength(2);
    expect(c.search({ q: "600 Broadway", to: 1930 })).toHaveLength(0);
    expect(c.search({ q: "tailor", match: "text" })[0]!.text).toContain("Jones John A");
    expect(c.stats()).toEqual({ files: 2, units: 8, collections: ["directories", "ocr"] });
  });

  test("files dropped in the folder are found; a sidecar describes them; removing a file drops it", () => {
    const c = corpusIn();
    writeFileSync(join(c.dir, "notes.txt"), "Para one about the Palace Theater.\n\nPara two, more about the theatre on Broadway\nwrapped onto a second line.\n");
    expect(c.list()).toHaveLength(1);
    expect(c.list()[0]!.described).toBe(false);
    expect(c.search({ q: "Palace Theatre" })[0]!.text).toBe("Para one about the Palace Theater.");
    expect(c.search({ q: "broadway second", match: "text" })[0]!.text).toBe("Para two, more about the theatre on Broadway wrapped onto a second line.");
    writeFileSync(join(c.dir, "notes.txt.source.json"), JSON.stringify({ title: "My notes", kind: "other" }));
    const f = c.list()[0]!;
    expect(f.described).toBe(true);
    expect(f.meta.title).toBe("My notes");
    expect(c.remove(f.id)).toBe(true);
    expect(c.list()).toEqual([]);
  });

  test("a lookup stage searches the corpus for every name variant; results cite the document with its page, and stay out of the library", async () => {
    const yaml = `name: Directories
stages:
  terms:
    type: vars
    set: { who: ["\${subject.name}", "\${subject.address}"] }
    on: { done: dirs }
  dirs:
    type: lookup
    source: corpus
    args: { q: "\${term}" }
    for_each: { var: who, as: term }
    save: { pick: all, names: [{ name: "\${data.name}", from: "\${data.year}" }] }
    on: { found: done, empty: done, error: done }
  done: { type: end }
`;
    expect(loadPipeline(yaml).diagnostics).toEqual([]);
    const { engine, store } = await setup({ p: yaml }, new NoBackend());
    engine.corpus.add({ collection: "directories", name: "polk.csv", content: DIRECTORY_CSV, meta: { title: "Polk's Gary City Directory", kind: "directory", published: "1925" } });
    const run = await engine.createRun({ pipelineId: "p", title: "John A. Smith", issue: "", subjects: [{ name: "John A. Smith", kind: "person", address: "512 Broadway" }] });
    const done = await until(engine, run.id, "succeeded", "failed");
    expect(done.status, store.log(run.id).map((e) => `${e.kind} ${e.stage}: ${e.body.slice(0, 300)}`).join("\n")).toBe("succeeded");
    const hits = engine.research(run.id);
    // Found by the name and by the address: one result, both terms.
    expect(hits).toHaveLength(1);
    expect(hits[0]!.terms).toEqual(["John A. Smith", "512 Broadway"]);
    expect(hits[0]!.item.cite).toMatchObject({ title: "Polk's Gary City Directory", detail: "p. 214" });
    const b = JSON.parse(readFileSync(join(done.workspace, "bundle.json"), "utf8")) as Bundle;
    expect(b.sources).toEqual([{ key: "polk-s-gary-city-directory", title: "Polk's Gary City Directory", kind: "directory", published: "1925" }]);
    expect(namesOf(b.pages[0]!)).toEqual([{ name: "Smith Jno A (Mary)", from: "1925", source: "polk-s-gary-city-directory", source_detail: "p. 214" }]);
    // The document goes into the library once the article cites it; the transcription's rows never do.
    expect(engine.library.search("Polk").map((h) => h.source.title)).toEqual(["Polk's Gary City Directory"]);
    expect(engine.library.search("Jno")).toEqual([]);
  });
});

test("directory transcriptions of any era: split name and address columns, the year from the file name", async () => {
  const { guessColumns, rowNameAddress } = await import("../src/core/delimited");
  const header = ["Last name", "First name", "No.", "Street", "Occupation", "Page"];
  const cols = guessColumns(header);
  expect(cols).toEqual({ surname: "Last name", given: "First name", number: "No.", street: "Street", occupation: "Occupation", page: "Page" });
  expect(rowNameAddress({ "Last name": "Smith", "First name": "Jno A", "No.": "600", Street: "Bway" }, cols)).toEqual({ name: "Smith Jno A", address: "600 Bway" });

  const { engine } = await (await import("./helpers")).setup({ p: "stages: { done: { type: end } }" }, new (await import("../src/backends/none")).NoBackend());
  const f = engine.corpus.add({
    collection: "directories",
    name: "gary-1958-householders.csv",
    content: "Last name,First name,No.,Street,Occupation,Page\nSmith,Jno A,900,Bway,clerk,12\nNovak,Paul,906,Broadway,steelwkr,12\n",
  });
  expect(f.meta.published).toBe("1958");
  const byName = engine.corpus.search({ q: "John A. Smith" });
  expect(byName[0]).toMatchObject({ name: "Smith Jno A", address: "900 Bway", year: "1958", page: "12" });
  const byAddress = engine.corpus.search({ q: "906 Broadway" });
  expect(byAddress.map((h) => h.name)).toEqual(["Novak Paul"]);
});
