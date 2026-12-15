/**
 * City directories as OCR prints them (an Internet Archive full text, or any OCR of a directory),
 * read back into listings: one per person, business or household, the way the book means them.
 *
 * - An entry that wraps onto the next line is put back together ("Kemeny Frank (Mary) lab h 1600" +
 *   "Monroe"), and a word split at the line's end is joined ("Madi-" + "son").
 * - A surname printed once and then left out, or given as a ditto mark, is carried down
 *   ("Allen Alonzo …", then "“ Carl millwkr …" is Allen Carl).
 * - In the street guide, each householder gets the house number and street they're listed under,
 *   occupants without a number sharing the last one ("337 Robbins Fred", "Turnipseed Arthur L").
 * - The printed page number comes from the running heads ("GARY CITY DIRECTORY (1922) 137").
 * - Nothing is thrown away: headings, ads and lines that fit no pattern are kept as listings of their own.
 */
import { parseAddress } from "./names";

/** A word's box on its scan page, in the scan's pixels, top-left origin. */
export interface WordBox {
  text: string;
  x0: number;
  y0: number;
  x1: number;
  y1: number;
}

export interface RawLine {
  text: string;
  /** The scan page it's on, counted from 0 (as the scan's images are). */
  scan?: number;
  boxes?: WordBox[];
}

export interface Listing {
  /** The listing read back: the carried surname put in, wraps joined. */
  text: string;
  /** As printed, its lines joined. */
  printed: string;
  name?: string;
  address?: string;
  /** Every address in it. */
  addresses?: string[];
  /** The printed page number, from the running heads. */
  page?: string;
  scan?: number;
  /** Street guide, classified list (and its heading), or the alphabetical list. */
  section?: string;
  kind: "person" | "business" | "household" | "heading" | "other";
  /** Its lines' indexes in the input. */
  lines: number[];
  /** Lines it's read under, worth showing with it: the house number a householder is listed at. */
  context?: number[];
  boxes?: WordBox[];
}

