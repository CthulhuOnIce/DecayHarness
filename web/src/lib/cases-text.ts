/**
 * A branch's cases as text, one case a line:
 *
 *     person = person
 *     organization = organization, business, church
 *     building = building, site, parcel, /hall|house/
 *
 * The name before "=" is the outcome; after it, the values that choose it.
 */
export type Cases = Record<string, string[]>;

export function casesToText(cases: unknown): string {
  if (!cases || typeof cases !== "object") return "";
  return Object.entries(cases as Record<string, string | string[]>)
    .map(([k, v]) => `${k} = ${(Array.isArray(v) ? v : [v]).join(", ")}`)
    .join("\n");
}

/**
 * An ask's choices as text, one a line: `search = Search again` (the outcome,
 * then the button's label).
 */
export function choicesToText(choices: unknown): string {
  if (!choices || typeof choices !== "object") return "";
  return Object.entries(choices as Record<string, string>)
    .map(([k, v]) => `${k} = ${v}`)
    .join("\n");
}

export function textToChoices(text: string): { choices: Record<string, string>; errors: string[] } {
  const choices: Record<string, string> = {};
  const errors: string[] = [];
  text.split("\n").forEach((line, i) => {
    const l = line.trim();
    if (!l || l.startsWith("#")) return;
    const m = /^([a-z][a-z0-9_]*)\s*(?:=\s*(.*))?$/.exec(l);
    if (!m) return errors.push(`Line ${i + 1}: write route = Button label (the route in lowercase letters, digits and _).`);
    if (["exhausted", "error"].includes(m[1]!)) return errors.push(`Line ${i + 1}: “${m[1]}” is taken.`);
    choices[m[1]!] = m[2]?.trim() || m[1]!.replace(/_/g, " ").replace(/^./, (c) => c.toUpperCase());
  });
  return { choices, errors };
}

export function textToCases(text: string): { cases: Cases; errors: string[] } {
  const cases: Cases = {};
  const errors: string[] = [];
  text.split("\n").forEach((line, i) => {
    const l = line.trim();
    if (!l || l.startsWith("#")) return;
    const m = /^([a-z][a-z0-9_]*)\s*=\s*(.*)$/.exec(l);
    if (!m) return errors.push(`Line ${i + 1}: write case = value, value… (the case in lowercase letters, digits and _).`);
    if (["other", "error", "exhausted"].includes(m[1]!)) return errors.push(`Line ${i + 1}: “${m[1]}” is taken (other is what matches no case).`);
    // Split on commas outside /patterns/.
    const values = (m[2]!.match(/\/(?:[^/\\]|\\.)+\/[a-z]*|[^,]+/g) ?? []).map((v) => v.trim()).filter(Boolean);
    if (!values.length) return errors.push(`Line ${i + 1}: ${m[1]} needs at least one value.`);
    cases[m[1]!] = [...(cases[m[1]!] ?? []), ...values];
  });
  return { cases, errors };
}
