/**
 * What a Decaynet site calls things: page kinds, conditions, link types,
 * facts, event types, statuses. Bundles must use these (ids, or labels).
 *
 * The built-in copy is the Decaynet NWI vocabulary exported on 2026-11-28.
 * With a Decaynet URL in Settings, the site's own GET /api/vocabulary
 * replaces it (fromDecaynet). Browser-safe.
 */

export interface VocabKind {
  id: string;
  label: string;
  /** How `from` and `until` read for this kind: Built / Demolished. */
  start?: string;
  end?: string;
  geometry?: string;
}
export interface VocabCondition {
  id: string;
  label: string;
  /** false: the subject is gone (demolished, empty lot): the map stops showing it. */
  extant: boolean;
  /** 0 (fine) .. 5 (gone), for colouring a timeline. */
  decay?: number;
  description?: string;
}
export interface VocabLinkType {
  id: string;
  label: string;
  inverse_label?: string;
  subject_kinds?: string[] | null;
  object_kinds?: string[] | null;
}
export interface VocabFact {
  id: string;
  label: string;
  value_type: string;
  unit?: string | null;
  applies_to?: string[] | null;
}
export interface VocabItem {
  id: string;
  label: string;
}
export interface VocabTag {
  slug: string;
  label: string;
  facet?: string;
}

export interface Vocabulary {
  /** Where it came from: "built-in" or the site's URL. */
  origin: string;
  fetched?: number;
  kinds: VocabKind[];
  conditions: VocabCondition[];
  link_types: VocabLinkType[];
  facts: VocabFact[];
  event_types: VocabItem[];
  article_statuses: VocabItem[];
  district_types: VocabItem[];
  banners: VocabItem[];
  /** Empty: the site's tags aren't known, so tags aren't checked. */
  tags: VocabTag[];
  name_types: string[];
  source_kinds: string[];
  confidences: string[];
  shape_roles: string[];
}

const k = (id: string, label: string, geometry: string, start: string, end: string): VocabKind => ({ id, label, geometry, start, end });
const c = (id: string, label: string, decay: number, extant: boolean, description = ""): VocabCondition => ({ id, label, decay, extant, ...(description ? { description } : {}) });
const l = (id: string, label: string, inverse: string, subject: string[] | null, object: string[] | null): VocabLinkType => ({ id, label, inverse_label: inverse, subject_kinds: subject, object_kinds: object });
const f = (id: string, label: string, value_type: string, unit: string | null, applies: string[] | null): VocabFact => ({ id, label, value_type, unit, applies_to: applies });
const items = (pairs: [string, string][]): VocabItem[] => pairs.map(([id, label]) => ({ id, label }));

/** Lifespan verbs by kind id, used when a site's vocabulary doesn't say. */
export const KIND_VERBS: Record<string, [string, string]> = {
  water: ["Formed", "Filled"],
  landform: ["Formed", "Removed"],
  district: ["Established", "Dissolved"],
  parcel: ["Platted", "Replatted"],
  infrastructure: ["Built", "Removed"],
  street: ["Laid out", "Vacated"],
  site: ["Established", "Closed"],
  building: ["Built", "Demolished"],
  space: ["Created", "Removed"],
  organization: ["Founded", "Dissolved"],
  person: ["Born", "Died"],
  event: ["Began", "Ended"],
  media: ["Captured", "Lost"],
};

/** Kinds that are places on the map (the research "site" kinds). */
export const PLACE_KINDS = ["building", "site", "space", "parcel", "district", "street", "infrastructure", "water", "landform"];

