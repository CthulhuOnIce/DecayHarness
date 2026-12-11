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
  // One checklist for the subject, not a line per stage, branch or variable.
  const cards = engine.store.log(run.id).filter((e) => e.data?.research);
  expect(cards).toHaveLength(1);
  expect(cards[0]!.body).toStartWith("**Palace Theater** · a building");
  expect(cards[0]!.body).toMatch(/✓ \*\*Your directories\*\*: \d+ listings in 3 of 4 editions \(1922–1930\)/);
  expect(cards[0]!.body).toMatch(/✓ \*\*Aerials\*\*/);
  expect(engine.store.log(run.id).some((e) => e.kind === "branch" || e.kind === "vars")).toBe(false);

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

  // The conversation: a checklist (a line a source), not the results.
  for (const e of engine.store.log(run.id).filter((x) => x.kind === "lookup")) expect(e.body.split("\n").length).toBeLessThan(16);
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
  // The listing's range (908-12) was searched number by number too.
  expect(vars.places).toContain("908-12 Bway");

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
  // A person has no place to map; the papers get the forms a paper prints, not "J. Smith".
  const card = engine.store.log(run.id).find((e) => e.data?.research)!.body;
  expect(card).toStartWith("**John A. Smith** · a person");
  for (const s of ["Parcel", "Maps", "Aerials", "Photographs"]) expect(card).not.toContain(`**${s}**`);
  expect(vars.search_terms).toEqual(['"John A. Smith"', '"John Smith"']);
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

