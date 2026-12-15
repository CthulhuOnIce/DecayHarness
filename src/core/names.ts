/**
 * Names and addresses the way old records print them. A city directory lists
 * "Smith Jno A (Mary) clk h 512 Bway"; a newspaper says "John A. Smith of 512
 * Broadway"; a parcel says "512 BROADWAY". This module turns one form into the
 * others (template filters such as `${subject.name:last_first}`), and tells
 * whether a line of text is about a given person, business or address, in
 * whatever form it is printed (`matchName`). Browser-safe.
 */

export type NameShape = "person" | "business" | "address";

// ------------------------------------------------------------------ vocabulary

/** Given names and how directories abbreviate them. */
const GIVEN_ABBREVIATIONS: Record<string, string[]> = {
  abraham: ["abr"],
  albert: ["albt"],
  alexander: ["alex"],
  andrew: ["andw"],
  anthony: ["anth"],
  archibald: ["archd"],
  benjamin: ["benj"],
  catherine: ["cath"],
  charles: ["chas"],
  christopher: ["chris"],
  daniel: ["danl"],
  edward: ["edw"],
  elizabeth: ["eliz"],
  frederick: ["fredk", "fred"],
  george: ["geo"],
  henry: ["hy", "hen"],
  james: ["jas"],
  john: ["jno"],
  jonathan: ["jona"],
  joseph: ["jos"],
  margaret: ["margt"],
  michael: ["mich"],
  nathaniel: ["nathl"],
  patrick: ["patk"],
  richard: ["richd"],
  robert: ["robt"],
  samuel: ["saml"],
  theodore: ["theo"],
  thomas: ["thos"],
  william: ["wm"],
};
const GIVEN_FULL: Record<string, string> = {};
for (const [full, abbrs] of Object.entries(GIVEN_ABBREVIATIONS)) for (const a of abbrs) GIVEN_FULL[a] = full;