export const DEFAULT_VOCABULARY: Vocabulary = {
  origin: "built-in (Decaynet NWI, 2026-11-28)",
  kinds: [
    k("water", "Water", "polygon", ...KIND_VERBS.water!),
    k("landform", "Land & terrain", "polygon", ...KIND_VERBS.landform!),
    k("district", "District", "polygon", ...KIND_VERBS.district!),
    k("parcel", "Parcel", "polygon", ...KIND_VERBS.parcel!),
    k("infrastructure", "Infrastructure", "line", ...KIND_VERBS.infrastructure!),
    k("street", "Street", "line", ...KIND_VERBS.street!),
    k("site", "Site", "polygon", ...KIND_VERBS.site!),
    k("building", "Building", "polygon", ...KIND_VERBS.building!),
    k("space", "Space", "polygon", ...KIND_VERBS.space!),
    k("organization", "Organization", "none", ...KIND_VERBS.organization!),
    k("person", "Person", "none", ...KIND_VERBS.person!),
    k("event", "Event", "none", ...KIND_VERBS.event!),
    k("media", "Media", "none", ...KIND_VERBS.media!),
  ],
  conditions: [
    c("proposed", "Proposed", 0, false, "Planned but not yet built."),
    c("under_construction", "Under construction", 0, true),
    c("active", "Active / in use", 0, true, "Open, occupied, operating."),
    c("restored", "Restored", 0, true, "Rehabilitated after decline."),
    c("repurposed", "Repurposed", 0, true, "In use for something other than its original purpose."),
    c("declining", "Declining", 1, true, "Partially occupied, deferred maintenance."),
    c("closed", "Closed", 2, true, "Operations ended; structure intact and secured."),
    c("vacant", "Vacant", 2, true, "Unoccupied."),
    c("abandoned", "Abandoned", 3, true, "Unsecured, unmaintained, open to the elements."),
    c("fire_damaged", "Fire damaged", 4, true),
    c("ruin", "Ruin", 4, true, "Roof or major structure failed."),
    c("demolished", "Demolished", 5, false, "Gone. Lifespan should end here too."),
    c("empty_lot", "Empty lot", 5, false, "Site cleared and not rebuilt."),
    c("vacated", "Vacated (street)", 5, false, "Street right-of-way closed or removed."),
  ],
  link_types: [
    l("occupies", "occupies", "occupied by", ["organization", "person"], ["building", "site", "parcel", "space"]),
    l("resides_at", "lived at", "residence of", ["person"], ["building", "parcel", "space"]),
    l("owns", "owns", "owned by", ["person", "organization"], ["building", "site", "parcel", "organization", "space"]),
    l("located_on", "is on", "has frontage for", ["building", "site", "parcel"], ["street"]),
    l("located_in", "is in", "contains", null, ["district", "site", "parcel"]),
    l("part_of", "is part of", "includes", null, null),
    l("intersects", "crosses", "crosses", ["street", "infrastructure"], ["street", "infrastructure"]),
    l("designed_by", "was designed by", "designed", ["building", "site", "street", "district"], ["person", "organization"]),
    l("built_by", "was built by", "built", ["building", "site", "street", "infrastructure"], ["person", "organization"]),
    l("replaced", "replaced", "was replaced by", null, null),
    l("named_after", "is named after", "namesake of", null, null),
    l("employed_by", "worked for", "employed", ["person"], ["organization"]),
    l("member_of", "was a member of", "had member", ["person", "organization"], ["organization"]),
    l("held_office", "held office in", "had officeholder", ["person"], ["organization"]),
    l("founded", "founded", "was founded by", ["person", "organization"], null),
    l("occurred_at", "happened at", "site of", ["event"], null),
    l("affected", "affected", "was affected by", ["event"], null),
    l("participant", "took part in", "involved", ["person", "organization"], ["event"]),
    l("depicts", "depicts", "depicted in", ["media"], null),
    l("mentions", "mentions", "mentioned in", ["media"], null),
  ],
  facts: [
    f("floor", "Floor", "number", null, ["space"]),
    f("unit_label", "Unit / suite", "text", null, ["space"]),
    f("architect", "Architect (name as recorded)", "text", null, ["building", "site"]),
    f("architectural_style", "Architectural style", "text", null, ["building"]),
    f("floors", "Floors", "number", null, ["building"]),
    f("area_sqft", "Floor area", "number", "sq ft", ["space", "building"]),
    f("height", "Height", "number", "ft", ["building", "infrastructure"]),
    f("material", "Primary material", "text", null, ["building", "infrastructure"]),
    f("construction_cost", "Construction cost", "number", "USD", ["building", "site", "infrastructure"]),
    f("capacity", "Capacity / seats", "number", null, ["building", "site"]),
    f("use", "Use", "text", null, ["building", "site", "parcel"]),
    f("owner_of_record", "Owner of record", "text", null, ["building", "site", "parcel"]),
    f("surface", "Surface", "text", null, ["street"]),
    f("lanes", "Lanes", "number", null, ["street"]),
    f("route_designation", "Route designation", "text", null, ["street", "infrastructure"]),
    f("population", "Population", "number", null, ["district"]),
    f("area", "Area", "number", "acres", ["district", "site", "parcel"]),
    f("parcel_number", "Parcel number", "text", null, ["parcel", "building"]),
    f("nrhp_ref", "NRHP reference #", "text", null, ["building", "site", "district"]),
    f("occupation", "Occupation", "text", null, ["person"]),
    f("industry", "Industry", "text", null, ["organization"]),
    f("employees", "Employees", "number", null, ["organization"]),
    f("casualties", "Casualties", "number", null, ["event"]),
    f("website", "Website", "url", null, null),
    f("wikidata", "Wikidata ID", "text", null, null),
  ],
  event_types: items([
    ["founding", "Founding"],
    ["construction", "Construction"],
    ["opening", "Opening"],
    ["renaming", "Renaming"],
    ["sale", "Sale / transfer"],
    ["closing", "Closing"],
    ["fire", "Fire"],
    ["collapse", "Collapse"],
    ["demolition", "Demolition"],
    ["disaster", "Disaster / storm"],
    ["labor", "Labor action"],
    ["protest", "Protest"],
    ["election", "Election"],
    ["crime", "Crime"],
    ["restoration", "Restoration"],
    ["redevelopment", "Redevelopment"],
    ["film", "Film / media shoot"],
    ["birth", "Birth"],
    ["other", "Other"],
  ]),
  article_statuses: items([
    ["stub", "Stub"],
    ["draft", "Draft"],
    ["needs_sources", "Needs sources"],
    ["needs_review", "Needs review"],
    ["disputed", "Disputed"],
    ["good", "Good"],
    ["featured", "Featured"],
  ]),
  district_types: items([
    ["city", "City"],
    ["historic_district", "Historic district"],
    ["neighborhood", "Neighborhood"],
    ["ward", "Ward"],
    ["subdivision", "Subdivision"],
  ]),
  banners: items([
    ["stub", "Stub"],
    ["unsourced", "Unsourced"],
    ["researched-by-agent", "Researched by an agent"],
  ]),
  tags: [],
  name_types: ["official", "common", "historic", "alternate", "nickname", "misspelling"],
  source_kinds: ["book", "newspaper", "periodical", "website", "archive", "map", "photograph", "public_record", "oral_history", "directory", "film", "other"],
  confidences: ["confirmed", "probable", "approximate", "speculative", "disputed"],
  shape_roles: ["shape", "footprint", "centerline", "point", "boundary", "viewpoint"],
};

