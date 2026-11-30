# Research rules for Decaynet articles

Written from mistakes research agents actually made. Each rule is a failure
that happened.

## Verify the subject before writing

- A name in a brief or a queue is a **lead, not a fact**, whatever the subject.
- **A place:** search the exact name with the address and the city; check the
  map (PLACE.md, the site's pages nearby), the county parcel record, and a
  historic map. Is it still there? What was on the site, and when?
- **A person or an organization:** names recur. Pin down which one by dates,
  addresses and relatives (directories, censuses, obituaries, filings) before
  writing, and never merge two on a name alone.
- **An event:** take the date and place from the earliest reliable reports;
  later retellings drift.
- Search the source library (`decay_sources`) first: earlier articles may have
  read exactly what you need.
- If the name is wrong, correct the subject and say so in the article and your
  summary. ("Broadway Shopping Mall" turned out to be 737 Broadway, the 1923
  Kresge store, not a building from before 1908.)
- **A building named after its tenant is still a building.** The business is
  an `occupies` link (and its own `organization` page if it needs one). Only
  make the page an organization when the subject really is the business.
- Reconcile the address. If a page is at 632 Broadway and a source says
  "between 5th and 6th", note the discrepancy instead of repeating one.
  Streets get renumbered: "1110 Eleventh Ave" in 1910 and "1661 W. 11th Ave" in
  1930 may be the same lot.

## Dates

- **Dates in a queue or on a footprint are mapping metadata, not history.**
  `from: 2025` usually means "traced in 2025". A 1915 building is `from: "1915"`.
- `until: 1908` may mean "not visible in the 1908 aerial", not "demolished in
  1908". Never use an absence from an aerial as a demolition date.
- **A listing's retrieval date is not a closure date.** "Permanently closed,
  data as of 2026" doesn't mean it closed in 2026. If the closure date isn't
  documented, say so.
- Don't invent a precise year from a fuzzy one: `1940s` with
  `confidence: "approximate"` beats a false exact date.
- Watch the verbs: a `building` with `until: 1932` reads "Demolished 1932". If
  the bank closed in 1932 but the building stood until 2020, the page is the
  building and its `until` is 2020.

## Status and names are timelines

- `conditions` are chronological, non-overlapping periods that end at the
  subject's real fate. A demolished building must end (`demolished` or
  `empty_lot`, and the page's `until` agrees); a standing one must not.
- Don't use `active` for a building whose tenant closed if the building is
  empty (`vacant`); don't use `closed` for a building that is still in use.
- "Inside the clearance zone" is not "demolished". Say what is documented and
  what is approximate.
- An empty `names` list is usually a failure: record the official name and
  every former, common, historic or variant name, with dates.

## Sources

- At least **two independent publishers** for the key claims. A Facebook post
  and a Google listing are not independent enough for a contested date.
- Record what each source actually proves in its `notes`. Don't list a source
  you didn't use; don't cite the queue or the brief itself.
- A negative result is a result: cite the index, volume or search that proves
  a directory entry or a map sheet is absent.
- Use an archive (Wayback Machine, archive.today) for dead links, and cite the
  record page, not a search-results or image-CDN URL.

## Writing

- Lead with the subject, the address and the one thing that makes it notable.
  Sections that fit: opening or construction, the building or business, the
  people, decline, what's there now, a note on the evidence.
- Every factual sentence gets a `[cite:key]`. State uncertainty plainly: "the
  exact year is not documented", "the building stands but its current use is
  not documented".
- Prefer a shorter sourced article to a longer padded one. No bullet lists in
  place of prose.
- End with the current condition, in the vocabulary's terms.

## Images

- Photographs of the subject only (exterior, interior, storefront, postcards).
  **No maps, locators, plats or aerials** in `images.md`; a historic map is a
  source, not an illustration. No photograph is better than a map.
- When the building survives, aim for an old view and a current one.
- Link, never download. The Source URL is the record page; the description has
  the catalog number, the credit and the rights.
