/**
 * The research stage's thinking, apart from the searching: what a subject is
 * (a person, an organization or a building), the names and addresses to look
 * for, the phrases to give the newspapers, and the checklist the
 * conversation gets.
 */
import { addressVariants, applyFilters, businessVariants, cleanSubjectName, guessShape, houseNumbers, isGenericName, parseAddress, parsePerson, personVariants, shortForms, unique } from "../core/names";

export type Flow = "person" | "organization" | "building";

const PERSON = ["person", "people", "individual", "family"];
const ORGANIZATION = ["organization", "business", "company", "firm", "store", "church", "congregation", "school", "club", "union", "institution"];

/**
 * A person, an organization or a building: the kind asked for, else the
 * subject's (or its page's) kind, else what the name looks like. An event, a
 * piece of media or a kind nobody named is researched as a building, led by
 * its address.
 */
export function researchFlow(asked: string, kind: string | undefined, name: string): Flow {
  if (asked === "person" || asked === "organization" || asked === "building") return asked;
  const k = (kind ?? "").trim().toLowerCase();
  if (PERSON.includes(k)) return "person";
  if (ORGANIZATION.includes(k)) return "organization";
  if (k) return "building";
  const shape = guessShape(cleanSubjectName(name));
  return shape === "person" ? "person" : shape === "business" && !isGenericName(name) ? "organization" : "building";
}

/** "a building", "an organization": for the checklist's heading. */
export function flowLabel(f: Flow): string {
  return f === "organization" ? "an organization" : f === "person" ? "a person" : "a building";
}

/** The names it may be printed under: not catalogue numbers, not an address, not a name that only says what kind of place it is. */
export function ownNames(names: string[]): string[] {
  return unique(names.map(cleanSubjectName).filter((n) => n && n !== "(unnamed page)" && guessShape(n) !== "address" && !isGenericName(n)));
}

/** Every printed form of its names, for the directories; and for an organization, the shorter names it was listed under. */
export function searchNames(flow: Flow, names: string[], city?: string): { names: string[]; short: string[] } {
  if (flow === "person") return { names: unique(names.flatMap(personVariants)), short: [] };
  if (flow === "organization") {
    const all = unique(names.flatMap(businessVariants));
    const lower = new Set(all.map((x) => x.toLowerCase()));
    const town = (city ?? "").toLowerCase();
    const short = unique(names.flatMap(shortForms)).filter((x) => !lower.has(x.toLowerCase()) && x.toLowerCase() !== town);
    return { names: all, short };
  }
  // A building's names are a place's, never a person's to turn around: "Shangri La" isn't "La, Shangri" or "S. La";
  // and it may be listed by a shorter one, like a business ("Shangri-La" for Shangri-La Gentleman's Club).
  const all = unique(names.flatMap((n) => (guessShape(n) === "address" ? applyFilters([n], ["variants"]) : businessVariants(n))));
  const lower = new Set(all.map((x) => x.toLowerCase()));
  const town = (city ?? "").toLowerCase();
  const short = unique(names.filter((n) => guessShape(n) !== "address").flatMap((n) => shortForms(applyFilters([n], ["expand"])[0] ?? n))).filter((x) => !lower.has(x.toLowerCase()) && x.toLowerCase() !== town);
  return { names: all, short };
}

/**
 * What to give the newspapers and the archives: the names as a paper prints
 * them, and the addresses as given. A person's directory forms ("Smith Jno A",
 * "J. Smith") are left out: they would find every J. Smith.
 */
