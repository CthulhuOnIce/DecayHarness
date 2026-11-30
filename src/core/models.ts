/** Searching and describing OpenCode models. Browser-safe. */
import type { ModelOption } from "./types";

const norm = (s: string) => s.toLowerCase().replace(/[-_./:()\s]+/g, " ").trim();

function haystack(m: ModelOption): { raw: string; flat: string } {
  const raw = `${m.name} ${m.ref} ${m.providerName} ${m.family ?? ""}`.toLowerCase();
  return { raw, flat: norm(raw) };
}

/**
 * Every word of the query must appear somewhere in the model's name, id,
 * provider or family, so "v4.1 1017 flash" finds "DeepSeek V4.1 Flash (1017)"
 * however the id is spelled.
 */
export function searchModels(models: ModelOption[], query: string): ModelOption[] {
  const tokens = query.toLowerCase().split(/\s+/).filter(Boolean);
  const scored: { m: ModelOption; score: number }[] = [];
  for (const m of models) {
    const h = haystack(m);
    let ok = true;
    let score = 0;
    for (const t of tokens) {
      const nt = norm(t);
      if (h.raw.includes(t)) score += 2;
      else if (nt && h.flat.includes(nt)) score += 1;
      else {
        ok = false;
        break;
      }
      if (m.name.toLowerCase().includes(t)) score += 1;
    }
    if (!ok) continue;
    if (tokens.length && m.ref.toLowerCase() === query.trim().toLowerCase()) score += 100;
    scored.push({ m, score });
  }
  return scored
    .sort(
      (a, b) =>
        Number(b.m.enabled) - Number(a.m.enabled) ||
        b.score - a.score ||
        a.m.providerName.localeCompare(b.m.providerName) ||
        (b.m.released ?? 0) - (a.m.released ?? 0) ||
        a.m.name.localeCompare(b.m.name),
    )
    .map((x) => x.m);
}

export function findModel(models: ModelOption[], ref: string | undefined | null): ModelOption | undefined {
  if (!ref) return undefined;
  return models.find((m) => m.ref === ref) ?? models.find((m) => m.ref.toLowerCase() === ref.toLowerCase());
}

/** Closest models to an unknown ref, for "did you mean". */
export function suggestModels(models: ModelOption[], ref: string, n = 3): ModelOption[] {
  const words = norm(ref).split(" ").filter((w) => w.length > 1);
  const scored = models
    .map((m) => {
      const h = haystack(m).flat;
      return { m, hits: words.filter((w) => h.includes(w)).length };
    })
    .filter((x) => x.hits > 0)
    .sort((a, b) => b.hits - a.hits || Number(b.m.enabled) - Number(a.m.enabled));
  return scored.slice(0, n).map((x) => x.m);
}

export function money(n: number | undefined): string {
  if (n === undefined) return "?";
  if (n === 0) return "free";
  return n < 1 ? `$${n.toFixed(n < 0.1 ? 3 : 2)}` : `$${n.toFixed(2)}`;
}

/** "$0.27 in · $1.10 out per 1M tokens" */
export function priceLabel(m: ModelOption): string {
  if (m.costIn === undefined && m.costOut === undefined) return "price unknown";
  if (!m.costIn && !m.costOut) return "free";
  return `${money(m.costIn)} in · ${money(m.costOut)} out`;
}

export function contextLabel(m: ModelOption): string {
  if (!m.context) return "";
  return m.context >= 1_000_000 ? `${(m.context / 1_000_000).toFixed(m.context % 1_000_000 ? 1 : 0)}M ctx` : `${Math.round(m.context / 1000)}k ctx`;
}
