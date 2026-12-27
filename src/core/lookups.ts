/**
 * The sources DecayHarness can look things up in without an agent: what each
 * one is, what it needs (a place, words to search, or either) and which key it
 * takes. Browser-safe, so the pipeline editor and Settings › Sources list the
 * same sources the server runs (src/engine/sources).
 */

export type LookupNeed = "place" | "text";

export interface SourceInfo {
  id: string;
  title: string;
  description: string;
  /** What a lookup needs: a place (the subject's footprint, or lat/lon), words (q), or either. */
  needs: LookupNeed[];
  /** A key the user enters in Settings › Sources. */
  key?: SourceKey;
  /** Other settings it needs besides the key (a search engine ID). */
  alsoNeeds?: SourceKey[];
  /** What may be done with what it returns. */
  license: string;
  /** Arguments it understands, beyond the common ones (q, lat, lon, radius, from, to, limit). */
  params?: Record<string, string>;
  /** What it needs, when `needs` doesn't say it well ("a town"). */
  needsLabel?: string;
  /** Where it has anything: "Indiana", "Lake County, Indiana", or the whole world when absent. */
  coverage?: string;
  /** Whether what it finds can be cited as a source (a geocoder's matches can't). */
  citable?: boolean;
}

export const SOURCE_KEY_NAMES = ["google", "flickr", "dpla"] as const;
export type SourceKey = (typeof SOURCE_KEY_NAMES)[number];

export const SOURCE_KEYS: Record<SourceKey, { title: string; help: string }> = {
  google: { title: "Google Maps Platform API key", help: "With the Street View Static API enabled. Only the free metadata lookup is used." },
  flickr: { title: "Flickr API key", help: "A free non-commercial key from flickr.com/services/apps/create." },
  dpla: { title: "DPLA API key", help: "Free: request one at pro.dp.la/developers (it's emailed to you). Searches Indiana Memory and the other state hubs." },
};

/** The arguments every source understands. */
export const COMMON_PARAMS: Record<string, string> = {
  q: "Words to search for (default: the subject's name)",
  lat: "Latitude (default: the subject's place)",
  lon: "Longitude (default: the subject's place)",
  radius: "Metres around the place (default depends on the source)",
  from: "Earliest year",
  to: "Latest year",
  limit: "Most results (default 8)",
};

