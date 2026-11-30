# Writing a Decaynet page bundle

The article lives in `bundle.json` in this folder: a Decaynet **page bundle**.
Decaynet imports it as it is (Import › Pages, or `POST /api/import`), so it has
to be valid JSON in this shape. The site's ids are in `VOCABULARY.md`.

```json
{
  "decaynet_bundle": 1,
  "sources": [
    { "key": "polk-1925", "title": "Polk's Gary City Directory, 1925", "kind": "directory",
      "published": "1925", "url": "https://…", "notes": "p. 214: Palace Theater, 791 Broadway" }
  ],
  "pages": [{
    "name": "Palace Theater", "kind": "building", "from": "1925", "until": "1990s",
    "summary": "Movie palace on Broadway, opened in 1925, abandoned after 1972.",
    "article": { "body": "The **Palace Theater** opened on [[broadway]] in 1925.[cite:polk-1925]\n\n## Decline\n\n…", "status": "draft" },
    "names": [{ "name": "Palace Theatre", "type": "historic", "from": "1925", "until": "1950s", "source": "polk-1925" }],
    "conditions": [
      { "status": "active", "from": "1925", "until": "1972", "source": "polk-1925" },
      { "status": "abandoned", "from": "1980s", "confidence": "approximate" }
    ],
    "facts": [{ "key": "capacity", "value": 2000, "source": "polk-1925" }],
    "addresses": [{ "raw": "791 Broadway", "from": "1925", "source": "polk-1925" }],
    "links": [
      { "predicate": "located_on", "target": "Broadway" },
      { "predicate": "designed_by", "target": "Rapp and Rapp", "target_kind": "organization" }
    ],
    "tags": ["movie-theater"],
    "banners": ["researched-by-agent"]
  }]
}
```

## The page

- `name`: what a reader calls it now. `kind`: a page-kind id (decides the map
  geometry and how the lifespan reads: a `building`'s `from`/`until` read
  *Built* / *Demolished*, an `organization`'s *Founded* / *Dissolved*).
- `from` / `until`: the subject's lifespan, as historical dates. Never a date a
  shape was traced or a listing was read.
- `summary`: one line. `article`: markdown, `{ "body", "status" }`; machine
  research is `status: "draft"`.
- `event_type` for an event page; `district_type` for a district.
- `id` / `slug`: only for a page that already exists on the site. Keep them
  exactly as given.

## Facts are dated and cited

Every entry of `names`, `conditions`, `facts`, `addresses`, `links`, `shapes`
and `tags` can carry `from`, `until` (or `in` for one year, like a directory
listing), `confidence` (`confirmed`, `probable`, `approximate`, `speculative`,
`disputed`), `source` (a source's `key`), `source_detail` (`p. 214`) and `note`.

- Dates as people write them: `1926`, `1926-05`, `1926-05-12`, `May 1926`,
  `1920s`, `19th century`, `c. 1926` (approximate). Don't invent a precise year
  from a fuzzy one: a documented bound (`1940s`) with `confidence: "approximate"`
  is better than a false exact date.
- `conditions` are a status timeline: chronological, not overlapping, and they
  end at the subject's real fate. Something that still stands never carries
  `demolished` or `empty_lot`; something that is gone ends there, and its page
  `until` agrees.
- `names`: `official`, `common`, `historic`, `alternate`, `nickname`,
  `misspelling`, with dates where documented.
- `facts`: only the site's fact keys. Numbers are bare (`"floors": 3`; the unit
  is fixed by the key). A phone number, a postcard date, a former tenant or a map
  sheet is not a fact: put it in the prose, `names`, `conditions` or `links`.
- `links`: a link-type id and the other page by the name a reader would use
  (or its slug). `"direction": "in"` makes the other page the subject. Give
  `target_kind` when the other page may not exist yet.
- `shapes`: GeoJSON in longitude, latitude. Keep a given footprint's
  coordinates exactly.

## Sources and citations

- Each source once in `sources`, with a short `key`, a `title`, a `kind`
  (`book`, `newspaper`, `periodical`, `website`, `archive`, `map`,
  `photograph`, `public_record`, `oral_history`, `directory`, `film`, `other`),
  and what you have of `author`, `publisher`, `published`, `url`,
  `archive_url`, `repository`, `call_number`. Use `notes` to say what the source
  actually proves.
- In the article, `[cite:key]` (or `[cite:key|p. 42]`) after every factual
  sentence. Every citation must match a source's key; every source should be
  cited somewhere.
- `[[slug]]` or `[[slug|text]]` links another page; `## Heading` builds the
  page's contents box; `{{stub}}` on its own line places a banner.

## Other pages

A link can name a page that doesn't exist yet: with its kind known, Decaynet
makes it. To give it more than a name (an occupant's own history, say), add it
as another entry in `pages`. The subject is always the first page.

## Images

Images go in `images.md`, not in the bundle: one `## Image N` per photograph,
one remote `![alt](https://…)` embed, then `**Source URL**` (the record page,
not the image file), `**Taken Date**` and `**Description**` (what it shows,
catalog number, credit and rights). Never download images. Photographs of the
subject only, never maps or locator graphics.