export function searchPhrases(flow: Flow, own: string[], names: string[], places: string[], short: string[] = [], town?: string): string[] {
  let spoken = names;
  if (flow === "person") {
    spoken = own.flatMap((n) => {
      const p = parsePerson(n);
      return personVariants(n).filter((v) => {
        if (v.includes(",")) return false;
        const first = v.split(/\s+/)[0]!.replace(/\.$/, "");
        return first.length > 1 && (!p || first.toLowerCase() !== p.surname.toLowerCase());
      });
    });
  }
  // A paper prints "900 Broadway", not a parcel's "900-14 BROADWAY": a range by its first number, unless one
  // of the numbers it covers is already searched (791 Broadway, in the parcel 765-95 BROADWAY). One spelling each.
  const given = places.map((x) => x.split(",")[0]!.trim()).filter(Boolean);
  const single = given.filter((a) => houseNumbers(parseAddress(a)?.number ?? "").length === 1).map((a) => houseNumbers(parseAddress(a)!.number)[0]!);
  const addresses =
    flow === "person"
      ? []
      : unique(
          given
            .filter((a) => {
              const ns = houseNumbers(parseAddress(a)?.number ?? "");
              return ns.length < 2 || !ns.some((n) => single.includes(n));
            })
            .map((a) => {
              const m = /^(\d+)\s*[-–]\s*\d+[A-Za-z]?\s+(.+)$/.exec(a);
              const one = m ? `${m[1]} ${m[2]}` : a;
              // The street in full (Bway is Broadway), in ordinary case. Without its type ("6225 Melton" finds
              // "6225 Melton Road", "6225 Melton Rd." and "6225 Melton" alike) only with the town: "500 Lake"
              // alone is in every paper in the state.
              const full = (applyFilters([one], ["expand"])[0] ?? one).replace(/\b([A-Z])([A-Z]+)\b/g, (_, f: string, r: string) => f + r.toLowerCase());
              const bare = full.replace(/\s+(?:road|rd|street|st|avenue|ave|av|boulevard|blvd|drive|dr|lane|ln|place|pl|court|ct|terrace|ter|parkway|pkwy|highway|hwy|way|trail|trl|circle|cir)\.?$/i, "");
              return town && bare !== full && /^\d+[A-Za-z]?\s+(?:[NSEW]\.?\s+)?\S+/.test(bare) ? `"${bare}" ${town}` : `"${full.replace(/"/g, "")}"`;
            }),
        );
  // A shorter name it went by ("Honey's" for Honey's Gentlemen's Club; "Shangri La" also finds "Shangri La Restaurant"),
  // with the town, so the paper is about this one: "Honey's" alone is in every paper in the country.
  const shortPhrases = flow === "person" ? [] : short.map((x) => `"${x.replace(/"/g, "")}"${town ? ` ${town}` : ""}`);
  // The papers' sites read "Shangri-La" as "Shangri La": one search for both.
  const seen = new Set<string>();
  return [...unique(spoken.filter(Boolean)).map((s) => `"${s.replace(/"/g, "")}"`), ...addresses, ...shortPhrases].filter((p) => {
    const k = p.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
}

/** Each address and its other spellings (791 Bway), to score results by. */
export function addressForms(places: string[]): string[] {
  return unique(places.flatMap((p) => [p.split(",")[0]!.trim(), ...addressVariants(p)]).filter(Boolean));
}

/** "900–916 Broadway, 1200 Washington St": the house numbers searched, by street. */
export function rangeSummary(houses: string[]): string {
  const by = new Map<string, number[]>();
  for (const h of houses) {
    const m = /^\s*(\d+)\s+(.+)$/.exec(h.split(",")[0]!);
    if (!m) continue;
    by.set(m[2]!, [...(by.get(m[2]!) ?? []), Number(m[1])]);
  }
  return [...by]
    .map(([street, ns]) => {
      const lo = Math.min(...ns);
      const hi = Math.max(...ns);
      return lo === hi ? `${lo} ${street}` : `${lo}–${hi} ${street}`;
    })
    .join(", ");
}

/** One line of the checklist. */
export interface CheckLine {
  /** done: it found something; none: it looked and found nothing; failed: it couldn't look (and why); pending: still searching in the background. */
  status: "done" | "none" | "failed" | "pending";
  label: string;
  text: string;
}

export function checklist(name: string, flow: Flow, lines: CheckLine[], total: number): string {
  const mark = (s: CheckLine["status"]) => (s === "done" ? "✓" : s === "failed" ? "✗" : s === "pending" ? "…" : "–");
  return [`**${name}** · ${flowLabel(flow)} · ${total} result${total === 1 ? "" : "s"}`, "", ...lines.map((l) => `- ${mark(l.status)} **${l.label}**: ${l.text}`)].join("\n");
}

/** "2005, 2012, 2013 and 4 more" */
export function few(xs: string[], n = 8): string {
  return xs.length > n ? `${xs.slice(0, n).join(", ")} and ${xs.length - n} more` : xs.join(", ");
}

/** "a source is blocked by the site (403)" from a lookup's error, shorter. */
export function whyFailed(error: string): string {
  const e = error.replace(/\s+/g, " ").trim();
  if (/cloudflare|403|forbidden|challenge/i.test(e)) return "blocked by the site";
  if (/timed? ?out|timeout|aborted/i.test(e)) return "timed out";
  return e.length > 120 ? `${e.slice(0, 117)}…` : e;
}
