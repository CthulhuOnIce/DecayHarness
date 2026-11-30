# Writing by kind

Every kind of page has its own questions, its own lifespan verbs and its own
links. The sections below are given to agents for the kinds their article is
about.

## building
The structure, not its tenants. Lifespan: **Built** / **Demolished**.
- Verify the name against the address and the footprint: a building named
  after a tenant is still the building; the business `occupies` it.
- Conditions are the structure's own life: active, vacant, abandoned,
  fire_damaged, demolished or empty_lot, ending at its real fate.
- Facts: `floors`, `height`, `area_sqft`, `material`, `architect`,
  `architectural_style`, `construction_cost`, `capacity`, `use`,
  `parcel_number`, `owner_of_record`, `nrhp_ref`.
- Links: `located_on` its street, `located_in` its district, `designed_by`,
  `built_by`, `replaced`; tenants come in as `occupies` (`direction: "in"`).

## site
A place that isn't a building: a park, a lot, a cemetery, a beach, a
landmark. Lifespan: **Established** / **Closed**. Facts: `area` (acres),
`use`, `owner_of_record`, `capacity`. Links: `located_on`, `located_in`.

## space
A storefront, suite, floor or hall inside a building. Lifespan: **Created** /
**Removed**. Link it `part_of` its building; tenants `occupies` it. Facts:
`floor`, `unit_label`, `area_sqft`.

## parcel
A tax lot. Lifespan: **Platted** / **Replatted**. Facts: `parcel_number`,
`owner_of_record`, `area`, `use`. Cite the assessor record; never invent a
parcel number.

## street
Lifespan: **Laid out** / **Vacated** (condition `vacated` when the
right-of-way is closed). Record former names in `names` with dates (streets
are renamed and renumbered). Facts: `surface`, `lanes`, `route_designation`.
Links: `intersects` other streets.

## district
A neighbourhood, ward, subdivision, plat or historic district. Lifespan:
**Established** / **Dissolved**; `district_type` says which. Facts:
`population` (with the census year as `in`), `area`, `nrhp_ref`.

## infrastructure
Rail lines, bridges, highways, canals, utilities. Lifespan: **Built** /
**Removed**. Facts: `route_designation`, `height`, `material`,
`construction_cost`. Links: `intersects`, `built_by`.

## water
Lakes, rivers, lagoons, wetlands. Lifespan: **Formed** / **Filled**. Say how
the shoreline or channel changed, and when, with sources.

## landform
Dunes, landfill, slag fields, ridges: the ground itself. Lifespan:
**Formed** / **Removed**.

## organization
A business, church, school, agency, club or union: the body, not its
building. Lifespan: **Founded** / **Dissolved**.
- Which organization? Names are reused: check the founding date and the
  addresses against directories before merging two into one page.
- `names` carry the renamings and mergers, with dates.
- Conditions only when the body itself changed (active, closed); an
  organization has no footprint, so the map comes from the places it
  occupied.
- Facts: `industry`, `employees` (with the year as `in`), `website`.
- Links: `occupies` each place it used, with dates (that's its address
  history); `founded` by, `owns`, `member_of`, `part_of` a parent body;
  people `employed_by` or `held_office` in it (`direction: "in"`).

## person
Someone connected to the region. Lifespan: **Born** / **Died**.
- Which person? The same name recurs across generations: pin them down by
  dates, addresses and relatives before writing. Never merge two people on
  a name alone.
- Write from public records and published sources; don't publish private
  details of living people beyond what's on the public record and relevant.
- Facts: `occupation` (with dates).
- Links: `resides_at` addresses (from directories and censuses, with years),
  `employed_by`, `member_of`, `held_office` (with `qualifiers.office`),
  `founded`, `participant` in events, `named_after` (`direction: "in"`) for
  what was named after them.

## event
Something that happened: a fire, a demolition, a strike, an opening, an
election, a crime. Lifespan: **Began** / **Ended**; an `event_type` is
required.
- When exactly, from the earliest reliable report; where (`occurred_at` the
  place); what it changed (`affected` the places, organizations or people).
- Facts: `casualties` (deaths and injuries, sourced).
- People and organizations take part with `participant` (`direction: "in"`).
- Report what sources say happened, attributing disputed or unproven claims
  (a cause "under investigation" stays so until a source says otherwise).

## media
A photograph, postcard, map, document, film or recording. Lifespan:
**Captured** / **Lost**: when it was made, not when it was found.
- `depicts` what it shows, dated to the period shown; `mentions` what it
  refers to.
- Record the collection, catalog number, creator and rights in the source
  and the prose.