export const SOURCE_CATALOG: SourceInfo[] = [
  {
    id: "indiana_aerials",
    title: "Indiana aerial photos (IndianaMap)",
    description:
      "Every year of the state's orthophotography that covers the place (1998, then 2005 onward; the Lake Michigan rim yearly 2012–2020; 1970s where flown), each cropped to the footprint. A dated series shows when a building stood, and when it was gone. In Lake County, the county's own flights too (1978, 1980, 1998, 2013, 2018, 2022, 2023). Plus your own aerials (Library › Your maps) that show the place.",
    needs: ["place"],
    license: "Public (State of Indiana, IndianaMap). The crops can go in images.md.",
    coverage: "Indiana",
    params: { pad: "Metres of margin around the footprint (default 60)" },
  },
  {
    id: "naip",
    title: "NAIP aerial photos (USDA)",
    description: "USDA National Agriculture Imagery Program photos of the place, one per flight (about every two years since 2010), cropped to the footprint. Lower resolution than IndianaMap (60 cm–1 m).",
    needs: ["place"],
    license: "Public domain (USDA). The crops can go in images.md.",
    coverage: "United States",
    params: { pad: "Metres of margin around the footprint (default 80)" },
  },
  {
    id: "streetview",
    title: "Google Street View (dates)",
    description: "The Street View capture nearest the place: its date and a link that opens it facing the subject. Older captures are visible through the link but aren't listed.",
    needs: ["place"],
    key: "google",
    license: "Link and cite only: Google's terms don't allow storing or republishing the images.",
  },
  {
    id: "commons",
    title: "Wikimedia Commons photos",
    description: "Photos taken near the place (or matching the words), with the date taken, author and licence.",
    needs: ["place", "text"],
    license: "Free licences (CC, public domain), each stated. Usable in images.md with attribution.",
  },
  {
    id: "flickr",
    title: "Flickr photos (free licences)",
    description: "Photos near the place (or matching the words) under Creative Commons or public-domain licences, with the date taken and author.",
    needs: ["place", "text"],
    key: "flickr",
    license: "Creative Commons or public domain, each stated. Usable in images.md with attribution.",
  },
  {
    id: "sanborn",
    title: "Sanborn fire insurance maps (Library of Congress)",
    description:
      "The Sanborn atlases of the subject's town in the Library of Congress (Gary: 13 editions, 1907–1951), each with its volume, sheet count and links to its street index (which gives the sheet for an address). Give `sheet` (from the index) to get that sheet in every edition. " +
      "With a place: the sheets of your own Sanborn books (Workbench exports, in Library › Your maps) that show it, cropped there, first.",
    needs: ["text", "place"],
    needsLabel: "a town: `city` (and `state`), an address with its town, or Settings' region",
    license: "Public domain (Library of Congress, Geography and Map Division). Cite the edition, volume and sheet: sheets are evidence, not page images.",
    coverage: "United States towns the Library of Congress holds",
    params: { city: "Town (default: from the address, or Settings › Sources › where the subjects are)", state: "State (e.g. Indiana)", sheet: "A sheet number from the index, to link that sheet in every edition" },
  },
  {
    id: "loc",
    title: "Library of Congress (photos, maps, HABS drawings, manuscripts)",
    description:
      "The Library of Congress catalogue beyond newspapers: photographs and prints, maps, the Historic American Buildings Survey (measured drawings, photos and histories of buildings), manuscripts and books, with dates and images.",
    needs: ["text"],
    license: "Each item states its rights; much is public domain.",
    params: { format: "photo, map, habs, manuscript, book or film (default: any)", state: "Only items about this state" },
  },
  {
    id: "loc_newspapers",
    title: "Newspapers (Library of Congress, Chronicling America)",
    description: "Digitised newspaper pages matching the words, with the paper, the date and the OCR text around the match. Slow (15–40 s).",
    needs: ["text"],
    license: "Public domain scans; cite the paper and date.",
    params: { state: "Only papers from this state (e.g. indiana)" },
  },
  {
    id: "internet_archive",
    title: "Internet Archive",
    description: "Books, directories, reports and films whose catalogue record matches the words (not their full text).",
    needs: ["text"],
    license: "Varies by item; cite the item.",
    params: { mediatype: "texts, movies, image… (default: any)" },
  },
  {
    id: "wikipedia",
    title: "Wikipedia",
    description: "Articles matching the words, or about places near the place, with their opening paragraphs.",
    needs: ["place", "text"],
    license: "CC BY-SA. A lead to sources, not a source to rest a claim on.",
  },
  {
    id: "wikidata",
    title: "Wikidata",
    description: "Structured facts for items matching the words: what it is, inception, opening, closure, demolition, address, architect, coordinates.",
    needs: ["text"],
    license: "CC0.",
  },
  {
    id: "shaard",
    title: "Indiana historic structures survey (SHAARD)",
    description: "Sites in the Indiana Historic Sites and Structures Survey near the place (or matching the name): the historic name, the survey number and its rating, including Demolished.",
    needs: ["place", "text"],
    license: "Public record (Indiana DNR, Division of Historic Preservation and Archaeology).",
    coverage: "Indiana",
  },
  {
    id: "gary_heritage_survey",
    title: "Gary Black Heritage survey (Indiana Landmarks)",
    description:
      "Indiana Landmarks' Black Heritage Preservation Program survey of Gary: historic and current names, construction and demolition dates, architectural description and a historical summary with its sources.",
    needs: ["place", "text"],
    license: "Public survey results (Indiana Landmarks, BHPP); cite the survey.",
    coverage: "Gary, Indiana",
  },
  {
    id: "lake_county_parcels",
    title: "Lake County assessor parcels",
    description: "The parcel at the place: its number, address, property class, legal description (with the original subdivision and block), tax district and links to the assessor and recorder. Owners are left out unless asked for.",
    needs: ["place"],
    license: "Public record (Lake County, Indiana).",
    coverage: "Lake County, Indiana",
    params: { owners: "true to include the deeded owner" },
  },
  {
    id: "allmaps",
    title: "Georeferenced historic maps (Allmaps)",
    description:
      "Historic maps that libraries have georeferenced on Allmaps (city plats, Sanborn sheets, county and regional maps) covering the place, the most detailed first, each with its title, date, holding library and a crop of the map around the place.",
    needs: ["place"],
    license: "Each map's holder states its rights (most are public domain). Cite the map; the crop shows where.",
    params: { max_area: "Leave out maps covering more than this many km² (default 2500)", radius: "Metres around the place in the crop (default 120)" },
  },
  {
    id: "usgs_topo",
    title: "USGS historical topographic maps",
    description:
      "Every edition of the USGS topographic quadrangles covering the place (1890s onward), each cropped around it: buildings as black squares, streets, rail lines, landmarks named on the map.",
    needs: ["place"],
    coverage: "United States",
    license: "Public domain (U.S. Government work).",
    params: { radius: "Metres around the place in the crop (default 400)", max_scale: "Leave out maps smaller in scale than 1:this (default 62500)" },
  },
  {
    id: "nrhp",
    title: "National Register of Historic Places",
    description:
      "Listings on the National Register near the place (or by name): the listed name, reference number and date, with NPGallery's record and the nomination, which holds the property's history, description and photographs.",
    needs: ["place", "text"],
    coverage: "United States",
    license: "Public domain (U.S. Government work).",
    params: { radius: "Metres around the place (default 1000)" },
  },
  {
    id: "dpla",
    title: "DPLA (Indiana Memory and the other state hubs)",
    description: "Digitized photographs, postcards, documents and books from libraries, archives and museums, through the Digital Public Library of America: Indiana Memory's collections among them.",
    needs: ["text"],
    key: "dpla",
    license: "Each item's holder states its rights.",
    params: { state: "Only items about this state, e.g. Indiana" },
  },
  {
    id: "hathitrust",
    title: "HathiTrust full text",
    description: "Full-text search of HathiTrust's digitized books: city directories, county histories, trade journals, government reports. Each result links to the volume.",
    needs: ["text"],
    license: "Each volume's rights are shown on it; public-domain volumes can be read in full.",
    params: {},
  },
  {
    id: "openhistoricalmap",
    title: "OpenHistoricalMap",
    description: "Features mapped around the place on OpenHistoricalMap with their dates: buildings that stood from and until a year, names and old names, addresses, streets.",
    needs: ["place"],
    license: "CC0. Volunteers' mapping: a lead, to check against records.",
    params: { radius: "Metres around the place (default 60)" },
  },
  {
    id: "indiana_parcel_history",
    title: "Indiana parcel history (statewide parcel layers, every year)",
    description:
      "The parcel at the place in every year of Indiana's statewide parcel boundaries (2013 onward, from the counties' annual data harvest): its address, parcel number and property class year by year, so an address change or a split shows.",
    needs: ["place"],
    license: "Public record (Indiana Geographic Information Office).",
    coverage: "Indiana",
  },
  {
    id: "hoosier_chronicles",
    title: "Hoosier State Chronicles (Indiana newspapers)",
    description: "The Indiana State Library's digitised Indiana newspapers: pages and articles matching the words, with the paper, the date and the text around the match.",
    needs: ["text"],
    license: "Mostly public domain scans; cite the paper and date.",
    coverage: "Indiana",
    params: { paper: "Only this paper (its Veridian code)" },
  },
  {
    id: "corpus",
    title: "Your files (CSV and text)",
    description:
      "Your own transcriptions and notes (city directories and census sheets as CSV, OCR and notes as text), searched for a person, a business or an address in every form it's printed: " +
      '"John A. Smith" finds "Smith Jno A", "600 Broadway" finds "600 Bway" and "404-18 W 5th av". A result cites the document the file was made from, with its page.',
    needs: ["text"],
    needsLabel: "words (q): a name, an address or words",
    license: "Yours. Cite the document each file transcribes (its sidecar says which), not the file.",
    params: {
      collection: "Only this collection (a folder of the corpus)",
      file: "Only this file (its id or path)",
      match: "person, business, address or text (default: guessed from q)",
      min_score: "Lowest match score kept, 0–1 (default 0.6)",
    },
  },
  {
    id: "geocode",
    title: "Address to coordinates (Indiana and US Census geocoders)",
    description:
      "Where an address is: Indiana's statewide geocoder for Indiana addresses (it knows Gary's addresses well), the US Census geocoder elsewhere or when Indiana's has nothing. Used to place a subject that has an address but no footprint.",
    needs: ["text"],
    license: "Public domain. Not a source to cite.",
    coverage: "United States",
    citable: false,
  },
];

