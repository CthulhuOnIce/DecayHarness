import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { NoBackend } from "../src/backends/none";
import { fakeWeb } from "./fake-web";
import { setup, until } from "./helpers";
import { garyEditions, polkadotEdition } from "./polkadot-fixture";

const PACK = readFileSync(join(import.meta.dir, "../pipelines/research-pack.yaml"), "utf8");

async function pack(editions: (dir: string) => void) {
  const web = fakeWeb();
  const { engine } = await setup({ p: PACK }, new NoBackend(), { fetch: web.fetchFn });
  const dir = mkdtempSync(join(tmpdir(), "polkadot-"));
  editions(dir);
  engine.corpus.link(dir, "gary-directories");
  return engine;
}

const listing = (id: string, name: string, address: string, text: string, kind = "business") => ({ id, page: 10, printed: "20", section: "alphabetical", kind, name, address, text });

test("a building: the skeleton, its tenants year by year, the editions that list no one, and what to read first", async () => {
  // PolkaDot's output for four editions: 1922 and 1925 list the Palace; 1930 lists only a drug store
  // on the parcel (765-95 Broadway); 1935 lists no one there.
  const engine = await pack((dir) => {
    garyEditions(dir);
    polkadotEdition(dir, "gary1930", "Polk's Gary City Directory 1930.pdf", [
      { id: "p0150_e1", page: 150, printed: "240", section: "alphabetical", kind: "business", name: "Gary Drug Co", address: "789 Bway", text: "Gary Drug Co 789 Bway" },
    ]);
    polkadotEdition(dir, "gary1935", "Polk's Gary City Directory 1935.pdf", [listing("e1", "Elm Bakery", "300 Bway", "Elm Bakery 300 Bway")]);
  });
  const run = await engine.createRun({ pipelineId: "p", title: "Palace Theater", issue: "", subjects: [{ name: "Palace Theater", kind: "building", address: "791 Broadway, Gary, IN" }] });
  const waiting = await until(engine, run.id, "waiting", "failed", "succeeded");
  expect(waiting.status).toBe("waiting");
  expect(waiting.stage).toBe("review");

  const vars = engine.runVariables(run.id)[""]!;
  expect(vars.flow).toEqual(["building"]);
  expect(vars.names).toContain("Palace Theatre");
  expect(vars.addresses).toContain("791 Bway");
  expect(vars.search_terms).toContain('"Palace Theater"');
  // The parcel is "765-95 BROADWAY": each number on its side of the street is searched.
  expect(vars.house_addresses).toEqual(expect.arrayContaining(["765 Broadway", "767 Broadway", "791 Broadway", "795 Broadway"]));
  expect(vars.house_addresses).not.toContain("766 Broadway");
  expect(engine.store.log(run.id).find((e) => e.kind === "branch")?.body).toContain("→ **building**");

  const d = engine.researchDigest(run.id);
  expect(d.flow).toBe("building");
  expect([...new Set(d.timeline.map((t) => t.year))]).toEqual(["1922", "1925", "1930"]);
  expect(d.timeline.find((t) => t.year === "1922" && t.section === "alphabetical")).toMatchObject({ by: "both", page: "214", listing: "PALACE THEATRE 791 Bway", number: "791" });
  // Another tenant of the parcel, by its address; the Palace first in its year, being at 791 after 789 on the street.
  expect(d.timeline.filter((t) => t.year === "1930").map((t) => [t.listing, t.by])).toEqual([["Gary Drug Co 789 Bway", "address"]]);
  expect(d.timeline.filter((t) => t.year === "1925").map((t) => t.number)).toEqual(["789", "791"]);
  expect(d.notListed).toEqual([{ title: "Polk's Gary City Directory 1935", year: "1935" }]);
  expect(d.timeline.find((t) => t.image)?.image).toMatch(/^\/api\/corpus\/.+\/asset\?path=crops/);
  expect(d.searched.lines.join("\n")).toContain("765-95 BROADWAY → 765, 767 … 795");
  expect(d.searched.lines.join("\n")).toMatch(/4 directories, 1922–1935/);
  const md = readFileSync(join(waiting.workspace!, "RESEARCH.md"), "utf8");
  expect(md).toContain("## Tenants by year");
  expect(md).toContain("No one listed at these addresses: 1935");
  expect(md).toContain("## What was searched");

  // Results are scored by whether they name the subject or are at its address.
  const hits = engine.research(run.id);
  expect(hits.find((h) => /Elm Bakery/.test(h.item.title))).toBeUndefined();
  expect(hits.find((h) => h.item.title.startsWith("PALACE") || h.item.title.startsWith("Palace Theatre, 791"))?.relevanceBy).toBe("both");

  // The conversation: a line per lookup, not the results.
  for (const e of engine.store.log(run.id).filter((x) => x.kind === "lookup")) expect(e.body.split("\n").length).toBeLessThan(6);
  // The skeleton was written; the directories weren't put into it by themselves.
  const bundle = readFileSync(join(waiting.workspace!, "bundle.json"), "utf8");
  expect(bundle).toContain("Palace Theater");
  expect(bundle).not.toContain("Polk's Gary City Directory");
});