type Json = Record<string, any>;
const list = (v: unknown): Json[] => (Array.isArray(v) ? (v as Json[]) : []);

/** A Decaynet site's GET /api/vocabulary, as a Vocabulary. Missing tables fall back to the built-in ones. */
export function fromDecaynet(raw: unknown, origin: string): Vocabulary {
  const v = (raw && typeof raw === "object" ? raw : {}) as Json;
  const d = DEFAULT_VOCABULARY;
  const or = <T>(xs: T[], fallback: T[]) => (xs.length ? xs : fallback);
  const decayOf = new Map(d.conditions.map((x) => [x.id, x.decay]));
  return {
    origin,
    fetched: Date.now(),
    kinds: or(
      list(v.kinds).map((x): VocabKind => {
        const verbs = KIND_VERBS[String(x.id)];
        return { id: String(x.id), label: String(x.label ?? x.id), geometry: x.geometry_hint ?? undefined, start: verbs?.[0], end: verbs?.[1] };
      }),
      d.kinds,
    ),
    conditions: or(
      list(v.conditions).map((x): VocabCondition => ({ id: String(x.id), label: String(x.label ?? x.id), extant: x.is_extant !== false, decay: decayOf.get(String(x.id)), description: x.description ?? undefined })),
      d.conditions,
    ),
    link_types: or(
      list(v.link_types).map((x): VocabLinkType => ({ id: String(x.id), label: String(x.label ?? x.id), inverse_label: x.inverse_label ?? undefined, subject_kinds: x.subject_kinds ?? null, object_kinds: x.object_kinds ?? null })),
      d.link_types,
    ),
    facts: or(
      list(v.facts).map((x): VocabFact => ({ id: String(x.id), label: String(x.label ?? x.id), value_type: String(x.value_type ?? "text"), unit: x.unit ?? null, applies_to: x.applies_to ?? null })),
      d.facts,
    ),
    event_types: or(list(v.event_types).map((x) => ({ id: String(x.id), label: String(x.label ?? x.id) })), d.event_types),
    article_statuses: or(list(v.article_statuses).map((x) => ({ id: String(x.id), label: String(x.label ?? x.id) })), d.article_statuses),
    district_types: or(list(v.district_types).map((x) => ({ id: String(x.id), label: String(x.label ?? x.id) })), d.district_types),
    banners: or(list(v.banners).map((x) => ({ id: String(x.id), label: String(x.label ?? x.id) })), d.banners),
    tags: list(v.tags).map((x) => ({ slug: String(x.slug), label: String(x.label ?? x.slug), facet: x.facet ?? undefined })),
    name_types: Array.isArray(v.name_types) && v.name_types.length ? v.name_types.map(String) : d.name_types,
    source_kinds: Array.isArray(v.source_kinds) && v.source_kinds.length ? v.source_kinds.map(String) : d.source_kinds,
    confidences: Array.isArray(v.confidences) && v.confidences.length ? v.confidences.map(String) : d.confidences,
    shape_roles: Array.isArray(v.shape_roles) && v.shape_roles.length ? v.shape_roles.map(String) : d.shape_roles,
  };
}