/** A household under a street: its number, then (after a space, a dash, dots or a colon) who's there. */
const NUMBERED = /^(\d{1,5}[A-Za-z]?(?:\s*[-–]\s*\d{1,5}(?!\d))?(?:½)?)(?:\s*[-–—:|]+\s*|\s*\.{2,}\s*|\s+\.\s+|\s+)(\S.*)$/;
const DITTO = /^\s*(?:["“”'‘’„`]|,,)+\s*/;
const MARKER = /\b(?:h|r|res|bds|b|rms|rm|hd)\s+(?=(?:rear\s+|ns\s+|ss\s+|es\s+|ws\s+|[nsew]\s+s\s+)?\d)/;
const STREET_TYPES = "av|ave|avenue|st|street|pl|place|ct|court|blvd|boul|rd|road|ter|way|dr|drive|ln|lane|pk|pkwy|sq|row|al|alley|hwy";
const ADDRESS = new RegExp(
  `(?:\\b(?:rear|ns|ss|es|ws)\\s+)?\\b(\\d{1,5}[A-Za-z]?(?:\\s*[-–]\\s*\\d{1,5})?(?:½|1/2)?)\\s+((?:[NSEW]\\.?\\s+)?(?:\\d{1,3}(?:st|nd|rd|th|d)\\b|[A-Z][A-Za-z'.]+)(?:\\s+(?!(?:Telephone|Tel|Phone|Office|Co|Inc|Bldg|Building|Room|Rooms|Mrs|Miss|See|Also|Apts|Hotel|Bank|Block)\\b)[A-Z][a-z]+\\b(?!\\s*\\())?(?:\\s+(?:${STREET_TYPES})\\b\\.?)?)`,
  "g",
);
const DIRECTION = "north|south|soutn|east|west|northeast|northwest|southeast|southwest";
const STREET_RUNS = new RegExp(`^(?:(?:${DIRECTION}|n|s|e|w|[ns][ew])(?:\\s+and\\s+\\w+)?[\\s,]+(?:from|of|to)\\b|from\\b|runs?\\b|running\\b|extends?\\b|bet\\b|between\\b)`);
/** The key a street is counted under: its first word that isn't a direction ("W 5th av" → "5th"). */
const streetKey = (s: string) => (s.toLowerCase().replace(/^(?:[nsew]\.?\s+)/, "").match(/[a-z0-9]+/)?.[0] ?? "");
const GIVEN = new Set(
  (
    "aaron abe abraham ada adam adolph agnes albert alex alexander alfred alice allen alma alonzo alvin amanda amelia " +
    "amos andrew andy angelo ann anna anne annie anthony anton antonio arch archie arnold arthur august augusta " +
    "augustus barbara ben benjamin bennie bernard bert bertha bessie bruce burt byron calvin carl carrie carroll catherine " +
    "cecil cecilia charles charlie chas chester christ christian christina clara clarence claude clayborn clifford clyde cora " +
    "cornelius daisy dan daniel david delia dominic don donald dora dorothy earl ed eddie edgar edith edmund edna edward " +
    "edwin effie elbert eli elias elijah elizabeth ella ellen elmer elsie emil emily emma emmett enoch eric ernest ernst " +
    "esther ethel eugene eva evelyn everett fannie felix florence floyd frances francis frank fred freda frederick " +
    "gabriel general geo george georgia gertrude gilbert glen grace grover gus gust gustav guy hans harold harriet harry " +
    "harvey hattie hazel helen helmer henrietta henry herbert herman hilda homer horace howard hugh ida ignatz ira irene " +
    "isaac isabel jacob jake james jane jas jay jennie jerry jesse jessie jno joe johanna john johnson jos joseph " +
    "josephine joshua julia julius karl katherine kate laura lawrence lee lena leo leon leonard leroy lester levi lewis " +
    "lillian lillie lizzie lloyd lottie louis louisa louise lucy luther mabel mae maggie mamie margaret maria marie " +
    "marion martha martin mary mathew matilda matthew maud max may michael michl mike milton minnie mollie morris myrtle " +
    "nancy nathan nellie nels nettie nicholas nick nora olaf olga oliver olive orville oscar otto pat patrick paul pauline " +
    "pearl peter philip pietro ralph ray raymond rebecca richard robert robt roy ruby rudolph rufus ruth sadie sallie " +
    "sam samuel sarah sidney simon sophia sophie stanley stella stephen steve susan sylvester theodore thomas thos " +
    "tony valentine vernon victor vincent viola violet walter warren wesley wilhelm will willard william willie wm " +
    "wilson winfield zelma"
  ).split(" "),
);

const isCaps = (s: string) => {
  const letters = s.replace(/[^A-Za-z]/g, "");
  if (letters.length < 4) return false;
  return letters.replace(/[^A-Z]/g, "").length / letters.length >= 0.75;
};
const firstWord = (s: string) => /^[A-Za-z][A-Za-z'’.-]*/.exec(s)?.[0] ?? "";
const titleCase = (s: string) => s.toLowerCase().replace(/(^|[\s-])([a-z])/g, (_, a, b) => a + b.toUpperCase());

/** A running head ("GARY CITY DIRECTORY (1922) 137", "138 POLK'S GARY DIRECTORY"): the printed page number. */
export function runningHead(line: string): string | null {
  const t = line.trim();
  if (!/DIRECTORY|DIRECTORY|R\.?\s*L\.?\s*POLK/i.test(t) || !isCaps(t.replace(/\d+/g, ""))) return null;
  const m = /^(\d{1,4})\s+\D|\D\s(\d{1,4})\s*\S{0,4}\s*$/.exec(t);
  const n = m?.[1] ?? m?.[2];
  // Not the year the head prints.
  return n && !/^1[89]\d\d$/.test(n) ? n : "";
}

/** Whether a text reads like a directory: many lines with a home address marker ("lab h 2180 Adams"). */
export function looksLikeDirectory(text: string): boolean {
  const lines = text.split(/\r?\n/).filter((l) => l.trim());
  if (lines.length < 40) return false;
  let marked = 0;
  for (const l of lines) if (MARKER.test(l) || DITTO.test(l)) marked++;
  return marked / lines.length >= 0.08;
}

/** Every address printed in a listing ("h 2180 Adams", "1605-11 Broadway"), the home first. */
export function listingAddresses(text: string): string[] {
  const out: { a: string; home: boolean; at: number }[] = [];
  const marker = MARKER.exec(text);
  for (const m of text.matchAll(ADDRESS)) {
    const number = m[1]!.replace(/\s+/g, "");
    let street = m[2]!.trim().replace(/\.$/, "");
    // "1378" in "Telephone 1378 American" isn't an address.
    if (/^(?:tel|telephone|phone|box|room|rooms|apt|suite|p\.?\s*o)\b/i.test(text.slice(Math.max(0, m.index! - 12), m.index!).trim().split(/\s+/).pop() ?? "")) continue;
    if (/^(?:Co|Inc|Mrs|Miss|Dr)$/.test(street)) continue;
    if (!parseAddress(`${number} ${street}`)) continue;
    street = street.replace(/\s+/g, " ");
    out.push({ a: `${number} ${street}`, home: !!marker && m.index! >= marker.index && m.index! <= marker.index + marker[0].length + 12, at: m.index! });
  }
  out.sort((x, y) => Number(y.home) - Number(x.home) || x.at - y.at);
  return [...new Set(out.map((o) => o.a))];
}

/** The name at the head of an alphabetical listing: up to the spouse in brackets, the occupation, or the address. */
function headName(text: string): string {
  const ws = text.split(/\s+/);
  const out: string[] = [];
  for (const w of ws) {
    if (w.startsWith("(") || /^\d/.test(w)) break;
    // Lower-case words end the name: the occupation ("lab", "millwkr"), a marker ("h", "r").
    if (/^[a-z]/.test(w) && out.length >= 1 && !/^(?:de|van|von|la|le|du|di|del|der|mc|o')$/i.test(w)) break;
    out.push(w.replace(/,$/, ""));
    if (/,$/.test(w)) break;
    if (out.length >= 8) break;
  }
  return out.join(" ").replace(/[.,;]+$/, "");
}

const BUSINESS = /\b(?:co|company|corp|corporation|inc|bros|sons|& |assn|association|club|church|school|hotel|bank|store|shop|works|mill|mills|lodge|union|society|apts|apartments|bldg|building|hall|theater|theatre|garage|laundry|bakery|dept|office|cafe|restaurant|hospital|station|press|newspaper)\b/i;

/**
 * Read OCR lines of a directory back into listings. Pass a whole book's lines in reading order;
 * the state (the surname being carried, the street being listed, the page) runs across them.
 */
export function parseDirectoryText(lines: RawLine[]): Listing[] {
  const out: Listing[] = [];
  let mode: "alpha" | "street" | "classified" = "alpha";
  let surname = "";
  let street = "";
  let house = "";
  let building = "";
  let category = "";
  let page = "";
  let headingOpen = false;
  let houseLine = -1;
  const recent: boolean[] = [];
  const heads: [number, number][] = [];
  let cur: (Listing & { parts: string[] }) | null = null;

  const close = () => {
    if (!cur) return;
    const l = cur;
    cur = null;
    l.text = l.text.replace(/\s+/g, " ").trim();
    l.printed = l.parts.join(" ").replace(/\s+/g, " ").trim();
    const { parts: _p, ...rest } = l;
    if (!rest.text) return;
    if (rest.kind !== "heading" && rest.kind !== "household") {
      const addrs = listingAddresses(rest.text);
      if (addrs.length) {
        rest.address = addrs[0];
        if (addrs.length > 1) rest.addresses = addrs;
      }
      if (rest.kind === "person" || rest.kind === "business" || rest.kind === "other") {
        const n = headName(rest.text);
        if (n && n.split(/\s+/).length >= 1 && /[A-Za-z]{2}/.test(n)) rest.name = n;
        if (rest.kind !== "business" && BUSINESS.test(rest.name ?? "")) rest.kind = "business";
      }
    }
    out.push(rest);
  };
  const open = (kind: Listing["kind"], text: string, printed: string, i: number, line: RawLine, extra: Partial<Listing> = {}) => {
    close();
    cur = {
      text,
      printed: "",
      parts: [printed],
      kind,
      lines: [i],
      ...(page ? { page } : {}),
      ...(line.scan !== undefined ? { scan: line.scan } : {}),
      ...(line.boxes?.length ? { boxes: [...line.boxes] } : {}),
      section: mode === "street" ? "Street guide" : mode === "classified" ? (category ? `Classified: ${category}` : "Classified") : "Alphabetical",
      ...extra,
    };
  };
  const extend = (text: string, printed: string, i: number, line: RawLine) => {
    const c = cur!;
    // A word split at the line's end: "Madi-" + "son", "Washing-" + "ton".
    if (/[a-z]-$/.test(c.text) && /^[a-z]/.test(text)) c.text = c.text.slice(0, -1) + text;
    else if (/\d-$/.test(c.text) && /^\d/.test(text)) c.text += text;
    else c.text += ` ${text}`;
    c.parts.push(printed);
    c.lines.push(i);
    if (line.boxes?.length) c.boxes = [...(c.boxes ?? []), ...line.boxes];
  };

  // What follows a street's name in the guide: "south from 3d av", sometimes on the next line,
  // sometimes after OCR's specks ("BROADWAY, « P" + "north from …").
  const described = (rest: string, i: number) => {
    let next = "";
    for (let k = i + 1; k < lines.length && k <= i + 3; k++)
      if (lines[k]!.text.trim()) {
        next = lines[k]!.text.trim();
        break;
      }
    return `${rest} ${next}`.replace(/^(?:[^a-z\s]+\s*|[A-Z]\s+)*/, "").trim();
  };
  // A street heading whose description OCR lost ("BLAINE, s", "BROADWAY, « P", "CONNECTICUT,"):
  // taken as one when the book gives many addresses on a street of that name, and nothing after
  // the comma reads as words.
  const streets = new Map<string, number>();
  // Counted from homes ("lab h 2180 Adams"), not the street guide's own lines.
  for (const l of lines)
    for (const m of l.text.matchAll(/\b(?:h|r|res|bds|rms)\s+(?:rear\s+)?\d{1,5}[A-Za-z]?(?:-\d+)?\s+((?:[NSEW]\s+)?[A-Za-z0-9]+)/g)) {
      const k = streetKey(m[1]!);
      streets.set(k, (streets.get(k) ?? 0) + 1);
    }
  // Two-word streets ("Van Buren", "Rhode Island"), counted the same way.
  const streets2 = new Map<string, number>();
  for (const l of lines)
    for (const m of l.text.matchAll(/\b(?:h|r|res|bds|rms)\s+(?:rear\s+)?\d{1,5}[A-Za-z]?(?:-\d+)?\s+(?:[NSEW]\s+)?([A-Z][a-z]+\s+[A-Z][a-z]+)/g)) {
      const k = m[1]!.toLowerCase();
      streets2.set(k, (streets2.get(k) ?? 0) + 1);
    }
  const bareStreet = (name: string, rest: string) =>
    mode === "street" &&
    name.trim().split(/\s+/).length <= 3 &&
    (streets.get(streetKey(name)) ?? 0) >= 5 &&
    !/[A-Za-z]{3,}/.test(rest.replace(new RegExp(`\\b(?:${DIRECTION})\\b`, "g"), ""));
  // The house number's line is shown with a householder only when it's just above, on the same scan.
  const near = (h: number, i: number) => h >= 0 && i - h <= 8 && lines[h]?.scan === lines[i]?.scan;
  /**
   * A line that is only a street's name, with households listed under it by number: what the
   * following lines are numbered by. Its name as the guide prints it, else null.
   */
  const bareStreetHeading = (raw: string, i: number): string | null => {
    const t = raw.replace(/\s*\(?\s*cont(?:inued|['’]?d)?\.?\s*\)?\s*$/i, "").replace(/[\s.:—-]+$/, "").trim();
    if (!/^(?:[NSEW]\.?\s+)?(?:\d{1,3}(?:st|nd|rd|th|d)\b|[A-Za-z][A-Za-z'’.-]+)(?:\s+[A-Za-z][A-Za-z'’.]*){0,3}$/i.test(t)) return null;
    // Not the guide's cross streets ("JACKSON INTERSECTS"), and no word of a listing ("h same", "Mrs").
    if (/\b(?:intersects?|interseets|crosses|in|same|mrs|miss|h|r)\.?$/i.test(t) || /\b(?:intersects?|interseets)\b/i.test(t)) return null;
    // A word split at the line's end ("Washing-") is the start of a listing's address, not a street.
    if (/-\s*$/.test(raw)) return null;
    const ws = t.split(/\s+/);
    const TYPE = new RegExp(`^(?:${STREET_TYPES}|avy|ave)\\.?$`, "i");
    const DIR = /^(?:[NSEW]\.?|north|south|east|west)$/i;
    // Words of a street's name: capitalized (or all caps), an ordinal, a direction, a type.
    if (ws.some((w) => /^[a-z]/.test(w) && !TYPE.test(w))) return null;
    let typeAt = -1;
    ws.forEach((w, k) => {
      if (k > 0 && TYPE.test(w)) typeAt = k;
    });
    // After the type, only a direction ("Sixth Av West"): not "Ave. Garage".
    if (typeAt >= 0 && ws.slice(typeAt + 1).some((w) => !DIR.test(w))) return null;
    const named = (typeAt >= 0 ? ws.slice(0, typeAt) : ws).filter((w) => !DIR.test(w));
    if (!named.length || named.length > 3 || named.every((w) => TYPE.test(w))) return null;
    if (typeAt < 0) {
      // A given name alone ("JOHN") is a listing's, not a street.
      if (named.length === 1 && GIVEN.has(named[0]!.toLowerCase())) return null;
      const ordinal = named.length === 1 && /^(?:\d{1,3}(?:st|nd|rd|th|d)|(?:[a-z]+-)?(?:first|second|third|fourth|fifth|sixth|seventh|eighth|ninth|tenth|eleventh|twelfth|[a-z]+teenth|twentieth|thirtieth|fortieth|fiftieth))$/i.test(named[0]!);
      // Without a type, exactly a street the book gives homes on: "BROADWAY", "Van Buren"; not "Johnson John A".
      const known = named.length === 1 ? (streets.get(streetKey(named[0]!)) ?? 0) >= 5 : named.length === 2 && (streets2.get(named.join(" ").toLowerCase()) ?? 0) >= 3;
      if (!ordinal && !known) return null;
    }
    let numbered = 0;
    let seen = 0;
    for (let k = i + 1; k < lines.length && seen < 4; k++) {
      const n = lines[k]!.text.trim();
      if (!n) continue;
      seen++;
      const m = NUMBERED.exec(n);
      if (m && /^[A-Z]/.test(m[2]!)) numbered++;
    }
    if (numbered < 2) return null;
    return titleCase(t).replace(/\b(\d+)(St|Nd|Rd|Th|D)\b/g, (_, n, x) => n + x.toLowerCase()).replace(/\b([NSEW])\b\.?/g, "$1");
  };
  lines.forEach((line, i) => {
    const raw = line.text.replace(/\s+/g, " ").trim();
    if (!raw) return;
    const head = runningHead(raw);
    if (head !== null) {
      // A head's number is the page's when it follows on from the last one ("137" after "136"),
      // not a number an ad or a misread put there.
      if (head && line.scan !== undefined) heads.push([line.scan, Number(head)]);
      else if (head && (!page || (Number(head) > Number(page) && Number(head) - Number(page) <= 8))) page = head;
      return;
    }
    const caps = isCaps(raw);

    // A street heading on its own ("15th Ave", "W 15TH AV", "BROADWAY (Contd)") with numbered households under it.
    const bare = bareStreetHeading(raw, i);
    if (bare) {
      mode = "street";
      street = bare;
      house = building = "";
      headingOpen = false;
      open("heading", raw, raw, i, line, { name: street, section: "Street guide" });
      return;
    }
    // A street in the street guide: "ADAMS, south from 3d av", "W 5TH AV, east from …".
    const st = /^([A-Z0-9][A-Z0-9 .'’-]{2,40}?),\s*(.*)$/.exec(raw);
    if (st && isCaps(st[1]!) && st[1]!.split(/\s+/).length <= 4 && (STREET_RUNS.test(described(st[2]!, i)) || bareStreet(st[1]!, st[2]!))) {
      mode = "street";
      street = titleCase(st[1]!.trim()).replace(/\b(\d+)(St|Nd|Rd|Th|D)\b/g, (_, n, s) => n + s.toLowerCase());
      house = building = "";
      headingOpen = true;
      open("heading", raw, raw, i, line, { name: street, section: "Street guide" });
      return;
    }
    if (caps && /^\W*CLASSIFIED\s+(?:BUSINESS\s+)?(?:LISTS?|DIRECTORY)\W*$/.test(raw)) {
      mode = "classified";
      recent.length = 0;
      category = "";
      headingOpen = false;
      open("heading", raw, raw, i, line);
      return;
    }

    if (mode === "street") {
      const numbered = NUMBERED.exec(raw);
      const unit = /^([A-Z]-?\d{1,3})\s+([A-Z].*)$/.exec(raw);
      // Back to the alphabetical list: entries with a home address ("lab h 2180 Adams").
      if (!numbered && MARKER.test(raw) && /^[A-Z"“”'‘’]/.test(raw)) mode = "alpha";
      else if (numbered && /^[A-Z]/.test(numbered[2]!)) {
        headingOpen = false;
        house = numbered[1]!.replace(/\s+/g, "");
        houseLine = i;
        building = "";
        // Without the dotted leader and the telephone after it ("Lee Sam ........ 882-1234").
        const who = numbered[2]!.replace(/\s*\.{2,}.*$/, "").replace(/\s+(?:tel\.?\s*)?\d{3}-\d{4}$/i, "");
        if (BUSINESS.test(who) && /\b(?:apts|apartments|bldg|building|flats|hotel|block)\b/i.test(who)) building = who;
        open("household", `${house} ${street}: ${who}`, raw, i, line, { name: who.replace(/,.*$/, ""), address: `${house} ${street}` });
        return;
      } else if (numbered && !headingOpen) {
        // "348 Spiker James H" with the name on the next line, or a stray number: still the house.
        house = numbered[1]!.replace(/\s+/g, "");
        open("household", `${house} ${street}: ${numbered[2]}`, raw, i, line, { name: numbered[2]!, address: `${house} ${street}` });
        return;
      } else if (unit && house) {
        const who = unit[2]!;
        open("household", `${house} ${street} ${unit[1]}${building ? ` (${building})` : ""}: ${who}`, raw, i, line, { name: who, address: `${house} ${street}`, ...(near(houseLine, i) ? { context: [houseLine] } : {}) });
        return;
      } else if (headingOpen && cur) {
        // The rest of the street's description: "to 29th av and from 37th", "Broadway".
        extend(raw, raw, i, line);
        return;
      } else if (house && /^[A-Z][a-z'’]+(?:\s+[A-Z][A-Za-z'’.]*){1,4}(?:,\s*\w*)?$/.test(raw) && !caps) {
        // Another householder at the same number.
        open("household", `${house} ${street}: ${raw}`, raw, i, line, { name: raw.replace(/,.*$/, ""), address: `${house} ${street}`, ...(near(houseLine, i) ? { context: [houseLine] } : {}) });
        return;
      } else if (cur && (/^[a-z]/.test(raw) || raw.length <= 3)) {
        // "signs", a stray initial: the line before's.
        extend(raw, raw, i, line);
        const c = cur as Listing & { parts: string[] };
        if (c.kind === "household" && c.name && /^[A-Z]\.?$/.test(raw)) c.name = `${c.name} ${raw}`;
        return;
      } else if (caps) {
        open("heading", raw, raw, i, line);
        return;
      } else {
        open("other", raw, raw, i, line);
        return;
      }
    }

    // The alphabetical list and the classified list. Out of the classified list once listings
    // with a home address come thick ("lab h 2180 Adams"): three of the last ten lines.
    if (mode === "classified") {
      recent.push(MARKER.test(raw));
      if (recent.length > 10) recent.shift();
      if (recent.filter(Boolean).length >= 3) {
        mode = "alpha";
        category = "";
        if (cur) (cur as Listing).section = "Alphabetical";
      }
    }
    if (caps) {
      const w = firstWord(raw);
      // A surname heading ("ALLEN"), a category ("GROCERS—RETAIL"), an ad.
      if (mode === "classified" && !/\d/.test(raw)) category = titleCase(raw.replace(/[^A-Za-z&,'’ —-]/g, " ").replace(/\s+/g, " ").trim());
      else if (w.length >= 2 && raw.split(/\s+/).length <= 3 && /^[A-Z][A-Z'’-]+$/.test(w)) surname = titleCase(w);
      open("heading", raw, raw, i, line);
      return;
    }
    const ditto = DITTO.exec(raw);
    const body = ditto ? raw.slice(ditto[0].length) : raw;
    const c = cur as (Listing & { parts: string[] }) | null;
    const continues =
      c !== null &&
      c.kind !== "heading" &&
      !ditto &&
      (/^[a-z0-9(&½]/.test(body) ||
        /-$/.test(c.text) ||
        body.length <= 2 ||
        (c.text.match(/\(/g)?.length ?? 0) > (c.text.match(/\)/g)?.length ?? 0) ||
        // "Kemeny Frank (Mary) lab h 1600" + "Monroe": an address waiting for its street.
        (/\b(?:h|r|res|bds|rms|b)\s+(?:rear\s+)?\d{1,5}[A-Za-z]?$/.test(c.text) && /^[A-Z][a-z]+\b/.test(body) && body.split(/\s+/).length <= 3) ||
        // "pres Double A" + "Cleaners h 129 W 43d av": the rest of a business name, then the home.
        (c.kind === "person" && !MARKER.test(c.text) && /^[A-Z][a-z]+(?:\s+[A-Z][a-z]+)?\s+(?:h|r|res|bds|rms)\s+(?:rear\s+)?\d/.test(body)) ||
        // "… h 437 Madi-" handled above; "… h 761" + "Pennsylvania".
        (/\b\d{1,5}$/.test(c.text) && /^[A-Z][a-z]+(?:\s+(?:av|st|pl|ct|blvd|rd))?$/.test(body)) ||
        // "… grocer 1816" + "Washington h same": a street, then the home marker (a new entry has its given name first).
        (/\b\d{1,5}[A-Za-z]?$/.test(c.text) && /^(?:[NSEW]\s+)?[A-Z0-9][a-z0-9]+(?:\s+(?:av|st|pl|ct|blvd|rd))?\s+(?:h|r|b|bds|res|rms)\b/.test(body)) ||
        // "Schneider Albert (Minnie) grocer 1816" + "Washington …": a street the book often gives, then more.
        (/\b\d{1,5}[A-Za-z]?$/.test(c.text) && /^(?:[NSEW]\s+)?[A-Z0-9][a-z0-9]+\b/.test(body) && (streets.get(streetKey(body)) ?? 0) >= 5));
    if (continues) {
      extend(body, raw, i, line);
      return;
    }
    // A street name left alone ("Washington", "W 45th av") after an ad broke in: the end of the last
    // listing whose address is waiting for it.
    if (!ditto && /^(?:[NSEW]\s+)?(?:\d{1,3}(?:st|nd|rd|th|d)\s+(?:av|st|pl)|[A-Z][a-z]+(?:\s+(?:av|st|pl|ct|blvd|rd))?)$/.test(body)) {
      const last = [...out, ...(c ? [c] : [])].reverse().find((l) => l.kind !== "heading");
      if (last && /\b\d{1,5}[A-Za-z]?$/.test(last.text) && last.lines.at(-1)! >= i - 40) {
        if (last === c) extend(body, raw, i, line);
        else {
          last.text = `${last.text} ${body}`;
          last.printed = `${last.printed} ${raw}`;
          last.lines.push(i);
          if (line.boxes?.length) last.boxes = [...(last.boxes ?? []), ...line.boxes];
          const addrs = listingAddresses(last.text);
          if (addrs.length) {
            last.address = addrs[0];
            if (addrs.length > 1) last.addresses = addrs;
          }
        }
        return;
      }
    }
    const w0 = firstWord(body);
    const rest = body.slice(w0.length).trim();
    // A given name under the surname carried down: a ditto, or a given name straight before the
    // spouse in brackets or the occupation ("Charles (Freda) printer", "Charles lab I S Co").
    const inherits =
      !!surname &&
      (!!ditto ||
        (/^\(/.test(rest) && GIVEN.has(w0.toLowerCase())) ||
        (GIVEN.has(w0.toLowerCase()) && /^(?:[A-Z]\.?\s+)?(?:\(|[a-z]{2,})/.test(rest) && !/^(?:[A-Z]\.?\s+)?(?:h|r|b)\s/.test(rest)) ||
        /^\(/.test(rest));
    if (inherits) {
      open("person", `${surname} ${body}`, raw, i, line);
      return;
    }
    // A new surname: the first word, if a given name or initial follows.
    if (/^[A-Z][a-z'’]+(?:-[A-Z][a-z]+)?$/.test(w0) && /^(?:[A-Z][a-z]*\.?|[A-Z]\b)/.test(rest)) surname = w0;
    const looksPerson = /^[A-Z][a-z'’-]+\s+[A-Z][a-z]*\.?(?:\s+[A-Z]\.?)*\s*(?:\(|[a-z]|$)/.test(body) && !BUSINESS.test(headName(body));
    open(looksPerson ? "person" : BUSINESS.test(body) ? "business" : "other", body, raw, i, line);
  });
  close();
  // Scanned pages: each scan's printed number from the heads that agree with their neighbours
  // (the same scan-to-page offset within ten scans), the nearest such head's offset for scans without one.
  if (heads.length) {
    const good = heads.filter(([s, n]) => heads.some(([s2, n2]) => s2 !== s && Math.abs(s2 - s) <= 10 && n2 - s2 === n - s));
    if (good.length) {
      const offsetAt = new Map<number, number>();
      const pageOf = (scan: number) => {
        let o = offsetAt.get(scan);
        if (o === undefined) {
          let best = good[0]!;
          for (const g of good) if (Math.abs(g[0] - scan) < Math.abs(best[0] - scan)) best = g;
          o = best[1] - best[0];
          offsetAt.set(scan, o);
        }
        return scan + o;
      };
      for (const l of out) if (l.scan !== undefined) {
        const n = pageOf(l.scan);
        if (n >= 1) l.page = String(n);
        else delete l.page;
      }
    }
  }
  return out;
}