test("a group: each subject researched in turn, one checklist each, a section each, and possible matches to check", async () => {
  const engine = await pack((dir) => {
    garyEditions(dir);
    polkadotEdition(dir, "gary1940", "Polk's Gary City Directory 1940.pdf", [
      listing("e1", "Novak Paul", "902 Bway", "Novak Paul (Anna) tailor 902 Bway", "person"),
      listing("e2", "Lake Hotel", "908-12 Bway", "Lake Hotel 908-12 Bway"),
      // A misread surname: not taken as him, but offered to check.
      listing("e3", "Smiht John A", "712 Bway", "Smiht John A foreman r 712 Bway", "person"),
    ]);
  });
  const run = await engine.createRun({
    pipelineId: "p",
    title: "Broadway",
    issue: "",
    subjects: [
      { name: "Office Building (SB#16)", kind: "building", address: "900-910 Broadway, Gary, IN" },
      { name: "John A. Smith", kind: "person" },
      { name: "Palace Theater", kind: "building", address: "791 Broadway, Gary, IN" },
    ],
  });
  const waiting = await until(engine, run.id, "waiting", "failed", "succeeded");
  expect(waiting.stage).toBe("review");
  const log = engine.store.log(run.id);

  // One subject's whole research, its streets and its skeleton, before the next one starts.
  const cards = log.filter((e) => e.data?.research);
  expect(cards.map((e) => e.data?.subject)).toEqual(["Office Building (SB#16)", "John A. Smith", "Palace Theater"]);
  expect(cards.map((e) => e.data?.flow)).toEqual(["building", "person", "building"]);
  const order = log.filter((e) => e.kind === "compose" || e.data?.research).map((e) => `${e.kind === "compose" ? "compose" : "research"}`);
  expect(order).toEqual(["research", "compose", "research", "compose", "research", "compose"]);
  for (const e of log.filter((x) => x.kind === "lookup")) expect(e.data?.research).toBe(true);

  // Each subject's own variables; "Office Building" says what it is, not which one, so it isn't searched as a name.
  const vars = engine.runVariables(run.id);
  const office = Object.entries(vars).find(([k]) => /office/i.test(k))![1];
  expect(office.names ?? []).toEqual([]);
  expect(office.house_addresses).toEqual(expect.arrayContaining(["900 Broadway", "910 Broadway", "912 Broadway"]));
  const smith = Object.entries(vars).find(([k]) => /smith/i.test(k))![1];
  expect(smith.flow).toEqual(["person"]);

  // The readback: a digest per subject.
  const d = engine.researchDigest(run.id, "John A. Smith");
  expect(d.subject).toBe("John A. Smith");
  expect(d.timeline.map((t) => t.year)).toEqual(["1922"]);
  expect(d.maybe.map((t) => t.listing)).toEqual(["Smiht John A foreman r 712 Bway"]);
  expect(d.maybe[0]!.why).toContain("one letter off Smith");
  const o = engine.researchDigest(run.id, "Office Building (SB#16)");
  expect(o.timeline.map((t) => t.name)).toEqual(["Novak Paul", "Lake Hotel"]);
  expect(o.timeline.some((t) => /Smith/.test(t.listing))).toBe(false);
  const palace = engine.researchDigest(run.id, "Palace Theater");
  expect(palace.aerials.length).toBeGreaterThan(3);
  expect(palace.place.some((h) => h.source === "indiana_aerials")).toBe(false);

  const md = readFileSync(join(waiting.workspace!, "RESEARCH.md"), "utf8");
  expect(md).toStartWith("# Research: Broadway");
  expect(md).toMatch(/- \*\*\[John A\. Smith\]\(#research-john-a-smith\)\*\* \(person\): 1 directory listing \(1922\) · 1 possible/);
  expect(md).toContain("## Office Building (SB#16)");
  expect(md).toContain("### Possible matches");
  expect(md).toContain("### Aerial photos, year by year");
  // The office building couldn't be placed (the fake geocoder knows one address): said once, not per source.
  expect(cards[0]!.body).toContain("✗ **The place**");
  expect(cards[0]!.body).not.toContain("**Aerials**");
});

test("inside a loop over the subjects, a lookup and a branch act on the current subject only", async () => {
  const web = fakeWeb();
  const yaml = `
name: Per subject
stages:
  each:
    type: loop
    items: subjects
    on: { next: what, done: done }
  what:
    type: branch
    cases: { person: person }
    on: { person: people, other: places }
  people:
    type: vars
    set: { said: "person \${subject.name}" }
    on: { done: each }
  places:
    type: lookup
    source: wikidata
    args: { q: "\${subject.name}" }
    report: summary
    on: { found: each, empty: each, error: each }
  done: { type: end, status: success }
`;
  const { engine } = await setup({ p: yaml }, new NoBackend(), { fetch: web.fetchFn });
  const run = await engine.createRun({ pipelineId: "p", title: "Two", issue: "", subjects: [{ name: "Mary Jones", kind: "person" }, { name: "Palace Theater", kind: "building" }] });
  const done = await until(engine, run.id, "succeeded", "failed");
  expect(done.status).toBe("succeeded");
  const log = engine.store.log(run.id);
  // Each branch decided by its own subject.
  expect(log.filter((e) => e.kind === "branch").map((e) => e.outcome)).toEqual(["person", "other"]);
  // The lookup ran once, for the Palace only.
  const lookups = log.filter((e) => e.kind === "lookup");
  expect(lookups).toHaveLength(1);
  expect(lookups[0]!.body).not.toContain("Mary Jones");
  const vars = engine.runVariables(run.id);
  expect(Object.values(vars).flatMap((v) => v.said ?? [])).toEqual(["person Mary Jones"]);
});

test("subjects with the same name: each researched once, each its own readback, and nothing in the Research tab repeats", async () => {
  const engine = await pack((dir) => garyEditions(dir));
  const run = await engine.createRun({
    pipelineId: "p",
    title: "Survey sheet",
    issue: "",
    subjects: [
      { name: "Office Building", kind: "building", address: "900-910 Broadway, Gary, IN" },
      { name: "Office Building", kind: "building", address: "791 Broadway, Gary, IN" },
      { name: "Office Building", kind: "building", address: "900-910 Broadway, Gary, IN" },
    ],
  });
  const waiting = await until(engine, run.id, "waiting", "failed", "succeeded");
  expect(waiting.stage).toBe("review");

  // Three checklists, one per subject: the third, the same as the first, isn't folded into it.
  const labels = ["Office Building · 900-910 Broadway", "Office Building · 791 Broadway", "Office Building · 900-910 Broadway (2)"];
  const cards = engine.store.log(run.id).filter((e) => e.data?.research);
  expect(cards.map((e) => e.data?.subject)).toEqual(labels);
  expect(engine.researchDigests(run.id).map((d) => d.subject)).toEqual(labels);
  expect(Object.keys(engine.runVariables(run.id)).filter((k) => /office/i.test(k))).toHaveLength(3);

  const { createApp } = await import("../src/server/app");
  const app = createApp(engine, { version: "test", webDir: mkdtempSync(join(tmpdir(), "web-")), trustAll: true });
  const r = (await (await app.request(`http://127.0.0.1/api/runs/${run.id}/research`)).json()) as {
    subjects: { id: string }[];
    hits: { id: string }[];
  };
  expect(r.subjects.map((s) => s.id)).toEqual(labels);
  expect(new Set(r.hits.map((h) => h.id)).size).toBe(r.hits.length);
  const one = await app.request(`http://127.0.0.1/api/runs/${run.id}/research?subject=${encodeURIComponent(labels[1]!)}`);
  expect(((await one.json()) as { digest: { subject: string } }).digest.subject).toBe(labels[1]!);

  const page = await app.request(`http://127.0.0.1/api/runs/${run.id}/research.md`);
  expect(page.headers.get("content-type")).toContain("text/markdown");
  const text = await page.text();
  for (const l of labels) expect(text).toContain(`## ${l}`);
  expect(readFileSync(join(waiting.workspace!, "RESEARCH.md"), "utf8")).toBe(text);
});