/** Loose comparison the way Decaynet matches labels: case, spaces, -, _ don't matter. */
export const normId = (s: unknown) =>
  String(s ?? "")
    .toLowerCase()
    .replace(/[\s_-]+/g, " ")
    .trim();

/**
 * Find an entry by id or label. `exact` is true when the id itself was used
 * (Decaynet accepts labels too, but ids survive a relabelling).
 */
export function lookup<T extends { id: string; label: string; inverse_label?: string }>(entries: T[], value: unknown): { entry: T; exact: boolean } | null {
  const raw = String(value ?? "").trim();
  if (!raw) return null;
  const exact = entries.find((e) => e.id === raw);
  if (exact) return { entry: exact, exact: true };
  const n = normId(raw);
  const loose = entries.find((e) => normId(e.id) === n || normId(e.label) === n || (e.inverse_label && normId(e.inverse_label) === n));
  return loose ? { entry: loose, exact: false } : null;
}

export function kindVerbs(v: Vocabulary, kind: string | undefined): [string, string] {
  const kd = v.kinds.find((x) => x.id === kind);
  const fb = KIND_VERBS[kind ?? ""] ?? ["From", "Until"];
  return [kd?.start ?? fb[0], kd?.end ?? fb[1]];
}

/** A compact markdown description, for agents (decay_vocabulary). */
export function describeVocabulary(v: Vocabulary): string {
  const ids = (xs: { id: string }[]) => xs.map((x) => `\`${x.id}\``).join(", ");
  return [
    `# Decaynet vocabulary (${v.origin})`,
    "Use the ids below (labels are accepted by the importer, but ids survive a site relabelling). Anything else is reported and skipped, never invented.",
    `## Page kinds (\`kind\`)\n\n${v.kinds.map((x) => `- \`${x.id}\` (${x.label}): from = ${x.start ?? "from"}, until = ${x.end ?? "until"}`).join("\n")}`,
    `## Conditions (\`conditions[].status\`)\n\n${v.conditions.map((x) => `- \`${x.id}\` (${x.label})${x.extant ? "" : " — not extant: the subject is gone from then on"}${x.description ? `: ${x.description}` : ""}`).join("\n")}`,
    `## Link types (\`links[].predicate\`)\n\n${v.link_types
      .map((x) => `- \`${x.id}\` "${x.label}" (reverse "${x.inverse_label ?? ""}"): ${x.subject_kinds?.join("/") ?? "any"} → ${x.object_kinds?.join("/") ?? "any"}`)
      .join("\n")}`,
    `## Facts (\`facts[].key\`)\n\n${v.facts.map((x) => `- \`${x.id}\` (${x.label}): ${x.value_type}${x.unit ? `, in ${x.unit} (don't repeat the unit in the value)` : ""}${x.applies_to ? `; for ${x.applies_to.join(", ")}` : ""}`).join("\n")}`,
    `## Event types (\`event_type\`, event pages only)\n\n${ids(v.event_types)}`,
    `## Article statuses (\`article.status\`)\n\n${ids(v.article_statuses)}`,
    `## Name types (\`names[].type\`)\n\n${v.name_types.map((x) => `\`${x}\``).join(", ")}`,
    `## Source kinds (\`sources[].kind\`)\n\n${v.source_kinds.map((x) => `\`${x}\``).join(", ")}`,
    `## Confidence\n\n${v.confidences.map((x) => `\`${x}\``).join(", ")}`,
    `## Banners\n\n${ids(v.banners)}`,
    v.tags.length ? `## Tags\n\n${v.tags.map((t) => `\`${t.slug}\`${t.facet ? ` (${t.facet})` : ""}`).join(", ")}` : "## Tags\n\nThe site's tag list wasn't loaded; tags are not checked.",
    `## District types (\`district_type\`)\n\n${ids(v.district_types)}`,
    `## Shape roles (\`shapes[].role\`)\n\n${v.shape_roles.map((x) => `\`${x}\``).join(", ")}`,
  ].join("\n\n");
}
