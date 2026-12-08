/**
 * Fill rows as text a person can edit: a row a line, `field = value; field =
 * value`, or a bare value for the section's main field.
 */
type Row = string | Record<string, unknown>;

export function rowsToText(list: unknown): string {
  if (!Array.isArray(list)) return "";
  return list
    .map((r: Row) =>
      typeof r === "string"
        ? r
        : r && typeof r === "object"
          ? Object.entries(r)
              .map(([k, v]) => `${k} = ${v}`)
              .join("; ")
          : String(r),
    )
    .join("\n");
}

export function textToRows(text: string): Row[] | undefined {
  const rows: Row[] = [];
  for (const line of text.split("\n")) {
    const t = line.trim();
    if (!t) continue;
    if (!/^[A-Za-z_][\w]*\s*=/.test(t)) {
      rows.push(t);
      continue;
    }
    const o: Record<string, string> = {};
    for (const part of t.split(/;\s*(?=[A-Za-z_][\w]*\s*=)/)) {
      const m = /^\s*([A-Za-z_][\w]*)\s*=\s*(.*?)\s*;?\s*$/.exec(part);
      if (m && m[2] !== "") o[m[1]!] = m[2]!;
    }
    if (Object.keys(o).length) rows.push(o);
  }
  return rows.length ? rows : undefined;
}

/** Facts: `key = value` lines (a map), or rows when any line has more than one field or names `key`. */
export function factsToText(f: unknown): string {
  if (Array.isArray(f)) return rowsToText(f);
  if (f && typeof f === "object")
    return Object.entries(f as Record<string, unknown>)
      .map(([k, v]) => `${k} = ${v}`)
      .join("\n");
  return "";
}

export function textToFacts(text: string): Record<string, string> | Record<string, string>[] | undefined {
  const rows = textToRows(text);
  if (!rows) return undefined;
  const objs = rows.filter((r): r is Record<string, string> => typeof r === "object");
  if (objs.length === rows.length && objs.every((r) => Object.keys(r).length === 1 && !("key" in r) && !("value" in r)))
    return Object.fromEntries(objs.map((r) => Object.entries(r)[0]!));
  return objs;
}