export const sourceInfo = (id: string): SourceInfo | undefined => SOURCE_CATALOG.find((s) => s.id === id);

/** What agents and people call the sources, to their ids. */
const ALIASES: Record<string, string> = {
  aerial: "indiana_aerials",
  aerials: "indiana_aerials",
  aerial_photos: "indiana_aerials",
  aerial_photo: "indiana_aerials",
  orthophoto: "indiana_aerials",
  orthophotos: "indiana_aerials",
  indianamap: "indiana_aerials",
  satellite: "naip",
  usda: "naip",
  street_view: "streetview",
  google: "streetview",
  google_street_view: "streetview",
  photo: "commons",
  photos: "commons",
  photographs: "commons",
  images: "commons",
  wikimedia: "commons",
  wikimedia_commons: "commons",
  newspaper: "loc_newspapers",
  newspapers: "loc_newspapers",
  chronicling_america: "loc_newspapers",
  chroniclingamerica: "loc_newspapers",
  library_of_congress: "loc",
  habs: "loc",
  sanborn_maps: "sanborn",
  sanborns: "sanborn",
  fire_insurance_maps: "sanborn",
  insurance_maps: "sanborn",
  archive: "internet_archive",
  archive_org: "internet_archive",
  ia: "internet_archive",
  wiki: "wikipedia",
  survey: "shaard",
  historic_survey: "shaard",
  historic_structures: "shaard",
  ihsss: "shaard",
  heritage: "gary_heritage_survey",
  black_heritage: "gary_heritage_survey",
  indiana_landmarks: "gary_heritage_survey",
  parcel: "lake_county_parcels",
  parcels: "lake_county_parcels",
  assessor: "lake_county_parcels",
  property: "lake_county_parcels",
  address: "geocode",
  files: "corpus",
  allmaps: "allmaps",
  historic_maps: "allmaps",
  old_maps: "allmaps",
  georeferenced_maps: "allmaps",
  ohm: "openhistoricalmap",
  open_historical_map: "openhistoricalmap",
  parcel_history: "indiana_parcel_history",
  igio_parcels: "indiana_parcel_history",
  parcel_years: "indiana_parcel_history",
  hoosier: "hoosier_chronicles",
  hoosier_state_chronicles: "hoosier_chronicles",
  indiana_newspapers: "hoosier_chronicles",
  veridian: "hoosier_chronicles",
  my_files: "corpus",
  csv: "corpus",
  csvs: "corpus",
  transcriptions: "corpus",
  directory: "corpus",
  directories: "corpus",
  city_directory: "corpus",
  geocoder: "geocode",
  coordinates: "geocode",
};

