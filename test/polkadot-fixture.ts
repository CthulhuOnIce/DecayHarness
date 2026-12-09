/** PolkaDot output folders, as `polkadot process` writes them (only the parts DecayHarness reads). */
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const HEADER = "id,source,page,printed_page,section,kind,advertiser,heading,category,name,address,business_address,residence_address,occupation,employer,phones,ad_reference,linked_ads,text,crop,bbox_px,bbox_pdf";
const PNG = Buffer.from("89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d49444154789c6360000002000154a24f5d0000000049454e44ae426082", "hex");

type Entry = { id: string; page: number; printed: string; section: string; kind: string; name: string; address: string; occupation?: string; text: string; crop?: string; advertiser?: boolean };

const q = (v: unknown) => {
  const s = v === undefined || v === null ? "" : String(v);
  return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};

/** One edition: <dir>/<folder>/ with document.json, entries.csv, ads.csv and crops. */
export function polkadotEdition(dir: string, folder: string, pdf: string, entries: Entry[], ads: { id: string; name: string; address: string; text: string }[] = []): string {
  const out = join(dir, folder);
  mkdirSync(join(out, "crops", "entries"), { recursive: true });
  mkdirSync(join(out, "crops", "ads"), { recursive: true });
  writeFileSync(join(out, "document.json"), JSON.stringify({ summary: { source: `/scans/${pdf}`, pages: 558 }, config: { profile: "polk-1920s" }, files: {}, counts: {} }));
  const rows = entries.map((e) => {
    if (e.crop) writeFileSync(join(out, e.crop), PNG);
    return [e.id, "listing", e.page, e.printed, e.section, e.kind, e.advertiser ? "True" : "False", "", "", e.name, e.address, e.address, "", e.occupation ?? "", "", "", "", "", e.text, e.crop ?? "", "[0, 0, 10, 10]", "[0, 0, 5, 5]"].map(q).join(",");
  });
  writeFileSync(join(out, "entries.csv"), [HEADER, ...rows].join("\n") + "\n");
  writeFileSync(
    join(out, "ads.csv"),
    ["id,source,page,printed_page,section,kind,advertiser,category,name,address,phones,people,rotation,ad_group,occurrences,linked_entries,text,text_quality,crop,bbox_px,bbox_pdf", ...ads.map((a) => [a.id, "ad", 12, "8", "ads", "ad_box", "True", "Theatres", a.name, a.address, "", "", 0, "", 1, "", a.text, 0.9, "", "[]", "[]"].map(q).join(","))].join("\n") + "\n",
  );
  return out;
}

/** Two Gary editions, 1922 and 1925, in one folder (as a person keeps them). */
export function garyEditions(dir: string): string {
  polkadotEdition(
    dir,
    "gary1922",
    "Polk's Gary City Directory 1922.pdf",
    [
      { id: "p0130_e1", page: 130, printed: "214", section: "alphabetical", kind: "person", name: "Smith Jno A", address: "600 Bway", occupation: "clerk", text: "Smith Jno A (Mary) clk r 600 Bway", crop: "crops/entries/p0130_e1.png" },
      { id: "p0130_e2", page: 130, printed: "214", section: "alphabetical", kind: "business", name: "Palace Theatre", address: "791 Bway", text: "PALACE THEATRE 791 Bway", crop: "crops/entries/p0130_e2.png", advertiser: true },
      { id: "p0060_e9", page: 60, printed: "98", section: "street", kind: "street", name: "Palace Theatre", address: "791 Broadway", text: "791 Palace Theatre" },
      { id: "p0131_e4", page: 131, printed: "215", section: "alphabetical", kind: "person", name: "Smithers Paul", address: "12 W 5th av", text: "Smithers Paul lab r 12 W 5th av" },
    ],
    [{ id: "p0012_a1", name: "Palace Theatre", address: "791 Broadway", text: "PALACE THEATRE The Home of Paramount Pictures 791 Broadway" }],
  );
  polkadotEdition(dir, "gary1925", "Polk's Gary City Directory 1925.pdf", [
    { id: "p0140_e3", page: 140, printed: "230", section: "alphabetical", kind: "business", name: "Palace Theatre (The)", address: "791 Bway", text: "Palace Theatre (The) 791 Bway", crop: "crops/entries/p0140_e3.png" },
    { id: "p0062_e1", page: 62, printed: "101", section: "street", kind: "street", name: "Gary Drug Co", address: "789 Broadway", text: "789 Gary Drug Co" },
  ]);
  return dir;
}
