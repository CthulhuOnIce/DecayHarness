import { expect, test } from "bun:test";
import { existsSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { NoBackend } from "../src/backends/none";
import { garyEditions } from "./polkadot-fixture";
import { setup } from "./helpers";

test("PolkaDot output folders are searched where they are, as directory editions with crops", async () => {
  const dir = garyEditions(mkdtempSync(join(tmpdir(), "polkadot-")));
  const { engine } = await setup({ p: "stages: { done: { type: end } }" }, new NoBackend());
  engine.corpus.link(dir, "gary-directories");
  const files = engine.corpus.list();
  expect(files.map((f) => f.path).sort()).toEqual(["gary-directories/gary1922/ads.csv", "gary-directories/gary1922/entries.csv", "gary-directories/gary1925/ads.csv", "gary-directories/gary1925/entries.csv"]);
  const e22 = files.find((f) => f.path === "gary-directories/gary1922/entries.csv")!;
  expect(e22.meta).toMatchObject({ title: "Polk's Gary City Directory 1922", published: "1922", publisher: "R. L. Polk & Co.", kind: "directory", polkadot: true });
  expect(e22.linked).toBe(true);
  expect(e22.units).toBe(4);

  // A person, in the order a directory prints them; not Smithers.
  const smith = engine.corpus.search({ q: "John A. Smith" });
  expect(smith.map((h) => h.name)).toEqual(["Smith Jno A"]);
  expect(smith[0]).toMatchObject({ year: "1922", page: "214", image: "crops/entries/p0130_e1.png" });
  expect(smith[0]!.text).toContain("Smith Jno A (Mary) clk r 600 Bway");
  expect(engine.corpus.asset(smith[0]!.file.id, smith[0]!.image!)).toBeTruthy();
  expect(engine.corpus.asset(smith[0]!.file.id, "../../etc/passwd.png")).toBeNull();

  // An address across editions: the listing, the street guide and the ad, 1922 and 1925; not 789.
  const at = engine.corpus.search({ q: "791 Broadway", limit: 50 });
  expect(at.map((h) => h.year).sort()).toEqual(["1922", "1922", "1922", "1925"]);
  expect(at.every((h) => /palace/i.test(h.name ?? ""))).toBe(true);

  // Described once for the edition, for its entries and its ads.
  engine.corpus.describe(e22.id, { title: "Polk's Gary (Indiana) City Directory, 1922", url: "https://archive.org/details/gary-city-directory-1922-images" });
  expect(existsSync(join(dir, "gary1922", "source.json"))).toBe(true);
  const ads = engine.corpus.list().find((f) => f.path === "gary-directories/gary1922/ads.csv")!;
  expect(ads.meta.title).toBe("Polk's Gary (Indiana) City Directory, 1922");
  expect(() => engine.corpus.remove(ads.id)).toThrow(/unlink/);

  // As a lookup: the crop is the result's picture, and it cites the edition with the page.
  const r = await engine.lookups.run("corpus", { q: "Palace Theater" }, undefined as never, {});
  const listing = r.items.find((i) => i.data?.year === "1922" && i.data?.section === "alphabetical")!;
  expect(listing.image).toBe(`/api/corpus/${e22.id}/asset?path=${encodeURIComponent("crops/entries/p0130_e2.png")}`);
  expect(listing.cite).toMatchObject({ title: "Polk's Gary (Indiana) City Directory, 1922", detail: "p. 214", published: "1922" });
  expect(listing.url).toBeUndefined();
  expect(new Set(r.items.map((i) => i.title)).size).toBe(r.items.length);

  // The Internet Archive's file names make a title too.
  const { polkadotEdition } = await import("./polkadot-fixture");
  polkadotEdition(dir, "ia1958", "calumet-district-directory-1958-images_202301_text.pdf", [{ id: "x", page: 1, printed: "1", section: "telephone", kind: "person", name: "Hagen Glenn W", address: "3111 W 45th av", text: "Hagen Glenn W 3111W45thAv Gary" }]);
  const ia = engine.corpus.list().find((f) => f.path === "gary-directories/ia1958/entries.csv")!;
  expect(ia.meta).toMatchObject({ title: "Calumet District Directory 1958", published: "1958" });

  expect(engine.corpus.unlink(dir)).toBe(true);
  expect(engine.corpus.list()).toHaveLength(0);
});
