# Decaynet NWI: the four research passes

For Northwest Indiana pages (Gary, Hammond, East Chicago, Whiting, Michigan
City and Lake / LaPorte counties). A site page is **not researched** until all
four passes are recorded in the bundle's `sources`, even when a pass finds
nothing (cite the index, volume or search that proves the gap).

| Pass | Read | Record as |
|---|---|---|
| Sanborn | the volume and sheet covering the address, for the years that matter | `sources[].kind: "map"`, cited in the prose |
| Internet | exact name and every address variant: newspapers, nominations, assessor, current imagery, archives, obituaries, filings | 2+ independent domains (`website`, `newspaper`, `periodical`, `archive`, `book`) |
| City directories | annual and reverse directories, consecutive years | `sources[].kind: "directory"`, cited in the prose |
| Parcel record | the county assessor / GIS parcel layer | `sources[].kind: "public_record"`, parcel number in the title |

## Sanborn

Gary has several volumes and editions; the sheet number changes between them.
Read the footprint, label, height, material, use, adjoining uses and later
pasted slips. Record the volume year, sheet number and repository URL
(Library of Congress, Indiana State Library, a university map collection).
Sanborn sheets are evidence, never page images. `decay_lookup` with source
`sanborn` lists the Library of Congress's atlases of the town (Gary: 1907 to
1951) with links to each street index; with `sheet` it links that sheet in
every edition. Editions marked "not scanned" exist only as catalogue records
there: try the Indiana State Library.

## City directories

Record the year, the exact entry at the address and the occupant. The year a
name first appears brackets an opening; the year it disappears or changes
brackets a move, sale or closure. Account for renumbering between editions.
Cite at least one directory year in the prose.

## Parcel record

Lake County's parcel layer, LaPorte County's, or the county property-tax
portal. Record the parcel number, owner of record, situs address, acreage,
class, assessed value, assessor's year built, exemptions and last sale.

- `facts`: `parcel_number`, `owner_of_record`, `area` (acres) where stable;
  `use` only when the class matches the subject. Assessed values, exemptions
  and sale dates go in the prose (there are no such fact keys).
- A parcel record is not the building record: the assessor's year built can lag
  or lead the building. Cite it as the county's value and reconcile it with the
  Sanborn and directory dates.
- Don't stretch a parcel to fit a footprint, and never invent a parcel number:
  if there's no exact match, cite the search URL and the nearest parcel and say
  the match is unconfirmed.

## The rewrite contract

- Keep the page's `id`, `slug` and footprint geometry exactly. You may correct
  a shape's `from`/`until` and remove a "placeholder" note, never its
  coordinates. Keep the existing links (`depicts` included).
- `site` is `"Decaynet NWI"`; `article.status` is `draft`; the page carries the
  `researched-by-agent` banner.
- 400+ words of cited prose; the Sanborn sheet, a directory year and the parcel
  record (or its documented no-match) are each cited in the prose.

## Good sources

LOC Carol M. Highsmith photographs (abandonment exteriors), Indiana Album
postcards, NPS nomination forms and photographs, Wikimedia Commons, the
Calumet Regional Archives, the Gary Post-Tribune and Times of Northwest
Indiana, the Indiana State Library's Sanborn collection, city survey
photographs.