/** Street types: the canonical word, then the ways it's printed. */
const STREET_TYPES: Record<string, string[]> = {
  avenue: ["av", "ave", "avn"],
  street: ["st", "str"],
  boulevard: ["blvd", "boul", "bl"],
  road: ["rd"],
  place: ["pl"],
  court: ["ct"],
  drive: ["dr"],
  lane: ["ln"],
  terrace: ["ter", "terr"],
  parkway: ["pkwy", "pky"],
  highway: ["hwy"],
  square: ["sq"],
  alley: ["aly"],
};
const STREET_TYPE_OF: Record<string, string> = {};
for (const [full, abbrs] of Object.entries(STREET_TYPES)) {
  STREET_TYPE_OF[full] = full;
  for (const a of abbrs) STREET_TYPE_OF[a] = full;
}
/** Street names directories shorten. */
const STREET_NAMES: Record<string, string[]> = { broadway: ["bway", "bdwy", "b'way"], washington: ["wash"], massachusetts: ["mass"], pennsylvania: ["penn"], tennessee: ["tenn"], connecticut: ["conn"], virginia: ["va"] };
const STREET_NAME_OF: Record<string, string> = {};
for (const [full, abbrs] of Object.entries(STREET_NAMES)) for (const a of abbrs) STREET_NAME_OF[a.replace(/'/g, "")] = full;

const DIRECTIONS: Record<string, string> = { n: "north", s: "south", e: "east", w: "west", north: "north", south: "south", east: "east", west: "west", ne: "northeast", nw: "northwest", se: "southeast", sw: "southwest" };
const DIRECTION_ABBR: Record<string, string> = { north: "N", south: "S", east: "E", west: "W", northeast: "NE", northwest: "NW", southeast: "SE", southwest: "SW" };

const ORDINAL_WORDS = ["", "first", "second", "third", "fourth", "fifth", "sixth", "seventh", "eighth", "ninth", "tenth", "eleventh", "twelfth", "thirteenth", "fourteenth", "fifteenth", "sixteenth", "seventeenth", "eighteenth", "nineteenth", "twentieth"];
const ordinalSuffix = (n: number) => (n % 100 >= 11 && n % 100 <= 13 ? "th" : ["th", "st", "nd", "rd"][n % 10] ?? "th");
const ORDINAL_OF: Record<string, string> = {};
ORDINAL_WORDS.forEach((w, n) => w && (ORDINAL_OF[w] = `${n}${ordinalSuffix(n)}`));

const HONORIFICS = new Set(["mr", "mrs", "miss", "ms", "dr", "rev", "prof", "hon", "capt", "col", "gen", "sgt", "lt", "maj"]);
const SUFFIXES = new Set(["jr", "sr", "ii", "iii", "iv", "esq", "md", "phd"]);
/** Words that make a name a business or an institution rather than a person. */
const BUSINESS_WORDS = new Set(
  (
    "co company corp corporation inc incorporated llc ltd bros brothers sons son & and store stores shop shoppe theater theatre hotel motel inn bank church school " +
    "hall building bldg block market grocery drug drugs pharmacy restaurant cafe diner tavern saloon bar garage station service sales motors motor auto club lodge " +
    "society association assn union mills mill works factory laundry cleaners bakery dairy hospital clinic mission temple chapel apartments apts court courts " +
    "plaza center centre house home funeral furniture hardware lumber supply tire tires oil gas coal ice cream candy tailor tailors barber beauty salon studio " +
    "cinema palace gardens park railroad railway railways steel tube plant terminal tribune news times herald press gazette journal post-tribune " +
    "newspaper publishing printing realty land insurance trust savings loan"
  ).split(/\s+/),
);
const BUSINESS_SUFFIXES = /\s*,?\s*\b(inc\.?|incorporated|co\.?|company|corp\.?|corporation|llc|l\.l\.c\.|ltd\.?|limited)\s*$/i;
/** Spellings that are the same word. */
const SAME_WORD: [RegExp, string][] = [
  [/\btheater\b/gi, "theatre"],
  [/\btheatre\b/gi, "theater"],
  [/\bcenter\b/gi, "centre"],
  [/\bcentre\b/gi, "center"],
  [/\s&\s/g, " and "],
  [/\sand\s/gi, " & "],
  [/\bbrothers\b/gi, "Bros"],
  [/\bbros\.?(?=\s|$)/gi, "Brothers"],
  [/\bcompany\b/gi, "Co"],
  [/\bsaint\b/gi, "St"],
  [/\bst\.?(?=\s)/gi, "Saint "],
];

// ------------------------------------------------------------------ tokens

const clean = (s: string) => s.replace(/\s+/g, " ").trim();
const words = (s: string) => clean(s.replace(/[.,;:()"!?]/g, " ")).split(" ").filter(Boolean);
const cap = (w: string) => (w.length <= 1 ? w.toUpperCase() : w[0]!.toUpperCase() + w.slice(1).toLowerCase());
const titleCase = (s: string) => s.replace(/\b[A-Za-z][A-Za-z']*/g, (w) => (/^(of|and|the|in|on|at|de|la|van|von)$/i.test(w) ? w.toLowerCase() : cap(w))).replace(/^./, (c) => c.toUpperCase());

/**
 * Words reduced to one spelling each: lower case, no punctuation, abbreviations
 * expanded (jno → john, bway → broadway, av → avenue, w → west, fifth → 5th).
 */
export function canonicalTokens(s: string): string[] {
  const out: string[] = [];
  for (const raw of s.toLowerCase().replace(/[’']/g, "").replace(/(\d)-(\d)/g, "$1–$2").split(/[^a-z0-9–&]+/)) {
    if (!raw) continue;
    const t = raw === "&" ? "and" : raw;
    out.push(GIVEN_FULL[t] ?? STREET_NAME_OF[t] ?? STREET_TYPE_OF[t] ?? DIRECTIONS[t] ?? ORDINAL_OF[t] ?? (t === "theatre" ? "theater" : t === "centre" ? "center" : t));
  }
  return out;
}

// ------------------------------------------------------------------ shapes

/** What a name most likely is: an address (starts with a house number), a business (has a business word), or a person. */
export function guessShape(s: string): NameShape {
  const t = clean(s);
  if (/^\d+[a-z]?(\s*[-–]\s*\d+)?\s+\S/i.test(t)) return "address";
  const ws = words(t).map((w) => w.toLowerCase().replace(/'s$/, ""));
  if (ws.some((w) => BUSINESS_WORDS.has(w)) || /&|\bof\b/i.test(t) || ws.length > 5) return "business";
  if (ws.length < 2 || ws.some((w) => /\d/.test(w))) return "business";
  return "person";
}

// ------------------------------------------------------------------ people

export interface PersonName {
  /** Given names and initials, in order ("John", "A"). */
  given: string[];
  surname: string;
  suffix?: string;
  honorific?: string;
}

/**
 * A person's name: "John A. Smith Jr.", "Smith, John A.", "Mrs. Mary Smith",
 * and (with `order: "last_first"`) a directory's "Smith John A". Abbreviated
 * given names are expanded (Jno → John).
 */
export function parsePerson(s: string, order: "auto" | "first_last" | "last_first" = "auto"): PersonName | null {
  let t = clean(s.replace(/\([^)]*\)/g, " "));
  if (!t) return null;
  let lastFirst = order === "last_first";
  if (t.includes(",")) {
    const [a, ...rest] = t.split(",");
    const tail = clean(rest.join(" "));
    // "Smith, John A." (not "John Smith, Jr.")
    if (!SUFFIXES.has(tail.toLowerCase().replace(/\./g, ""))) {
      lastFirst = true;
      t = `${a} ${tail}`;
    } else t = `${a} ${tail}`;
  }
  let ws = words(t);
  let honorific: string | undefined;
  let suffix: string | undefined;
  if (ws.length && HONORIFICS.has(ws[0]!.toLowerCase())) honorific = cap(ws.shift()!);
  if (ws.length > 1 && SUFFIXES.has(ws[ws.length - 1]!.toLowerCase())) suffix = ws.pop()!;
  if (!ws.length) return null;
  // Unmarked order: "Smith Jno A" and "Smith John A" are a directory's (an
  // initial last, or an abbreviated given name after the first word).
  if (order === "auto" && !lastFirst && ws.length >= 2) {
    const lastW = ws[ws.length - 1]!.replace(/\.$/, "");
    const isInitial = (w: string) => /^[A-Za-z]\.?$/.test(w);
    if ((lastW.length === 1 && !isInitial(ws[0]!)) || (ws.slice(1).some((w) => GIVEN_FULL[w.toLowerCase().replace(/\.$/, "")]) && !GIVEN_FULL[ws[0]!.toLowerCase().replace(/\.$/, "")])) lastFirst = true;
  }
  const expand = (w: string) => (GIVEN_FULL[w.toLowerCase()] ? cap(GIVEN_FULL[w.toLowerCase()]!) : w.length === 1 ? w.toUpperCase() : cap(w));
  if (ws.length === 1) return { given: [], surname: cap(ws[0]!), ...(suffix ? { suffix } : {}), ...(honorific ? { honorific } : {}) };
  if (lastFirst) {
    const [surname, ...given] = ws;
    return { given: given.map(expand), surname: cap(surname!), ...(suffix ? { suffix } : {}), ...(honorific ? { honorific } : {}) };
  }
  const surname = ws.pop()!;
  ws = ws.map(expand);
  return { given: ws, surname: cap(surname), ...(suffix ? { suffix } : {}), ...(honorific ? { honorific } : {}) };
}

const initial = (g: string) => `${g[0]!.toUpperCase()}.`;
const bareInitial = (g: string) => g[0]!.toUpperCase();
const abbreviated = (g: string) => (GIVEN_ABBREVIATIONS[g.toLowerCase()]?.[0] ? cap(GIVEN_ABBREVIATIONS[g.toLowerCase()]![0]!) : g);

export function personForms(p: PersonName) {
  const [first, ...middle] = p.given;
  const mid = middle.map((m) => (m.length === 1 ? initial(m) : m)).join(" ");
  const midBare = middle.map(bareInitial).join(" ");
  const sfx = p.suffix ? ` ${p.suffix}` : "";
  return {
    first_last: clean(`${p.given.map((g) => (g.length === 1 ? initial(g) : g)).join(" ")} ${p.surname}${sfx}`),
    first_last_short: first ? `${first.length === 1 ? initial(first) : first} ${p.surname}` : p.surname,
    last_first: clean(`${p.surname} ${first ?? ""} ${midBare}`),
    last_first_short: clean(`${p.surname} ${first ?? ""}`),
    last_comma: first ? clean(`${p.surname}, ${first.length === 1 ? initial(first) : first} ${mid}`) : p.surname,
    initials: p.given.length ? clean(`${p.given.map(initial).join(" ")} ${p.surname}`) : p.surname,
    first_initial: first ? `${initial(first)} ${p.surname}` : p.surname,
    directory: clean(`${p.surname} ${first ? abbreviated(first) : ""} ${midBare}`),
    surname: p.surname,
    given: p.given.join(" "),
  };
}

/** Every way a person's name is likely printed: newspapers, directories, indexes. */
export function personVariants(s: string): string[] {
  const p = parsePerson(s);
  if (!p) return [];
  if (!p.given.length) return [p.surname];
  const f = personForms(p);
  return unique([clean(s), f.first_last, f.first_last_short, f.last_first, f.last_first_short, f.last_comma, f.initials, f.first_initial, f.directory]);
}

// ------------------------------------------------------------------ businesses

/** A business's name without "The" or its corporate suffix: "The Palace Theater Co." → "Palace Theater". */
export function bareBusiness(s: string): string {
  let t = clean(s);
  for (let i = 0; i < 2; i++) t = t.replace(BUSINESS_SUFFIXES, "").replace(/^the\s+/i, "").trim();
  // "Sears, Roebuck & Co." → "Sears, Roebuck", not "Sears, Roebuck &".
  return t.replace(/(?:[\s,]+(?:&|and))+$/i, "").replace(/[,.]$/, "");
}

/** The ways a business's name is printed: with and without "The" and "Inc", theater/theatre, & and "and", possessives. */
export function businessVariants(s: string): string[] {
  const base = clean(s);
  const bare = bareBusiness(base);
  const out = [base, bare];
  for (const [re, to] of SAME_WORD) {
    re.lastIndex = 0;
    if (re.test(bare)) out.push(clean(bare.replace(re, (w) => (/^\s/.test(w) || !/^[A-Z]/.test(w) ? to : to[0]!.toUpperCase() + to.slice(1)))));
  }
  // Ridgely's → Ridgelys, Ridgely
  if (/'s\b/i.test(bare)) out.push(bare.replace(/'s\b/gi, "s"), bare.replace(/'s\b/gi, ""));
  return unique([...out, ...out.flatMap(hyphenForms)].map(clean).filter(Boolean));
}

/** "Shangri-La" is also printed "Shangri La" and "Shangrila". */
export function hyphenForms(s: string): string[] {
  if (!/[A-Za-z]-[A-Za-z]/.test(s)) return [];
  return [s.replace(/([A-Za-z])-(?=[A-Za-z])/g, "$1 "), s.replace(/([A-Za-z])-([A-Za-z])/g, (_, a: string, b: string) => a + b.toLowerCase())];
}

/**
 * Words that say what kind of place it is, not which one: a short form made
 * only of these ("Theater", "First Church") would find every one in town.
 */
const GENERIC_WORDS = new Set(
  (
    "the a an of and & co company corp corporation inc incorporated llc ltd bros brothers sons son store stores shop shoppe theater theatre hotel motel inn " +
    "bank church school hall building bldg block market grocery drug drugs pharmacy restaurant cafe diner tavern saloon bar garage station service sales " +
    "motors motor auto club lodge society association assn union mills mill works factory laundry cleaners bakery dairy hospital clinic mission temple chapel " +
    "apartments apts apt court courts plaza center centre house home funeral furniture hardware lumber supply tire tires oil gas coal ice studio cinema " +
    "gardens park first second third new old city state national american united general st saint mt mount north south east west n s e w central " +
    "county public free methodist baptist catholic lutheran episcopal presbyterian " +
    // What a survey calls a building when it has no name.
    "office offices commercial residence residential dwelling duplex flats flat warehouse storefront retail industrial vacant lot structure property site " +
    // A state alone names nothing in particular ("Indiana" of Indiana Harbor Belt Railroad).
    "alabama alaska arizona arkansas california colorado connecticut delaware florida georgia hawaii idaho illinois indiana iowa kansas kentucky " +
    "louisiana maine maryland massachusetts michigan minnesota mississippi missouri montana nebraska nevada ohio oklahoma oregon pennsylvania " +
    "tennessee texas utah vermont virginia washington wisconsin wyoming america"
  ).split(/\s+/),
);

/**
 * A name that says only what kind of place it is ("Office Building", "Old
 * Church"): searching it finds every one in town, so it isn't searched as a name.
 */
export function isGenericName(s: string): boolean {
  const ws = words(cleanSubjectName(s)).map((w) => w.toLowerCase().replace(/[.'’]s?$/, ""));
  return !ws.length || ws.every((w) => GENERIC_WORDS.has(w) || /^\d+$/.test(w));
}

/**
 * A subject's name as it would be printed: without the catalogue numbers and
 * notes people put after it ("Office Building (SB#16)", "Palace Theater #4",
 * "Gary Hotel [demolished]").
 */
export function cleanSubjectName(s: string): string {
  return s
    .replace(/\s*[(\[][^)\]]*[)\]]/g, " ")
    .replace(/\s*\b[A-Za-z]{0,5}\s?#\s?\d+[A-Za-z]?\b/g, " ")
    .replace(/\s+/g, " ")
    .replace(/[\s,;:–-]+$/, "")
    .trim();
}

/**
 * The shorter names a business or an institution is printed under: "Sears,
 * Roebuck & Co." is "Sears Roebuck" and "Sears" in a directory; "First
 * Methodist Episcopal Church of Gary" is "First Methodist Episcopal Church".
 * Leading words, cut at "&", "and", a comma or "of <place>", down to the
 * shortest that still names something (not only "First" or "Theater").
 * People and addresses have none. The full name itself is left out.
 */
export function shortForms(s: string): string[] {
  const full = clean(s);
  if (!full || guessShape(full) !== "business") return [];
  const bare = bareBusiness(full);
  const heads = new Set<string>([bare]);
  // Before "&", "and", a comma, or "of <Place>".
  for (const cut of [/\s*&\s*/, /\s+and\s+/i, /\s*,\s*/, /\s+of\s+(?=[A-Z])/]) {
    const head = bare.split(cut)[0]!.trim();
    if (head && head !== bare) heads.add(head);
  }
  const out: string[] = [];
  for (const head of heads) {
    const ws = words(head);
    for (let n = ws.length; n >= 1; n--) out.push(ws.slice(0, n).join(" "));
  }
  const fullKey = full.toLowerCase().replace(/[.,]/g, "");
  return unique(
    [...out, ...out.flatMap(hyphenForms)]
      .map((x) => x.replace(/(\s*(&|\b(and|of|the|at|in|for))\s*)+$/i, "").replace(/[,.;:]+$/, "").trim())
      .filter((x) => {
        const ws = words(x).map((w) => w.toLowerCase().replace(/[.'’]s?$/, ""));
        if (x.length < 3 || ws.every((w) => /^\d+$/.test(w))) return false;
        // Only generic words: fine as three or more ("First Methodist Episcopal"), too broad as one or two.
        if (ws.every((w) => GENERIC_WORDS.has(w)) && ws.length < 3) return false;
        // "Palace" is a name; a one-word form must not be a generic word either way.
        return x.toLowerCase().replace(/[.,]/g, "") !== fullKey;
      }),
  );
}

// ------------------------------------------------------------------ addresses

export interface StreetAddress {
  /** The house number as printed ("404", "404-18"). */
  number: string;
  direction?: string;
  /** The street's name, canonical ("5th", "broadway"). */
  name: string;
  /** The street type, canonical ("avenue"), if any. */
  type?: string;
  /** What followed (a unit, a town). */
  rest?: string;
}

export function parseAddress(s: string): StreetAddress | null {
  const m = /^\s*(\d+[a-z]?(?:\s*[-–]\s*\d+)?)\s+(.+)$/i.exec(s.split(",")[0] ?? "");
  if (!m) return null;
  const ws = words(m[2]!);
  let direction: string | undefined;
  if (ws.length > 1 && DIRECTIONS[ws[0]!.toLowerCase()]) direction = DIRECTIONS[ws.shift()!.toLowerCase()];
  const nameWords: string[] = [];
  let type: string | undefined;
  while (ws.length) {
    const w = ws.shift()!;
    const lw = w.toLowerCase().replace(/'/g, "");
    if (nameWords.length && STREET_TYPE_OF[lw]) {
      type = STREET_TYPE_OF[lw];
      break;
    }
    nameWords.push(STREET_NAME_OF[lw] ?? ORDINAL_OF[lw] ?? lw);
  }
  if (!nameWords.length) return null;
  const rest = clean(ws.join(" "));
  return { number: m[1]!.replace(/\s+/g, ""), ...(direction ? { direction } : {}), name: nameWords.join(" "), ...(type ? { type } : {}), ...(rest ? { rest } : {}) };
}

/** "404-18" → 404, 406 … 418 (the same side of the street); at most 30. */
export function houseNumbers(number: string): number[] {
  const m = /^(\d+)(?:[-–](\d+))?/.exec(number);
  if (!m) return [];
  const a = Number(m[1]);
  if (!m[2]) return [a];
  let b = Number(m[2]);
  // "404-18": the end shares the start's leading digits.
  if (m[2].length < m[1]!.length) b = Number(m[1]!.slice(0, m[1]!.length - m[2].length) + m[2]);
  if (b < a || b - a > 60) return [a];
  const out: number[] = [];
  for (let n = a; n <= b && out.length < 30; n += 2) out.push(n);
  return out;
}

const ordinalWord = (name: string) => {
  const m = /^(\d+)(st|nd|rd|th)$/.exec(name);
  return m && ORDINAL_WORDS[Number(m[1])] ? ORDINAL_WORDS[Number(m[1])]! : undefined;
};
const streetNameForms = (name: string): string[] => {
  const forms = [titleCase(name)];
  const word = ordinalWord(name);
  if (word) forms.push(titleCase(word));
  for (const a of STREET_NAMES[name] ?? []) forms.push(cap(a));
  return forms;
};

function addressForms(a: StreetAddress, opts: { numbers?: string[] } = {}) {
  const dirs = a.direction ? [DIRECTION_ABBR[a.direction] ?? a.direction, titleCase(a.direction)] : [""];
  const types = a.type ? [titleCase(a.type), cap(STREET_TYPES[a.type]?.[0] ?? a.type), (STREET_TYPES[a.type]?.[0] ?? a.type).toLowerCase()] : [""];
  const names = streetNameForms(a.name);
  const numbers = opts.numbers ?? [a.number];
  const out: string[] = [];
  for (const n of numbers) for (const d of dirs) for (const nm of names) for (const t of types) out.push(clean(`${n} ${d} ${nm} ${t}`));
  return out;
}

/** The ways an address is printed: W/West, 5th/Fifth, Avenue/Ave/av, Broadway/Bway. */
export function addressVariants(s: string): string[] {
  const a = parseAddress(s);
  return a ? unique([clean(s.split(",")[0]!), ...addressForms(a)]) : [clean(s)];
}

/** How a city directory prints it: "404 W 5th av", "512 Bway". */
export function directoryAddress(s: string): string[] {
  const a = parseAddress(s);
  if (!a) return [clean(s)];
  const d = a.direction ? `${DIRECTION_ABBR[a.direction]} ` : "";
  const t = a.type ? ` ${STREET_TYPES[a.type]?.[0] ?? a.type}` : "";
  const names = [STREET_NAMES[a.name]?.[0] ? cap(STREET_NAMES[a.name]![0]!) : titleCase(a.name), ...(ordinalWord(a.name) ? [titleCase(ordinalWord(a.name)!)] : [])];
  return unique(names.map((n) => clean(`${a.number} ${d}${n}${t}`)));
}

/** The street alone: "W 5th Avenue". */
export function streetOf(s: string): string {
  const a = parseAddress(s);
  if (!a) return clean(s);
  return clean(`${a.direction ? DIRECTION_ABBR[a.direction] : ""} ${titleCase(a.name)} ${a.type ? titleCase(a.type) : ""}`);
}

// ------------------------------------------------------------------ matching

export interface NameMatch {
  /** 0 (not it) to 1 (certainly it). */
  score: number;
  shape: NameShape;
  /** What matched, for people to check. */
  why: string;
}

/**
 * Whether `text` mentions `query`, in any of the forms it is printed. People
 * match on the surname with the given name (or its initial, or its
 * abbreviation) next to it, either order; addresses on the house number (in a
 * range too) with the street's name; businesses on their distinctive words.
 */
export function matchName(query: string, text: string, shape: NameShape | "auto" = "auto"): NameMatch {
  const kind = shape === "auto" ? guessShape(query) : shape;
  const tokens = canonicalTokens(text);
  const direct = matchTokens(query, tokens, kind);
  if (direct.score >= 0.95) return direct;
  // As OCR reads print: "Srnith" is Smith (rn for m), "Wa1nut" Walnut, "Broadwav" one letter off Broadway.
  // The text's words are read as the query's where they're the same once OCR's confusions are undone
  // (nearly as good) or a slip apart in a long word (a lead to check, not taken as it).
  const key = keyTokens(query, kind);
  if (!key.length) return direct;
  let folded = false;
  let slipped = false;
  const repaired = tokens.map((t) => {
    if (key.includes(t)) return t;
    const f = ocrFold(t);
    const k = key.find((q) => ocrFold(q) === f);
    if (k) return (folded = true), k;
    // A person's surname a letter off is already weighed by matchPerson ("one letter off Smith").
    const s = kind !== "person" && t.length >= 5 && /^[a-z]+$/.test(t) ? key.find((q) => q.length >= 5 && oneSlip(t, q)) : undefined;
    if (s) return (slipped = true), s;
    return t;
  });
  if (!folded && !slipped) return direct;
  const again = matchTokens(query, repaired, kind);
  const score = Math.round(again.score * (slipped ? 0.8 : 0.92) * 100) / 100;
  if (score <= direct.score) return direct;
  const read = unique(tokens.filter((t, i) => t !== repaired[i])).map((t) => `“${t}”`);
  return { ...again, score, why: `${again.why} (printed ${read.join(", ")})` };
}

function matchTokens(query: string, tokens: string[], kind: NameShape): NameMatch {
  if (kind === "address") return matchAddress(query, tokens);
  if (kind === "business") return matchBusiness(query, tokens);
  return matchPerson(query, tokens);
}

/** The words a query turns on: a person's surname and given names, an address's street, a business's distinctive words. */
function keyTokens(query: string, kind: NameShape): string[] {
  if (kind === "person") {
    const p = parsePerson(query);
    return p ? unique([...canonicalTokens(p.surname), ...p.given.flatMap((g) => canonicalTokens(g))]).filter((t) => t.length > 1) : [];
  }
  if (kind === "address") {
    const a = parseAddress(query);
    return a ? canonicalTokens(a.name).filter((t) => t.length > 2) : [];
  }
  return unique(canonicalTokens(bareBusiness(query))).filter((t) => t.length > 2 && !STOP.has(t));
}

/**
 * A word as OCR may have read it, folded so its usual misreadings compare equal: rn and m, vv and w,
 * 1 | ! i and l, 0 and o, 5 and s (inside words). "Srnith" and "Smith" fold the same; so do "Wa1nut" and "Walnut".
 */
export function ocrFold(w: string): string {
  return w
    .toLowerCase()
    .replace(/rn/g, "m")
    .replace(/vv/g, "w")
    .replace(/(?<=[a-z])0|0(?=[a-z])/g, "o")
    .replace(/(?<=[a-z])5|5(?=[a-z])/g, "s")
    .replace(/(?<=[a-z])[1|!]|[1|!](?=[a-z])/g, "l")
    .replace(/i/g, "l")
    .replace(/[^a-z0-9]/g, "");
}

/**
 * Where in `text` the queries are: the character spans of the words that match a name's surname and
 * given names, an address's number and street, a business's words (as printed, misread or not), for
 * highlighting. Adjacent marked words join into one span.
 */
export function markMatches(text: string, queries: string[]): [number, number][] {
  const want = new Set<string>();
  const wantFolded = new Set<string>();
  const numbers = new Set<number>();
  const long: string[] = [];
  for (const q of queries) {
    const kind = guessShape(q);
    for (const k of keyTokens(q, kind)) {
      want.add(k);
      wantFolded.add(ocrFold(k));
      if (k.length >= 5) long.push(k);
    }
    if (kind === "address") for (const n of houseNumbers(parseAddress(q)?.number ?? "")) numbers.add(n);
    // A person's initials count where they stand next to the surname.
    if (kind === "person") for (const g of parsePerson(q)?.given ?? []) if (g.length === 1) want.add(g.toLowerCase());
  }
  if (!want.size && !numbers.size) return [];
  const spans: [number, number][] = [];
  const re = /[A-Za-z0-9|!'’]+(?:[-–]\d+)?/g;
  const found: { s: number; e: number; hit: boolean }[] = [];
  for (let m = re.exec(text); m; m = re.exec(text)) {
    const raw = m[0];
    const tok = canonicalTokens(raw)[0] ?? raw.toLowerCase();
    const isNum = /^\d/.test(raw);
    const hit = isNum
      ? numbers.size > 0 && houseNumbers(raw.replace("–", "-")).some((n) => numbers.has(n))
      : tok.length === 1
        ? want.has(tok)
        : want.has(tok) || wantFolded.has(ocrFold(tok)) || (tok.length >= 5 && /^[a-z]+$/.test(tok) && long.some((k) => oneSlip(tok, k)));
    found.push({ s: m.index, e: m.index + raw.length, hit });
  }
  // A lone initial is only marked beside a marked word.
  found.forEach((f, i) => {
    if (!f.hit || f.e - f.s > 1) return;
    if (!(found[i - 1]?.hit && found[i - 1]!.e - found[i - 1]!.s > 1) && !(found[i + 1]?.hit && found[i + 1]!.e - found[i + 1]!.s > 1)) f.hit = false;
  });
  for (const f of found) {
    if (!f.hit) continue;
    const last = spans.at(-1);
    if (last && /^[\s,.]*$/.test(text.slice(last[1], f.s))) last[1] = f.e;
    else spans.push([f.s, f.e]);
  }
  return spans;
}

/**
 * One slip apart (a letter wrong, missing, extra, or two swapped), as an OCR
 * misread or a misprint makes: "Smiht" and "Smyth" for "Smith". Two for long
 * names. Short names (under 4 letters) must match exactly.
 */
export function oneSlip(a: string, b: string): boolean {
  if (a === b) return true;
  const max = Math.min(a.length, b.length) >= 8 ? 2 : Math.min(a.length, b.length) >= 4 ? 1 : 0;
  if (!max || Math.abs(a.length - b.length) > max) return false;
  // Damerau–Levenshtein (optimal string alignment), stopping early past `max`.
  const d: number[][] = Array.from({ length: a.length + 1 }, (_, i) => [i, ...Array<number>(b.length).fill(0)]);
  for (let j = 1; j <= b.length; j++) d[0]![j] = j;
  for (let i = 1; i <= a.length; i++) {
    let rowMin = Infinity;
    for (let j = 1; j <= b.length; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      let v = Math.min(d[i - 1]![j]! + 1, d[i]![j - 1]! + 1, d[i - 1]![j - 1]! + cost);
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) v = Math.min(v, d[i - 2]![j - 2]! + 1);
      d[i]![j] = v;
      rowMin = Math.min(rowMin, v);
    }
    if (rowMin > max) return false;
  }
  return d[a.length]![b.length]! <= max;
}

/** A surname one slip away counts for this much of a match: enough to show as a possible match, not to be taken as it. */
const SLIP = 0.75;

function matchPerson(query: string, tokens: string[]): NameMatch {
  const p = parsePerson(query);
  if (!p) return { score: 0, shape: "person", why: "" };
  const surname = canonicalTokens(p.surname)[0] ?? "";
  const given = p.given.map((g) => canonicalTokens(g)[0] ?? g.toLowerCase());
  let best: NameMatch = { score: 0, shape: "person", why: "" };
  tokens.forEach((t, i) => {
    const exact = t === surname;
    // A misread surname ("Smiht") with the right given name is worth checking; on its own, it isn't.
    if (!exact && !(given.length && /^[a-z]+$/.test(t) && oneSlip(t, surname))) return;
    if (!given.length) {
      best = { score: 0.6, shape: "person", why: `surname ${p.surname}` };
      return;
    }
    const near = [...tokens.slice(Math.max(0, i - 4), i), ...tokens.slice(i + 1, i + 5)];
    const first = given[0]!;
    let score = 0.25;
    let why = `surname ${p.surname} only`;
    if (first.length > 1 && near.includes(first)) {
      score = 1;
      why = `${p.surname} with ${cap(first)}`;
    } else if (near.includes(first[0]!)) {
      score = first.length > 1 ? 0.7 : 0.9;
      why = `${p.surname} with the initial ${first[0]!.toUpperCase()}`;
    }
    // A middle initial that disagrees makes it less likely.
    const mid = given[1]?.[0];
    if (score >= 0.7 && mid) {
      const after = tokens.slice(i + 1, i + 5);
      const before = tokens.slice(Math.max(0, i - 4), i);
      const around = [...before, ...after].filter((x) => x.length === 1);
      if (around.length && !around.includes(mid) && !(first.length === 1 && around.every((x) => x === first))) score -= 0.2;
      else if (around.includes(mid) && score < 1) score += 0.15;
    }
    if (!exact) {
      if (score < 0.7) return;
      score *= SLIP;
      why = `${cap(t)}, one letter off ${p.surname}, with ${why.replace(/^.*? with /, "")}`;
    }
    score = Math.round(score * 100) / 100;
    if (score > best.score) best = { score, shape: "person", why };
  });
  return best;
}

function matchAddress(query: string, tokens: string[]): NameMatch {
  const a = parseAddress(query);
  if (!a) return { score: 0, shape: "address", why: "" };
  const wanted = houseNumbers(a.number);
  const street = canonicalTokens(a.name);
  const streetAt = (i: number) => street.every((s, k) => tokens[i + k] === s);
  let best: NameMatch = { score: 0, shape: "address", why: "" };
  tokens.forEach((t, i) => {
    if (!streetAt(i)) return;
    // The number before the street (skipping a direction), as printed or as a range.
    const back = tokens.slice(Math.max(0, i - 3), i).reverse();
    const num = back.find((x) => /^\d/.test(x));
    if (num) {
      const have = houseNumbers(num.replace("–", "-"));
      if (have.some((n) => wanted.includes(n))) {
        best = { score: 1, shape: "address", why: `${num.replace("–", "-")} ${titleCase(a.name)}` };
        return;
      }
    }
    if (best.score < 0.3) best = { score: 0.3, shape: "address", why: `the street (${titleCase(a.name)}) without the number` };
  });
  return best;
}

const STOP = new Set(["the", "and", "of", "co", "company", "inc", "incorporated", "corp", "corporation", "llc", "ltd", "a", "at", "in"]);

function matchBusiness(query: string, tokens: string[]): NameMatch {
  const want = unique(canonicalTokens(bareBusiness(query)).map((t) => t.replace(/s$/, ""))).filter((t) => !STOP.has(t));
  if (!want.length) return { score: 0, shape: "business", why: "" };
  const have = new Set(tokens.map((t) => t.replace(/s$/, "")));
  const hit = want.filter((t) => have.has(t));
  const frac = hit.length / want.length;
  // Distinctive words in order and together count most.
  const joined = ` ${tokens.map((t) => t.replace(/s$/, "")).join(" ")} `;
  const together = joined.includes(` ${want.join(" ")} `);
  const score = together ? 1 : want.length <= 2 ? (frac === 1 ? 0.8 : frac * 0.4) : frac >= 0.75 ? 0.6 + 0.2 * frac : frac * 0.5;
  return { score: Math.round(score * 100) / 100, shape: "business", why: hit.length ? `${hit.length} of ${want.length} words (${hit.join(", ")})` : "" };
}

// ------------------------------------------------------------------ template filters

export function unique(xs: string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const x of xs) {
    const k = x.toLowerCase().replace(/\s+/g, " ").trim();
    if (!k || seen.has(k)) continue;
    seen.add(k);
    out.push(x.trim());
  }
  return out;
}

const each = (fn: (s: string) => string | string[]) => (vals: string[]) => unique(vals.flatMap((v) => fn(v)));
/** A person's-name filter; a business or an address is left as it is (no "Theater Palace"). */
const asPerson = (fn: (f: ReturnType<typeof personForms>) => string) => (s: string) => {
  if (guessShape(s) !== "person") return s;
  const p = parsePerson(s);
  return p && p.given.length ? fn(personForms(p)) : s;
};

/**
 * Filters for template values: `${subject.name:last_first}`, chained as
 * `${names:variants:quote}`. Each takes a list of values (a single value is a
 * list of one) and gives a list.
 */
export const FILTERS: Record<string, { help: string; fn: (vals: string[]) => string[] }> = {
  variants: { help: "Every likely printed form, by what it looks like (a person, a business or an address)", fn: each((s) => (guessShape(s) === "person" ? personVariants(s) : guessShape(s) === "address" ? addressVariants(s) : businessVariants(s))) },
  person_variants: { help: "A person's name in every order and abbreviation", fn: each(personVariants) },
  business_variants: { help: "A business's name with and without The/Inc, theater/theatre, &/and", fn: each(businessVariants) },
  address_variants: { help: "An address with W/West, 5th/Fifth, Avenue/Ave/av, Broadway/Bway", fn: each(addressVariants) },
  first_last: { help: "John A. Smith", fn: each(asPerson((f) => f.first_last)) },
  last_first: { help: "Smith John A (a directory's order)", fn: each(asPerson((f) => f.last_first)) },
  last_comma: { help: "Smith, John A. (an index's order)", fn: each(asPerson((f) => f.last_comma)) },
  initials: { help: "J. A. Smith", fn: each(asPerson((f) => f.initials)) },
  surname: { help: "Smith", fn: each(asPerson((f) => f.surname)) },
  given: { help: "John A", fn: each(asPerson((f) => f.given)) },
  directory: { help: "How a city directory prints it: Smith Jno A; 512 Bway; 404 W 5th av", fn: each((s) => (guessShape(s) === "address" ? directoryAddress(s) : guessShape(s) === "person" ? asPerson((f) => f.directory)(s) : bareBusiness(s))) },
  bare: { help: "A business without The and Inc/Co", fn: each(bareBusiness) },
  short: { help: "The shorter names a business is printed under: Sears, Roebuck & Co. → Sears Roebuck, Sears (people and addresses have none)", fn: each(shortForms) },
  street: { help: "The street of an address: W 5th Avenue", fn: each(streetOf) },
  house: { help: "The house number of an address", fn: each((s) => parseAddress(s)?.number ?? "") },
  expand: { help: "An address range (404-18 W 5th Ave) as each address in it, on its side of the street; one address as one, without the town", fn: each((s) => {
    const a = parseAddress(s);
    if (!a) return s;
    const nums = houseNumbers(a.number);
    const at = (n: string | number) => clean(`${n} ${a.direction ? DIRECTION_ABBR[a.direction] : ""} ${titleCase(a.name)} ${a.type ? titleCase(a.type) : ""}`);
    return nums.length > 1 ? nums.map(at) : at(a.number);
  }) },
  ranges: { help: "Only the addresses that are ranges (908-12 Bway), to search each number in them", fn: (v) => v.filter((s) => houseNumbers(parseAddress(s)?.number ?? "").length > 1) },
  quote: { help: 'In quotes, for an exact phrase: "John Smith"', fn: (v) => v.map((s) => `"${s.replace(/"/g, "")}"`) },
  lower: { help: "lower case", fn: (v) => v.map((s) => s.toLowerCase()) },
  upper: { help: "UPPER CASE", fn: (v) => v.map((s) => s.toUpperCase()) },
  title: { help: "Title Case", fn: (v) => v.map(titleCase) },
  first: { help: "The first value only", fn: (v) => v.slice(0, 1) },
  last: { help: "The last value only", fn: (v) => v.slice(-1) },
  unique: { help: "Without repeats", fn: unique },
  count: { help: "How many values", fn: (v) => [String(v.length)] },
  year: { help: "The first four-digit year in each value", fn: each((s) => /\b(1[6-9]|20)\d{2}\b/.exec(s)?.[0] ?? "") },
};

/** Apply a filter chain ("variants:quote") to values; an unknown filter name is an error. */
export function applyFilters(values: string[], chain: string[]): string[] {
  let v = values;
  for (const f of chain) {
    const filter = FILTERS[f];
    if (!filter) throw new Error(`unknown filter :${f}`);
    v = filter.fn(v).filter((x) => x !== "");
  }
  return v;
}
