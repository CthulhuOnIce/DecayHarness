/**
 * Dates the way historians write them, read the same way Decaynet reads them
 * (src/lib/time.ts there): 1926 · 1926-05 · 1926-05-12 · May 1926 · 1920s ·
 * 19th century · c. 1926. Browser-safe.
 */
export type Precision = "day" | "month" | "year" | "decade" | "century";

export interface FuzzyDate {
  /** ISO date of the start of the period (1920s → 1920-01-01). */
  date: string;
  precision: Precision;
  approximate: boolean;
}

const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
const pad = (n: number) => String(n).padStart(2, "0");

export function centuryName(year: number): string {
  const n = Math.floor(year / 100) + 1;
  const suffix = n % 100 >= 11 && n % 100 <= 13 ? "th" : ({ 1: "st", 2: "nd", 3: "rd" } as Record<number, string>)[n % 10] ?? "th";
  return `${n}${suffix} century`;
}

/** null for empty / "unknown"; throws on something it can't read (with a hint). */
export function parseFuzzyDate(input: string | number | null | undefined): FuzzyDate | null {
  if (input == null) return null;
  let s = String(input).trim();
  if (!s) return null;
  let approximate = false;
  const approx = /^(circa|about|abt\.?|ca\.?|c\.?|~)\s*/i;
  if (approx.test(s)) {
    approximate = true;
    s = s.replace(approx, "");
  }
  if (s.endsWith("?")) {
    approximate = true;
    s = s.slice(0, -1).trim();
  }
  let m: RegExpMatchArray | null;
  if ((m = s.match(/^(\d{4})-(\d{1,2})-(\d{1,2})$/))) return { date: `${m[1]}-${pad(+m[2]!)}-${pad(+m[3]!)}`, precision: "day", approximate };
  if ((m = s.match(/^(\d{4})-(\d{1,2})$/))) return { date: `${m[1]}-${pad(+m[2]!)}-01`, precision: "month", approximate };
  if ((m = s.match(/^(\d{1,2})(st|nd|rd|th)\s+century$/i))) return { date: `${String((+m[1]! - 1) * 100).padStart(4, "0")}-01-01`, precision: "century", approximate };
  if ((m = s.match(/^(\d{2})00s$/)) && m[1] !== "20") return { date: `${m[1]}00-01-01`, precision: "century", approximate };
  if ((m = s.match(/^(\d{3})0s$/))) return { date: `${m[1]}0-01-01`, precision: "decade", approximate };
  if ((m = s.match(/^(\d{4})$/))) return { date: `${m[1]}-01-01`, precision: "year", approximate };
  const monthIdx = (name: string) => MONTHS.findIndex((mo) => mo.toLowerCase().startsWith(name.toLowerCase().slice(0, 3)));
  if ((m = s.match(/^([A-Za-z]+)\.?\s+(\d{1,2}),?\s+(\d{4})$/))) {
    const mi = monthIdx(m[1]!);
    if (mi >= 0) return { date: `${m[3]}-${pad(mi + 1)}-${pad(+m[2]!)}`, precision: "day", approximate };
  }
  if ((m = s.match(/^(\d{1,2})\s+([A-Za-z]+)\.?\s+(\d{4})$/))) {
    const mi = monthIdx(m[2]!);
    if (mi >= 0) return { date: `${m[3]}-${pad(mi + 1)}-${pad(+m[1]!)}`, precision: "day", approximate };
  }
  if ((m = s.match(/^([A-Za-z]+)\.?\s+(\d{4})$/))) {
    const mi = monthIdx(m[1]!);
    if (mi >= 0) return { date: `${m[2]}-${pad(mi + 1)}-01`, precision: "month", approximate };
  }
  if (/^(unknown|\?|n\/a)$/i.test(s)) return null;
  throw new Error(`can't read the date "${input}" (try 1926, 1920s, c. 1926, May 1926 or 1926-05-12)`);
}

/** Like parseFuzzyDate, but null instead of throwing. */
export function tryDate(input: unknown): FuzzyDate | null {
  try {
    return parseFuzzyDate(input as string);
  } catch {
    return null;
  }
}

/** Last day the period covers ("1950s" → 1959-12-31). */
export function endOf(d: FuzzyDate): string {
  const y = Number(d.date.slice(0, 4));
  const yy = (n: number) => String(n).padStart(4, "0");
  switch (d.precision) {
    case "year":
      return `${yy(y)}-12-31`;
    case "decade":
      return `${yy(Math.floor(y / 10) * 10 + 9)}-12-31`;
    case "century":
      return `${yy(Math.floor(y / 100) * 100 + 99)}-12-31`;
    case "month":
      return new Date(Date.UTC(y, Number(d.date.slice(5, 7)), 0)).toISOString().slice(0, 10);
    default:
      return d.date;
  }
}

/** For readers: "May 12, 1926", "May 1926", "1926", "1920s", "20th century". */
export function formatFuzzy(d: FuzzyDate | null): string {
  if (!d) return "?";
  const [y, mo, day] = d.date.split("-").map(Number) as [number, number, number];
  const c = d.approximate ? "c. " : "";
  switch (d.precision) {
    case "day":
      return `${c}${MONTHS[mo - 1]!.slice(0, 3)} ${day}, ${y}`;
    case "month":
      return `${c}${MONTHS[mo - 1]} ${y}`;
    case "decade":
      return `${c}${Math.floor(y / 10) * 10}s`;
    case "century":
      return `${c}${centuryName(y)}`;
    default:
      return `${c}${y}`;
  }
}

/** A written date as readers see it; the raw text when it can't be read. */
export function showDate(raw: unknown): string {
  if (raw == null || raw === "") return "";
  const d = tryDate(raw);
  return d ? formatFuzzy(d) : String(raw);
}

export function showRange(from: unknown, until: unknown): string {
  const a = showDate(from);
  const b = showDate(until);
  if (!a && !b) return "";
  if (a && !b) return `${a} –`;
  if (!a && b) return `– ${b}`;
  return a === b ? a : `${a} – ${b}`;
}