/** A source id from what someone called it ("Aerial photos", "street view", "Sanborn"), or undefined. */
export function resolveSource(name: string): string | undefined {
  const n = String(name ?? "")
    .toLowerCase()
    .replace(/^decay_/, "")
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_|_$/g, "");
  if (!n) return undefined;
  if (sourceInfo(n)) return n;
  if (ALIASES[n]) return ALIASES[n];
  const singular = n.replace(/s$/, "");
  if (ALIASES[singular]) return ALIASES[singular];
  // A unique id that starts with it or contains it ("lake" → lake_county_parcels).
  const hits = SOURCE_CATALOG.filter((s) => s.id.startsWith(n) || s.id.includes(n));
  if (hits.length === 1) return hits[0]!.id;
  // A phrase: the first word pair or word that names a source ("aerial photos please", "the sanborn maps").
  const words = n.split("_");
  for (let i = 0; i < words.length; i++) {
    for (const w of [`${words[i]}_${words[i + 1] ?? ""}`, words[i]!]) {
      const id = sourceInfo(w)?.id ?? ALIASES[w] ?? ALIASES[w.replace(/s$/, "")];
      if (id) return id;
    }
  }
  return undefined;
}

/** The sources as a short list, for agents that need to know what to ask for. */
export function describeSources(list: SourceInfo[] = SOURCE_CATALOG): string {
  return list
    .map((s) => `- \`${s.id}\`: ${s.title}. Needs ${s.needsLabel ?? s.needs.map((x) => (x === "place" ? "a place" : "words (q)")).join(" or ")}${s.coverage ? `; ${s.coverage}` : ""}${s.key ? `; ${[s.key, ...(s.alsoNeeds ?? [])].map((k) => SOURCE_KEYS[k].title).join(" and ")} (Settings › Sources)` : ""}.${s.params ? ` Options: ${Object.keys(s.params).join(", ")}.` : ""}`)
    .join("\n");
}

/** A lookup stage's outcomes. */
export const LOOKUP_OUTCOMES = ["found", "empty", "error"] as const;
