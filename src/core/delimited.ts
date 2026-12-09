/**
 * Spreadsheets as text: CSV, TSV or `;`-separated, quotes and line breaks in
 * quotes, the separator found from the first line; and which column is which
 * (the same guesses Decaynet's spreadsheet import makes: Name, Address, Year
 * or Listed in, Page or Entry, Note). Browser-safe.
 */

export function detectSeparator(text: string): string {
  const first = text.split(/\r?\n/, 1)[0] ?? "";
  const count = (c: string) => first.split(c).length - 1;
  if (count("\t")) return "\t";
  return count(";") > count(",") ? ";" : ",";
}

/** Rows of cells. Blank rows are dropped. */
export function parseDelimited(text: string, sep = detectSeparator(text)): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = "";
  let quoted = false;
  const s = text.replace(/^﻿/, "");
  for (let i = 0; i < s.length; i++) {
    const c = s[i]!;
    if (quoted) {
      if (c === '"') {
        if (s[i + 1] === '"') {
          cell += '"';
          i++;
        } else quoted = false;
      } else cell += c;
      continue;
    }
    if (c === '"' && cell.trim() === "") {
      quoted = true;
      cell = "";
    } else if (c === sep) {
      row.push(cell.trim());
      cell = "";
    } else if (c === "\n" || c === "\r") {
      if (c === "\r" && s[i + 1] === "\n") i++;
      row.push(cell.trim());
      if (row.some((x) => x !== "")) rows.push(row);
      row = [];
      cell = "";
    } else cell += c;
  }
  row.push(cell.trim());
  if (row.some((x) => x !== "")) rows.push(row);
  return rows;
}

/** The roles a column can have. */
export const COLUMN_ROLES = ["name", "address", "year", "page", "note", "kind"] as const;
export type ColumnRole = (typeof COLUMN_ROLES)[number];
export type ColumnMap = Partial<Record<ColumnRole, string>>;

const GUESS: Record<ColumnRole, RegExp> = {
  name: /^(name|names|business|business name|person|resident|occupant|firm|title|entry name|tenant|householder|head of household|surname|full name)$/i,
  address: /^(address|addr|street address|location|residence|house|premises|place)$/i,
  year: /^(year|listed in|date|from|edition|directory year|census year)$/i,
  page: /^(page|pg|p|entry|frame|sheet|image|folio|line)$/i,
  note: /^(note|notes|remarks|occupation|comment|comments|description)$/i,
  kind: /^(kind|category|type|class)$/i,
};

/** Which header is which role, by its name; the first column is the name when nothing says so. */
export function guessColumns(header: string[]): ColumnMap {
  const out: ColumnMap = {};
  for (const role of COLUMN_ROLES) {
    const h = header.find((x) => GUESS[role].test(x.trim()) && !Object.values(out).includes(x));
    if (h) out[role] = h;
  }
  if (!out.name && header[0] && !Object.values(out).includes(header[0])) out.name = header[0];
  return out;
}

/** A spreadsheet as records (header → value), with its header. */
export function readTable(text: string): { header: string[]; records: Record<string, string>[] } {
  const rows = parseDelimited(text);
  const header = (rows.shift() ?? []).map((h, i) => h || `Column ${i + 1}`);
  const records = rows.map((r) => Object.fromEntries(header.map((h, i) => [h, r[i] ?? ""])));
  return { header, records };
}