test("a building at a range: each number on its side, round again for a range a listing gives, and the years no one was there", async () => {
  const engine = await pack((dir) => {
    polkadotEdition(dir, "gary1940", "Polk's Gary City Directory 1940.pdf", [
      listing("e1", "Novak Paul", "902 Bway", "Novak Paul (Anna) tailor 902 Bway", "person"),
      listing("e2", "Gary Drug Co", "906 Bway", "Gary Drug Co 906 Bway"),
      listing("e3", "Lake Hotel", "908-12 Bway", "Lake Hotel 908-12 Bway"),
      listing("e4", "Smith's Garage", "912 Bway", "Smith's Garage 912 Bway"),
      listing("e5", "Corner Tavern", "901 Bway", "Corner Tavern 901 Bway"),
    ]);
    polkadotEdition(dir, "gary1945", "Polk's Gary City Directory 1945.pdf", [listing("e1", "Elm Bakery", "300 Bway", "Elm Bakery 300 Bway")]);
  });
  const run = await engine.createRun({ pipelineId: "p", title: "900-910 Broadway", issue: "", subjects: [{ name: "900-910 Broadway", kind: "building", address: "900-910 Broadway, Gary, IN" }] });
  const waiting = await until(engine, run.id, "waiting", "failed", "succeeded");
  expect(waiting.stage).toBe("review");

  const vars = engine.runVariables(run.id)[""]!;
  expect(vars.places).toEqual(expect.arrayContaining(["900-910 Broadway, Gary, IN", "908-12 Bway"]));
  expect(vars.house_addresses).toEqual(["900 Broadway", "902 Broadway", "904 Broadway", "906 Broadway", "908 Broadway", "910 Broadway", "912 Broadway"]);
  const log = engine.store.log(run.id);
  expect(log.find((e) => e.kind === "vars" && /so round again/.test(e.body))).toBeTruthy();

  const d = engine.researchDigest(run.id);
  const in1940 = d.timeline.filter((t) => t.year === "1940");
  expect(in1940.map((t) => t.number)).toEqual(["902", "906", "908-12", "912"]);
  expect(d.timeline.some((t) => /Corner Tavern/.test(t.listing))).toBe(false); // across the street: not searched
  expect(d.notListed.map((e) => e.year)).toEqual(["1945"]);
  expect(d.searched.lines.join("\n")).toContain("900-910 Broadway → 900, 902 … 910");
  const md = readFileSync(join(waiting.workspace!, "RESEARCH.md"), "utf8");
  expect(md).toMatch(/\| 1940 \| \*\*902 Bway:\*\* Novak Paul · \*\*906 Bway:\*\* Gary Drug Co · \*\*908-12 Bway:\*\* Lake Hotel · \*\*912 Bway:\*\* Smith's Garage \|/);
  expect(md).toContain("No one listed at these addresses: 1945");
});

test("a person: every printed form of the name, where they lived and worked by year, and no map stages", async () => {
  const engine = await pack((dir) => {
    garyEditions(dir);
    polkadotEdition(dir, "gary1930", "Polk's Gary City Directory 1930.pdf", [listing("e1", "Smith John A", "712 Bway", "Smith John A (Mary) foreman Gary Wks r 712 Bway", "person")]);
  });
  const run = await engine.createRun({ pipelineId: "p", title: "John A. Smith", issue: "", subjects: [{ name: "John A. Smith" }] });
  const waiting = await until(engine, run.id, "waiting", "failed", "succeeded");
  expect(waiting.stage).toBe("review");
  const vars = engine.runVariables(run.id)[""]!;
  expect(vars.flow).toEqual(["person"]);
  expect(vars.names).toEqual(expect.arrayContaining(["Smith Jno A", "Smith John A"]));

  const d = engine.researchDigest(run.id);
  expect(d.flow).toBe("person");
  expect(d.timeline.map((t) => [t.year, t.address])).toEqual([
    ["1922", "600 Bway"],
    ["1930", "712 Bway"],
  ]);
  expect(d.timeline.some((t) => /Smithers/.test(t.listing))).toBe(false);
  // A person has no place to map.
  const stages = new Set(engine.store.log(run.id).map((e) => e.stage));
  for (const s of ["sanborn", "maps", "aerials", "parcel", "tenants"]) expect(stages.has(s)).toBe(false);
  expect(readFileSync(join(waiting.workspace!, "RESEARCH.md"), "utf8")).toContain("## Where they lived and worked");
});

test("an organization: its shorter names are searched but only a lead, and others at its addresses are set apart", async () => {
  const engine = await pack((dir) => {
    polkadotEdition(dir, "gary1922", "Polk's Gary City Directory 1922.pdf", [
      listing("e1", "Sears Roebuck & Co", "839 Bway", "Sears Roebuck & Co dept store 839 Bway"),
      listing("e2", "Kresge S S Co", "839-41 Bway", "Kresge S S Co 5 and 10c store 839-41 Bway"),
      listing("e3", "Woolworth F W Co", "841 Bway", "Woolworth F W Co 841 Bway"),
    ]);
    polkadotEdition(dir, "gary1925", "Polk's Gary City Directory 1925.pdf", [listing("e1", "Sears Store", "1100 Bway", "Sears Store 1100 Bway")]);
  });
  const run = await engine.createRun({ pipelineId: "p", title: "Sears, Roebuck & Co.", issue: "", subjects: [{ name: "Sears, Roebuck & Co.", kind: "organization", address: "839 Broadway, Gary, IN" }] });
  const waiting = await until(engine, run.id, "waiting", "failed", "succeeded");
  expect(waiting.stage).toBe("review");
  const vars = engine.runVariables(run.id)[""]!;
  expect(vars.flow).toEqual(["organization"]);
  expect(vars.short_names).toEqual(["Sears Roebuck", "Sears"].filter((x) => !vars.names!.includes(x)));
  expect(vars.short_names).toContain("Sears");
  expect(vars.house_addresses).toEqual(expect.arrayContaining(["839 Broadway", "841 Broadway"]));

  const d = engine.researchDigest(run.id);
  expect(d.flow).toBe("organization");
  const sears = d.timeline.find((t) => t.year === "1922" && /Sears/.test(t.listing));
  expect(sears?.by).toBe("both");
  expect(d.timeline.find((t) => t.year === "1925")).toMatchObject({ by: "partial", listing: "Sears Store 1100 Bway" });
  expect(d.timeline.filter((t) => t.also).map((t) => t.name)).toEqual(["Kresge S S Co", "Woolworth F W Co"]);
  const md = readFileSync(join(waiting.workspace!, "RESEARCH.md"), "utf8");
  expect(md).toContain("## Listings and locations");
  expect(md).toContain("check: partial name");
  expect(md).toContain("Also at its addresses:");
  expect(md).toContain("Short forms");
});

test("a result names the subject, is at its address, or both; one that never names the town counts for less", async () => {
  const { relevance } = await import("../src/engine/research");
  const about = { names: ["Palace Theater"], addresses: ["791 Broadway"], city: "Gary" };
  expect(relevance({ title: "Gary Post-Tribune, 1931-05-02", text: "the Palace Theatre at 791 Broadway reopened" }, about)).toMatchObject({ score: 1, by: "both" });
  expect(relevance({ title: "The Freeman, 1912", text: "Palace theater Chattanooga Tenn week of July" }, about)).toMatchObject({ score: 0.75 });
  expect(relevance({ title: "The Freeman, 1912", text: "Palace theater Chattanooga Tenn week of July" }, about).by).toBeUndefined();
  expect(relevance({ title: "Gary news", text: "a fire on Washington street" }, about).score).toBe(0);
});
