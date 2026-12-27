# DecayHarness

Research and writing for **Decaynet**, a regional history wiki and time-machine
map. It has two halves:

- **Research.** Buildings, people and organizations are kept as **subjects**.
  DecayHarness searches your city directories, the newspapers, archives,
  surveys, parcel records, historic maps and aerials for every form of a
  subject's name and address, with no AI. Everything it finds stays with the
  subject, across runs. You mark results **relevant** (read first), **wrong
  match** (hidden for that subject from then on) or **used**.
- **Writing.** Pipelines turn a subject into a Decaynet page bundle
  (`bundle.json`) and its images (`images.md`), ready for Decaynet's
  **Import › Pages**. A pipeline can be a plain cited skeleton with no AI, or
  agents that plan, write and fact-check, on DecayHarness's own harness with
  your model provider. Agents start from what the research found.

Pipelines are graphs of steps (lookups, research, fills, agents, checks and
questions for you). Agents finish by calling tools, so outcomes are never
scraped from text, and every step can be followed and answered from a phone.

<p align="center">
  <img src="docs/screenshots/article.png" alt="A finished article, as Decaynet would show it" width="68%">
  <img src="docs/screenshots/phone-article.png" alt="The same article on a phone" width="27%">
</p>

- **Articles, not branches.** A run gets a folder with `bundle.json`,
  `images.md`, the bundle format (`FORMAT.md`) and the site's ids
  (`VOCABULARY.md`). Each writer submission becomes a **revision**, with what
  changed (sources added, words, conditions…). A bundle that isn't valid JSON
  is refused at submit.
- **Checks that know Decaynet.** A `check` stage validates the bundle the way
  Decaynet's importer reads it, against the site's vocabulary: kinds,
  conditions, link types (and which kinds they join), fact keys and units,
  dates, `[cite:key]` citations, condition timelines that end at the real fate,
  the source mix, a preserved id/slug/footprint for rewrites, and the images
  file. Findings go back to the writer like a failing test.
- **A live Decaynet site, read-only.** Point Settings at a site and its
  vocabulary replaces the built-in one; agents can search its pages
  (`decay_search`), read one (`decay_page`) and see what its map shows around a
  footprint in any year (`decay_nearby`); link targets are checked against it
  (with the slugs it has); runs can start from one of its pages. Nothing is
  ever written to it.
- **Any kind of subject.** Agents get the rules for the kinds their article is
  about (`guides/kinds.md`: which person or organization it really is, where
  an event happened, what a photograph depicts), and the checks know what each
  kind needs.
- **A source library.** Every source any article has cited, plus everything
  preloaded or read through the cache, is kept with its saved text and
  searchable (full text). Agents search it before the web (`decay_sources`),
  so nothing is researched twice; preload URLs, transcriptions or an export's
  sources, and hand a source pack to an article or a whole batch.
- **Sources DecayHarness queries itself.** Dated aerial photos of the
  footprint (IndianaMap and NAIP, every year flown), Street View dates,
  photographs (Wikimedia Commons, Flickr), Library of Congress newspapers,
  Sanborn atlases and the wider Library of Congress catalogue (photographs,
  HABS), the Internet Archive, Wikipedia, Wikidata, Indiana's historic structures
  survey, Indiana Landmarks' Gary Black Heritage survey, Lake County's
  assessor parcels, USGS topographic maps, the National Register, DPLA
  (Indiana Memory) and HathiTrust's full text, each through its own API. A **lookup stage** runs one
  with no agent, so research can range from fully agentic to fully
  procedural with the AI only writing; agents use the same sources with
  `decay_lookup` instead of fighting websites. Results go into the
  article's `DOSSIER.md`, the conversation and the library.
- **Articles without any AI.** A lookup that `save`s writes what it found
  about the subject straight into the page (dates, names, addresses,
  conditions, facts, cited to the record; photographs into `images.md`); a
  command's output can be saved as a fact; a **fill** stage sets fields and
  rows from templates and links the streets and district from the map; a
  **compose** stage writes a plain, cited skeleton article from the page's
  details. The bundled *Skeleton* pipeline does all of it with
  `--backend none`: no OpenCode, no model, no cost.
- **A shared cache.** Every request to the Decaynet site and every page read
  with `decay_fetch` is kept on disk and shared by all runs, with freshness
  per kind, stats, and clearing (all, a kind, expired, older than, by URL).
- **An MCP server.** DecayHarness itself is an MCP server (`/mcp`, or
  `decayharness mcp` over stdio): Claude or any agent can start articles and
  batches, follow them, answer their questions, export, search and preload the
  library, and manage the cache.
- **The subject on the map.** When a run starts, DecayHarness places the
  subject (its footprint, its geocoded address, or for an event, a business
  or a person the place it links to: `occurred_at`, `occupies`,
  `resides_at`…) and asks the site what was
  around it today and in the subject's own years: the streets it fronts, the
  district it's in, the neighbours with their condition and tenant, and any
  page that already covers the spot. Agents get this as `PLACE.md`, so a vague
  stub has something to work from; the article view draws it.
- **Workflow styles.** A **batch** of runs in parallel (one writer per
  article, up to *Runs at once*, the rest waiting for a slot); **grouped**,
  for long lists: paste a hundred subjects and they're grouped by what ties
  them together (links between them, a shared street, standing next door, a
  shared name), with one writer per group, groups in parallel; or **one
  writer for several articles** (one run, one bundle, the same session page
  after page).
- **Questions.** Ask a question instead of writing an article (*New › Ask a
  question*): a read-only researcher answers it with sources and a
  confidence. The Article pipeline asks its own: the planner lists what the
  evidence still has to settle, and the researcher answers before the writer
  starts. Every answer, and the sources it names, goes into the library.
- **Export for Decaynet.** Finished articles download as one bundle: pages
  together, the same source (by title) once, clashing keys told apart (the
  way Decaynet's import combines files), plus one images file.
- **A viewer for any bundle.** Open an export, an agent's output or a work
  queue (or a page of the site by slug): read it as articles, check it, see it
  on the map, and turn its pages into a rewrite batch.

## Research: subjects

**Research › Subjects** lists every building, person and organization that has
been researched or written about. A subject is its name and address. Each run
about it (a *Research (no AI)* run, a *Search*, an article) adds what it found
to the subject, and the subject keeps it even when the run is deleted.

A subject's page has its results in groups (*Read first*, *Directories*,
*Newspapers*, *Maps & aerials*, *Everything*), its runs, and **Write an
article** or **Research again**, which start a new run about it from
everything known. Mark each result, here or in a run's Research tab:

- **Relevant**: read first, ahead of everything else, in every run about the subject.
- **Wrong match**: hidden for the subject in every run, digest and agent briefing from then on. *Wrong matches* brings them back.
- **Used**: set when you cite it or add from it; you can mark it yourself too.

Runs from before subjects were kept join theirs the first time the new
version starts. A result dismissed in one of those runs becomes a wrong match.

The app is in two halves to match. On a desktop, a rail on the left has
*Research* (Subjects, Search, Your files, Your maps, Sources) and *Writing*
(Articles, Batches, Pipelines, Viewer). On a phone, a bar along the bottom has
Research, Writing, New, Files and More. A run's page has three tabs:
**Article** (the preview, or the bundle and its revisions), **Activity** (the
conversation, the steps with each agent's work and token use, or the graph)
and **Research**.

## Quick start

Requirements: [Bun](https://bun.sh) 1.4+. Agents run on DecayHarness's own
harness with a model provider you add in Settings (an API key for the Claude
API, DeepSeek, OpenAI or OpenRouter, or a local model in Ollama or LM Studio).
OpenCode 2.x is optional: when it's running on the same machine, its models
(including ones you sign in to with a subscription) can be used too.

```sh
git clone https://github.com/CthulhuOnIce/DecayHarness.git
cd DecayHarness
bun install
bun run build                  # the web UI (run it again after every pull)
bun start                      # decayharness serve, on http://127.0.0.1:7319
```

Then, in **Settings**: a **model provider** (Claude API, DeepSeek, OpenAI,
OpenRouter, Ollama, LM Studio or any OpenAI-style address, with its key), a
default model and a cost cap, how many runs may work at once, and your
**Decaynet site** (e.g. `https://history.example.org`) with the name it goes by
in exported bundles (`Decaynet NWI`).

**DecayHarness's own harness** (the default, `--backend native`) runs each
agent stage as a conversation with the provider, with only DecayHarness's
tools: no shell, no coding-agent prompt, nothing to reconnect. Writers change
the article by path (`decay_edit`: set, insert, remove or move one part of
`bundle.json`) instead of rewriting it, and every stage reads parts of it with
`decay_read`. A stage's turn ends the moment it calls its finish tool. On the
Claude API the stable part of every request is cached, old tool results are
cleared server-side, agents think at the effort you pick (the model's variant)
and can use the API's web search; on OpenAI-style APIs old tool results are
sent shortened. The Agents tab shows each step's requests, input (and how much
came from the cache), output and cost; a batch adds them up. With
`--backend opencode` everything runs on OpenCode, as before.

**What agents are sent**, on either backend:
- **The stable part first.** A stage's first message starts with what's the same for every article (its role, how to finish, the bundle format, the guides), so a provider that caches prompts pays for it once per batch.
- **Then this article.** The subject, its kind's guide, `PLACE.md` and what the no-AI research already found (`RESEARCH.md`), so agents start from it instead of searching again.
- **Bundles by role.** Planners and researchers see an outline of a long bundle and read the parts they need.
- **Changes on later turns.** A writer sent back, or a fresh fact-checker coming back to the article, gets what changed since it last saw it (and the last review's findings) instead of the whole bundle.
- **Short lookup results.** `decay_lookup` and lookup stages give agents one short entry per result; the full text goes into `DOSSIER.md` and the Research tab.

To try everything without spending tokens, use the mock backend (its writer
writes a plausible cited bundle, its reviewers fail once), optionally with the
bundled fake site:

```sh
bun scripts/fake-decaynet.ts 7400 &                 # a read-only stand-in for a Decaynet site
bun start -- --backend mock                         # then Settings › Decaynet site: http://127.0.0.1:7400
```

Without OpenCode at all, `bun start -- --backend none` runs pipelines that have
no agent stages (the bundled *Skeleton*, or your own lookups, fills, composes,
commands and checks). An agent stage fails its run saying why; retry it once
a backend is there.

Reaching it from a phone: it answers on localhost and Tailscale addresses only
(`--host`, `--token`, `--allow`).

## A tour

**An article.** A finished article opens on its Article tab, with a
*Download* button for its `bundle.json` (in the header too). The Article tab shows the bundle as a reader would see the
page: lifespan in the kind's verbs (*Built 1925 · Demolished 1990*), the prose
with numbered footnotes and a contents box, an infobox with the footprint
among the site's pages, facts, the condition and name timelines and links,
then images and references. Pick any revision to read it as it was.

**Failed and cancelled runs.** *Retry* on a failed or cancelled run picks
it up where it stopped (for one that reached a failure end, the stage that
sent it there), keeping its article, revisions and conversation, with its
step, cost and visit limits starting over; the menu retries it from the
start, on another model (optionally replacing the models stages name for
themselves too), or as a fresh run of the same article, and switches the
model without starting anything. A running or paused run can switch model
too: its agents start fresh sessions on it from the next stage. The
Articles list's checkboxes (and *Select all*, under any tab) pick runs to
**delete** in one go, running ones included: those still going are stopped
first, and with *with folders* ticked their article folders and research go
too. Failed and cancelled ones can also be retried, re-run or switched
together, or **collected** into a new batch. A batch's trash button deletes
the batch alone (its runs stay) or the batch and every run in it; a batch also
retries, re-runs or deletes its failed runs in one go. With every slot taken,
a retry waits for one. The new-article and new-batch forms start on the
pipeline you used last (per batch style).

**Editing details.** *Edit details* on the Article tab (and in the Viewer) edits
the page's name, kind, summary, lifespan and status and its timelines (names,
conditions, addresses, facts, links, tags): add, remove, reorder or sort rows,
with dates checked as you type and a live check of the page. A save is a
revision the agents see. Renaming keeps the old name as a historic one; for a
page that already exists on the site, the edited sections go in `replace`, so
the import sets them exactly instead of adding to the site's (Decaynet keeps a
matched page's own name otherwise). The same edit is `PATCH /api/runs/:id/page`
and the MCP tool `edit_article`.

**The bundle.** The check (what passes, what doesn't and where:
`pages[0].conditions[2]`), every revision, the files themselves, editable by
hand (a saved edit is a revision too), and downloads.

<img src="docs/screenshots/bundle.png" alt="The Bundle tab: the check, revisions and the JSON">

**The conversation.** The brief, where the subject was placed, the plan, each
submission and revision, every check and verdict with its findings, questions
and answers, approvals. Agents see the same entries.

<img src="docs/screenshots/conversation.png" alt="A run's conversation">

**Batches.** Subjects one a line (`Name | kind | address | notes`), or a
Decaynet export (one rewrite per page, each seeded with its page and the
sources it cites). Pick the style; for *Grouped*, the form shows the groups it will
make (and why), and any article can be moved to another group or one of its
own before you start. The board shows every article's status and check, and
exports the finished ones.

<img src="docs/screenshots/new-batch.png" alt="Starting a grouped batch: the groups it will make">

**A question.** The answer, its sources and how sure the researcher is.

<img src="docs/screenshots/question.png" alt="A research question's answer">

<img src="docs/screenshots/batch.png" alt="A batch board with its export">

**The viewer.** Here, AutoResearch's export of Christy's Motel Court: placed
at its real footprint, with a citation to a library source the export left out
flagged in red.

<img src="docs/screenshots/viewer.png" alt="The viewer showing an exported page">

**Not only places.** An event, placed through the hotel it happened at
(dashed), with the event's own lifespan verbs.

<img src="docs/screenshots/event.png" alt="An event article, placed through its occurred_at link">

**The library.** Search every source by its words; read its saved text; copy
it as a bundle source; preload more; see and clear the cache.

<img src="docs/screenshots/library.png" alt="Searching the source library">

**Pipelines.** A graph editor and a YAML editor for the steps of a pipeline.

<img src="docs/screenshots/editor.png" alt="The group pipeline in the graph editor">

## Workflow styles

| Style | What runs | Use it for |
|---|---|---|
| **A run per article** (`parallel`) | one run of the pipeline per subject; *Runs at once* of them work together, the rest wait for a slot | many independent pages: a work queue, an export to rewrite |
| **Grouped** (`grouped`) | the list is grouped (at most *Articles per writer* each, 6 by default) and each group is one run of `group`: one writer for the group, groups in parallel | long lists: a hundred subjects from a survey, a street, an export |
| **One writer, every article** (`together`) | one run whose subjects are all the articles; with `group`, a loop writes them one at a time with the same writer session | a handful of pages that must agree and link: a block, a business and its building, an event and its people |

Grouping (`src/core/grouping.ts`) scores every pair: one links to the other
(+4), they link to the same pages (+2 each), the same street (+2), within
120/300/800 m of each other (+3/+2/+1, from their footprints), a shared
distinctive word in the name (+2). The strongest ties are joined first, never
past the size limit; what's left is packed by street and place. The preview
(`POST /api/batches/preview` with `groupSize`) is exactly what's created, and
`groups` on `POST /api/batches` (or the form) overrides it.

## Bundled pipelines

| Pipeline | Stages |
|---|---|
| **Article** (`article`) | planner (lists the open questions) → researcher (answers them) → writer → check → fact-checker → done |
| **Quick stub** (`quick-stub`) | writer → lenient check → done |
| **Group of articles** (`group`) | loop over the run's subjects (writer → page reviewer, one shared writer) → check → group reviewer |
| **NWI rewrite** (`nwi-rewrite`) | the four research passes (Sanborn, internet, directories, parcel), each reviewed → writer → strict check (400 words, `map`/`directory`/`public_record` sources, preserved id/slug/footprint/links, ids only) → fact-checker → human approval |
| **Research question** (`research`) | researcher → done |
| **Skeleton (no AI)** (`skeleton`) | fill in what the run was told → SHAARD, the Gary Black Heritage survey, the parcel, Wikidata and Commons, each saving what it finds into the page (and your directories searched by name and address, for the Research tab) → streets and district from the map → compose a cited skeleton → check → done. Runs with `--backend none` |
| **Research (no AI)** (`research-pack`) | each subject in turn (a loop over the subjects): what we were told → **Research** (one step: a person, an organization or a building, see [Researching a subject](#researching-a-subject)) → streets and district → the cited skeleton → the next subject; then the bundle check → *Read first, then finish it*: a person reads each subject's section of the Research tab (its listings year by year, possible matches, what names it, the maps and aerials, what was searched), cites what's right and approves |
| **Search (no AI)** (`search`) | your sources as a search engine: asks what to look for (a person, a business or an address, one a line) → every way it may have been printed, with tick-boxes to leave some out → your directories, Hoosier State Chronicles, Chronicling America, the Internet Archive → the results in the Research tab → *New search* (the last one back in the box) or *Finish* |
| **Stub from lookups** (`lookup-stub`) | lookups, no agent (Indiana aerials, NAIP, SHAARD, the Gary Black Heritage survey, the parcel, Sanborn atlases, Wikidata, newspapers, Library of Congress photos, Commons, Street View) → one writer → check → done |

When the agents can't get an article past the check or the review within the
stage's `max_visits`, it waits for a person (*Needs a person*: approve it, or
send it back with what to do) instead of failing.

Copies go to `<data>/pipelines`; edit them in the UI or by hand. A copy you
never edited follows DecayHarness: it's updated when DecayHarness is, and
removed when a pipeline is retired. A copy you edited is left alone, and
*Reset to bundled* (in the editor) puts the shipped version back. A bundled
pipeline you deleted stays deleted. (`pipelines/.history.json` records every
released version, from `bun scripts/pipeline-history.ts`.)

## Pipelines

Pipelines route between steps by outcome, with `max_visits`,
`reset_on_exhausted`, loops with per-item briefs, gates, commands, and model
and permission settings. The steps for articles:

```yaml
name: Article
guides: [research-rules.md]   # house rules every agent reads first: files (next to the pipelines,
                              # or bundled: research-rules.md, nwi-research.md) or inline text
limits:
  max_cost_usd: 20            # optional: stop when the agents' reported cost passes this
  # max_steps: 200            # optional: stop after this many stage executions. No limit unless set;
                              # cycles are bounded by max_visits on their stages instead
article:
  dir: ../articles            # where run folders go (default: --articles, <data>/articles)
  revisions: true             # a revision after each writer submission
  place: true                 # PLACE.md: the subject on the map and what's around it

stages:
  write:
    type: agent
    role: worker              # the writer: edits bundle.json, finishes with decay_submit
    include: [brief, plan, log, bundle]   # "bundle": the current bundle and images in each turn
    prompt: Research the subject and write its article.
    on: { submitted: check }

  check:
    type: check
    fail_on: major            # blocker | major | minor | nit
    rules:                    # all optional; defaults in parentheses
      min_words: 300          # (250) words of prose per subject page
      min_sources: 2          # (2)
      min_domains: 2          # (2) independent web domains among the sources
      require_source_kinds: [map, directory, public_record]   # for place pages
      require_names: true     # (false) a name timeline
      preserve: [id, slug, shapes, links]   # unchanged from the starting bundle
      ids_only: true          # (false) vocabulary labels are findings, not nits
      images: required        # (optional) | off
      site: Decaynet NWI      # the bundle's `site`
    max_visits: 6
    on: { pass: review, fail: write, exhausted: help }

  pages:
    type: loop
    items: subjects           # one item per subject of the run, however many (also: plan, or a fixed list)
    sessions: shared          # the same writer for every page
    on: { next: write, done: check }

  research:
    type: agent
    role: researcher          # answers a question (its brief, from the planner) with decay_answer
    on: { answered: write }
```

### Asking a person

An `ask` stage waits for a person, like a gate, and asks them something: a
box to type into (its lines become a variable), a list to tick (several can
be chosen; the ticked values become a variable), and a button for each way
on. It turns the lookups into a search engine:

```yaml
  query:
    type: ask
    prompt: What are you looking for? One a line.    # a template: ${names}, ${query}…
    input: { var: query, default: "${query}", required: true }   # the last answer back in the box
    choices: { search: Search }
    on: { search: forms }

  choose:
    type: ask
    prompt: Untick any you don't want searched.
    pick: { var: search_terms, from: "${search_terms}", min: 1 }   # ticked: all (default) or none
    choices: { search: Search these, back: Change the search }     # route = button; the first is the main one
    on: { search: directories, back: query }
```

The outcomes are the choices (`answered`, with one *Continue* button, when
there are none). `input` takes `label`, `placeholder` and `split: whole` (the
text as one value instead of a value a line). The run page shows the
question with its box, list and buttons (Ctrl+Enter presses the main one);
over MCP, `waiting` lists it with its form and `decide` answers it
(`choice`, `text`, `picked`). The answer is logged in the conversation, and
what was typed is kept as typed (a `${…}` in it isn't expanded).

### Researching a subject

A `research` stage researches a subject with no agent, in one step, by what
it is. It takes the subject's kind (or its page's), else what its name looks
like; an event, a piece of media or an unnamed kind is researched as a
building, led by its address:

- **A building**: the historic structures and heritage surveys; the parcel
  that covers its address (765-95 BROADWAY covers 791 Broadway) and the one
  its point falls in, with each one's history year by year; Wikidata; who
  your directories list at each of its addresses, number by number on its
  side of the street (900-910 Broadway is 900, 902 … 910; a listing that
  gives another range, 908-12 Bway, adds 912 and goes round again, until
  no listing adds a number); the newspapers and the archives by its names and
  addresses; the Sanborn maps, Allmaps, OpenHistoricalMap, every aerial
  photo (IndianaMap and NAIP), and photographs.
- **An organization**: every form of its name in your directories, and the
  shorter ones it was listed under ("Sears" for Sears, Roebuck & Co.; a
  match on one alone is only a lead), then everyone at the addresses its
  listings give; Wikidata; the papers; the place.
- **A person**: every way the name was printed (Smith Jno A, J. A. Smith…)
  in your directories; the papers and the archives by the forms a paper
  prints ("John A. Smith", "John Smith", not "J. Smith", which would find
  every J. Smith).

Names are searched as printed: "Office Building (SB#16)" loses its catalogue
number, and a name that only says what kind of place it is ("Office
Building", "Old First Church") isn't searched as a name at all; the
addresses are. Addresses come from everywhere: the subject, its page, the
surveys, the parcels and their history, Wikidata. A surname one letter off
(an OCR slip, a misprint: "Smiht", "Smyth") with the right given name is
kept as a **possible match** to check against the scan, not taken as it.

```yaml
  research:
    type: research
    kind: auto                # person | organization | building
    skip: [newspapers]        # surveys, parcels, wikidata, directories, newspapers, archives, maps, aerials, photos
    save: true                # (true) what the surveys, the parcel, Wikidata and photographs say goes into the page
    state: Indiana            # for Chronicling America
    on: { done: where }
```

Inside a loop over the subjects it researches the current subject, so a
group is done one subject at a time; outside one, each subject in turn. The
conversation gets one checklist per subject:

> **Palace Theater** · a building · 37 results
> - ✓ **Parcel**: 765-95 BROADWAY covers the address; 784 BROADWAY under the point; history 2013–2025
> - ✓ **Your directories**: 6 listings in 3 of 4 editions (1922–1930), by name and at 765–795 Broadway; not listed in 1935
> - ✓ **Newspapers**: 12 (4 name it or its address) · Hoosier State Chronicles ✗ blocked by the site · Chronicling America 12
> - ✓ **Aerials**: 7: 2005, 2012, 2013, 2017, 2018, 2022, 2023

What it searched (the names, the short names, the places, each house number,
the phrases) is kept in the subject's variables, for the Variables panel and
the readback.

Every stage that acts on subjects (lookup, fill, vars, branch, ask,
compose, research) does the same inside a loop over the subjects: the
current subject only. A branch there decides by its own subject.

### Branches

A `branch` stage sends a run one way or another by what a value is, with no
agent: a person, an organization and a building need different searches.

```yaml
  what:
    type: branch
    value: "${subject.kind|page.kind|subject.shape}"   # the default: the kind, or what the name looks like
    cases:                                  # outcome: the values that take it (case ignored)
      person: [person, family]
      organization: [organization, business, church, school]
      parcel: "/^(parcel|lot \\d+)$/"         # a /pattern/
    on: { person: p_terms, organization: o_terms, parcel: b_terms, other: b_terms }
```

The outcomes are the cases and `other` (nothing matched). The conversation
gets one line: "Palace Theater: `${subject.kind|…}` is “building” → **building**".
`${subject.shape}` is what the subject's name looks like (person, business
or address), for subjects without a kind. In the editor, *Branch (by kind)*
takes the cases one a line (`organization = organization, business`).
Inside a loop over the subjects, the current subject decides; otherwise the
first.

A `vars` stage with `if_new: places` routes `new` when that variable gained
values in this visit, for a loop that goes round while it finds more (with
`max_visits` to stop it; `exhausted` when it does):

```yaml
  more_ranges:
    type: vars
    set: { places: { add: "${found_ranges}" } }
    if_new: places
    max_visits: 3
    on: { new: expand, done: search_terms, exhausted: search_terms }
```

Command stages get `${bundle}` and `${images}` (and `DECAY_BUNDLE`,
`DECAY_IMAGES` in the environment), so an external validator such as
AutoResearch's `validate_bundles.py` can run as a stage.

## The source library and the cache

The library fills itself: every revision's sources go in, matched by URL (or
title) so one source cited by ten articles is one entry, used ten times. Agents
are told to search it first:

| Tool | |
|---|---|
| `decay_sources` | full-text search (titles, notes, publishers, saved text), with where each is cited and a ready bundle-source entry |
| `decay_source` | a source's saved text, 8,000 characters at a time |
| `decay_fetch` | a web page as text through the cache, kept in the library |

**Preloading** (Library › Preload, `POST /api/library`, or the MCP's
`add_sources`): URLs (read through the cache, their text saved), your own
entries with text (a transcribed directory page, census notes, an OCR), or
every source of a bundle. **Hand sources to work** with the *Sources for the
agents* field on a new article or batch (library ids or URLs): its agents get
them, with the start of their text, on their first turn.

**The cache** keeps successful responses: the Decaynet site's API (fresh for 6
hours by default) and web pages (30 days). Library › Cache shows entries, size
and hits by kind; clear a kind, the expired entries, those older than a week,
or everything; set how long each kind stays fresh (0 turns it off). The same
controls are in the API (`GET /api/cache`, `POST /api/cache/clear`) and the
MCP server.

## Sources and lookups

DecayHarness queries these itself, through each service's API and the shared
cache (Settings › Sources lists them, with a switch and a **Test** button
each):

| Source (`id`) | Gives | Needs |
|---|---|---|
| Indiana aerial photos (`indiana_aerials`) | every year of IndianaMap orthophotography over the place (USDA's 1998 flight, then statewide 2005, 2011–2026; Lake Michigan rim 2012–2020), cropped to the footprint, in Lake County the county's own flights (1978, 1980, 1998, 2013, 2018, 2022, 2023), plus your own aerials that cover it, oldest first | a place, in Indiana |
| NAIP aerial photos (`naip`) | USDA NAIP over the place, one per flight (2012–2025 in Gary), cropped | a place |
| Google Street View (`streetview`) | the nearest capture's date and a link facing the subject (cite and link only) | a place; a Google key |
| Wikimedia Commons (`commons`) | photos near the place or matching words, with date, author, licence | a place or words |
| Flickr (`flickr`) | Creative Commons and public-domain photos near the place or matching words | a Flickr key |
| Sanborn maps (`sanborn`) | the Library of Congress's Sanborn atlases of the town (Gary: 13 editions, 1907–1951) with volume, sheet count and street-index links; with `sheet`, that sheet in every edition. Your own Sanborn books (*Your maps*) that cover the place come first, cropped there | a town (from the address or *Where the subjects are*) |
| Library of Congress (`loc`) | the catalogue beyond newspapers: photographs (`format: photo`; Camilo Vergara's dated Gary photos), maps, HABS drawings and histories (`format: habs`), manuscripts, books | words |
| Newspapers (`loc_newspapers`) | Chronicling America pages matching words, with the OCR around the match (`state` narrows it) | words; slow |
| Internet Archive (`internet_archive`) | catalogue records matching words (books, directories, films) | words |
| Wikipedia (`wikipedia`) | articles matching words or near the place, with their lead | a place or words |
| Wikidata (`wikidata`) | structured facts: opening, closure, demolition, architect, address, coordinates | words |
| SHAARD (`shaard`) | Indiana Historic Sites and Structures Survey entries near the place or by name, with their rating (including *Demolished*) | a place or words, in Indiana |
| Gary Black Heritage survey (`gary_heritage_survey`) | Indiana Landmarks' survey: names, construction and demolition dates, descriptions, histories and their sources | a place or words, in Gary |
| Lake County parcels (`lake_county_parcels`) | the parcel: number, property class, legal description (subdivision and block), assessor and recorder links; owners only if asked | a place, in Lake County |
| Historic maps (`allmaps`) | georeferenced historic maps over the place (Allmaps, any IIIF collection: the Library of Congress, university map libraries), smallest first, each with a crop of the map at the place and a viewer link, after your own maps of the place (*Your maps*) | a place |
| OpenHistoricalMap (`openhistoricalmap`) | mapped features at the place with their `start_date`/`end_date`: former names, buildings that are gone (a building with an end date is saved as demolished, *probable*) | a place |
| Indiana parcel history (`indiana_parcel_history`) | the statewide parcel layer (IGIO) for every year published (2015 on), at the place: the address, parcel and class each year, and when the address changed | a place, in Indiana |
| Hoosier State Chronicles (`hoosier_chronicles`) | Indiana's digitized newspapers (Veridian) matching words, with the page and snippet (`paper` narrows it). The site sits behind Cloudflare, which refuses some networks; the lookup then says so | words |
| Your files (`corpus`) | your own CSVs and text files (Library › Your files): city directories, transcriptions, OCR, and **newspaper clippings** (*A newspaper clipping*: the paper, date, page, the clipping's own link and picture, and its text). Matched by name and address in whatever form they're printed; a result cites the document the file describes, with its page. Clippings show with the newspapers, not in the directories' timeline | words |
| USGS topographic maps (`usgs_topo`) | every edition of the USGS topographic quadrangles over the place (Gary: 1900, 1953, 1959, 1968, 1991), each cropped around it. A quad is downloaded once (4–20 MB) and read from its own GeoTIFF placement (Polyconic or Transverse Mercator on NAD27, fitted around the place) | a place, in the US |
| National Register (`nrhp`) | National Register of Historic Places listings near the place (or by name), with the listed name, reference number, date and distance, NPGallery's record and the nomination PDF (through Wikidata) | a place or words, in the US |
| DPLA (`dpla`) | the Digital Public Library of America's photographs, postcards and documents matching words, Indiana Memory's collections among them (`state` narrows it). The Indiana State Library's own search refuses automated requests, so its collections come through DPLA | words; a free DPLA key |
| HathiTrust (`hathitrust`) | HathiTrust's full-text search: digitized directories, county histories, trade journals, with the volume and the matching passage. HathiTrust refuses some networks; the lookup then says so | words |
| Geocoder (`geocode`) | where an address is: Indiana's statewide geocoder, then the US Census | an address |

A lookup gets its place from the subject: its page's footprint, the run's
place, or its address (geocoded, with *Where the subjects are* from Settings
added when the address doesn't name a town). Words default to the subject's
name. A lookup stage's `args` can use `${subject.name}`, `${subject.address}`,
`${subject.kind}`, `${run.title}`, `${region}`, `${region.city}` and
`${region.state}`:

```yaml
  newspapers:
    type: lookup
    source: loc_newspapers
    args: { q: '"${subject.name}" ${region.city}', state: "${region.state}", from: 1906, to: 1963 }
    each: subject            # or run: once
    on: { found: write, empty: research, error: write }
```

**How many results:** with no `limit` a lookup returns the source's first
page, most relevant first (8 results; 50 for your files). `limit` (in
`args`, `decay_lookup` or `POST /api/lookup`) asks for more, up to `all`,
which pages through the source until it has nothing more. Ask for `all` only
when you mean it: one phrase can match hundreds of newspaper pages, and the
Library of Congress takes 30–40 seconds a page of 100. The research step
takes each source's first page for each name and address; your directories
are searched more deeply (100 a name, 200 an address), since they're local.
Long texts are clipped (a newspaper page's snippet to 600 characters) so
lookups don't swamp an agent's context; the link has the whole page.
Historic maps (Allmaps) are maps of 2,500 km² or less unless `max_area` says
otherwise: a map of the state or the world says little about one building.
Searches of more than a page are made in date order, since by relevance the
Library of Congress repeats some results across pages and skips others; a
page that fails is tried again, then fetched in smaller pieces, and the
lookup's note names any result that couldn't be fetched.

Every result is a candidate: a name search finds every Palace Theater. The
dossier says so, and writers are told to use only what's about their subject.
Keys (Google, Flickr) are entered in Settings › Sources, kept on the server,
shown to the browser only as *set*, never sent to agents, and stripped from
cached URLs. Some services rate-limit busy networks (Wikimedia answers
HTTP 429); the lookup says so and the pipeline moves on. A Gary demolition
list was looked for and isn't published anywhere queryable.

`decay_lookup` takes a source's id or what people call it ("aerial",
"street view", "newspapers", "Sanborn", "Library of Congress"), several at
once (`"source": "aerial, shaard"` or `"sources": [...]`), and with no source
(or `"list"`) answers with every source and what it needs. Agents are given
the ids in their instructions too.

### Your files

**PolkaDot.** [PolkaDot](https://github.com/CthulhuOnIce/PolkaDot) turns a
scanned city directory into CSVs (`polkadot process "Polk's Gary City
Directory 1922.pdf" -o gary1922/`). Link its output folder, or a folder of
them, in Library › *Your files* › *Link a folder* (or `link_corpus_folder`
over MCP, `POST /api/corpus/links`): it's searched where it is, and every
edition found under it (a folder with `document.json` and `entries.csv`) is
indexed as one directory: its `entries.csv` (residents, firms, street-guide
lines) and `ads.csv`, each row with its name, address, occupation, printed
page and section, and the crop of the listing as its picture. The title,
year and publisher come from the PDF's name (`Polk's Gary City Directory
1922` → 1922, R. L. Polk & Co.); correct them once with *Describe* (written
to `source.json` in the edition's folder). Editions added later are picked
up as they appear; a 60,000-listing edition indexes in a couple of seconds,
once. Both no-AI pipelines search every directory by the subject's name and
its address, so a run's Research tab says what each edition lists, year by
year, with the crop, and which editions don't list it at all.

**Directories from any time.** Every edition is its own file (or folder): add
1908's and 1958's and the next run reads them. A transcription that splits
the name (Last name, First name) or the address (No., Street) is put back
together (`Smith John A`, `900 Bway`); the year comes from *Describe*, the
title, or the file's or folder's name (`gary-1958-householders.csv`).

**From the Internet Archive.** Paste a scanned directory's link (`archive.org/details/…`) or
identifier into Library › *Your files* › *From the Internet Archive* (or `POST /api/corpus/archive`
with `{ "link": … }`). DecayHarness downloads its OCR with every word's place on the page
(`_djvu.xml`; the full text where there's none) into `<data>/corpus/archive/<identifier>/` and reads
it into listings:

- an entry that wraps onto the next line is put back together, and a word split at a line's end rejoined;
- a surname printed once (or as a ditto mark) is carried down to the entries under it;
- in the street guide, each householder gets the house number and street they're listed under, under
  a heading like "ADAMS, south from 3d av" or a bare one ("15th Ave", "W 15TH AV (Contd)", "BROADWAY"),
  the number followed by a space, a dash, a dot or dotted leaders ("101 - Smith John"), and occupants
  without a number sharing the last one;
- the printed page comes from the running heads, checked against their neighbours;
- headings, ads and lines that fit no pattern are kept as listings of their own: nothing is dropped.

Each result shows the listing cut from its scan page, with what was searched highlighted (the page
is fetched from the Archive the first time and kept). A plain text file that reads like a directory
(an Archive `_djvu.txt`, say) is read into listings the same way, without the crops.

**Names and addresses in the papers.** A building or organization is also searched by the
shorter names it may have gone by ("Shangri-La" for Shangri-La Gentleman's Club, "Honey's" for
Honey's Gentlemen's Club), each with the town (`"Shangri-La" Gary`), since a short name alone is in
every paper in the country; a shorter name also finds longer ones ("Shangri La Restaurant").
"Shangri-La", "Shangri La" and "Shangrila" are one name. An address is searched without its type
("6225 Melton" finds "6225 Melton Road", "6225 Melton Rd." and "6225 Melton").

**Misreadings.** The index keeps each word as OCR may have misread it (rn for m, 1 for l, 0 for o),
and every word it has seen, so "John A. Smith" also finds "Srnith Jno A" (a strong match) and a
street a letter off ("Broadwav": a possible match, to check). In the Research tab and RESEARCH.md,
the words that matched are highlighted in each directory listing (bold in RESEARCH.md), and directory
results are marked "Directory 1922 · p. 137" with a yellow edge.

**Other files.** Library › *Your files* takes CSV, TSV and text files, or drop them into
`<data>/corpus/<collection>/` (they're indexed when next searched). Describe
each once, in the UI or a sidecar beside it (`polk-1925.csv.source.yaml`):

```yaml
title: Polk's Gary City Directory, 1925
kind: directory
publisher: R. L. Polk & Co.
published: "1925"
columns: { name: Name, address: Address, page: Page }   # guessed when left out
names: person            # person | business | auto: how names are printed
```

A table's columns are guessed from their headings (Name, or Last name and
First name; Address, or No. and Street; Occupation, Year, Page, Note). A text file is split into lines (a directory) or paragraphs (prose),
and lines like `--- p. 213 ---`, `[Page 213]` or a form feed mark its pages.
Searches match names and addresses the way records print them: "John A.
Smith" finds `Smith Jno A` (and `Smith J A clk`, scored lower), "404 W 5th
Avenue" finds `404 W 5th av` and `404-18 W Fifth`, "Palace Theater" finds
`Palace Theatre`. Each hit has a score (`min_score`, default 0.6) and says
why it matched. The rows themselves never go into the source library or the
bundle: citing one cites the document, `p. 214` as the row's detail.

### Your maps

Maps you've assembled yourself, cropped by the lookups you already use. In
the Decaynet Workbench, align the sheets of a book (a Sanborn atlas, a plat
book, a map you pieced together) and export it with **Put the scans in the
export too** ticked. Then in Library › *Your maps* add the zip with its
title, what it is (Sanborn map, other map or plat, aerial photograph), the
year it shows, how to cite it, a description and its licence.

**From a link.** Instead of a file, give *From a link* the zip's address:
the machine DecayHarness runs on downloads it itself (a big export never
goes through the browser), picking up where it stopped if the connection
drops. A direct link works, and so do Dropbox, Google Drive and GitHub share
links (they're turned into the file's download). A link that gives a web
page (a sign-in or share page) is refused with that reason. The map keeps
its link: after you re-export the book, *Download again* fetches it and its
new sheets replace the old ones, keeping the map's title, citation and the
rest.

That's all: there's no lookup to add and no stage to run. Whenever the
Sanborn lookup, the historic maps lookup or the aerial photos lookup is asked
about a place, it finds every one of your sheets that covers the point (by
its alignment, leaving out the parts you cut out as sub-maps, which are
cropped from the sub-map instead), crops it there, north up, and returns the
crop with the rest of its results:

- **Sanborn maps** in the Sanborn lookup, first, even when no town is known;
- **other maps** in the historic maps lookup, before Allmaps' results;
- **aerial photographs** in the aerial photos lookup, in year order with the
  state's flights.

So every pipeline and agent that looks up a place (the research stage, the
no-AI pipelines, `decay_lookup`) gets them, and they show in the Research
tab's *At the place* and aerial strip like any other result. Citing one cites
the map as you described it (its title, year and citation), never the crop.
Crops are kept in `<data>/maps/crops/` and served by DecayHarness only, so
they aren't put in images.md.

What the zip can hold: the Workbench's alignment files (corners, masks,
sub-maps), or a world file (`.jgw`, `.pgw`, `.tfw`, `.wld`) beside each image, in
Web Mercator or WGS 84 (a `.prj` says which; without one it's told from the
numbers). Scans can be JPEG, PNG, TIFF or
JPEG 2000 (the Library of Congress's `.jp2`). A sheet that can't be used is
listed with why: not placed yet in the Workbench, its scan not in the zip, or
a projection other than those two (reproject it in QGIS first). Each sheet is
stored once as a tiled TIFF in `<data>/maps/`, so cropping a 6,000-pixel scan
takes a fraction of a second.

**The county's own aerials.** In Lake County, Indiana, the aerial photos
lookup also crops the county's countywide flights (1978, 1980, 1998, 2013,
2018, 2022, 2023) straight from the county's map server
(`lcsogis.lakecountyin.org`), crediting the Lake County Surveyor's Office.
Nothing to download. A year both the state and the county flew shows both.

The same lookups: `decay_lookup` for agents, `list_sources` and `lookup` on the
MCP server, `GET /api/sources` and `POST /api/lookup` over HTTP.

## Filling in articles without an agent

Four ways to write into the article with no AI, each logged in the
conversation and kept as a revision. All values can be templates:
`${subject.name}`, `${subject.address}`, `${subject.kind}`, `${region.city}`,
pipeline vars, `${page.from}` (the page as it is), `${year}`, `${today}`,
anything an earlier stage found or saved as `${stage_id.field}` (a lookup's
best result: `${wikidata.title}`, `${wikidata.data.architect}`; a command's
`${measure.output}`, `${measure.json.floors}`), and `${a|b|"text"}` for the
first that has a value. A row whose main field comes out empty is left out,
and nothing the page already has is added twice. Fields and facts are only
filled where empty unless `overwrite: true`.

```yaml
  wikidata:
    type: lookup
    source: wikidata
    args: { q: "${subject.name} ${region.city}" }
    save:                       # write what it finds about the subject into its page
      pick: best                # best (default): the result that names the subject, is at its
                                #   address, or is the nearest within `within` metres and isn't
                                #   named as something else; first; all
      within: 300
      auto: true                # (true) the source's own reading: Wikidata's opening, closure,
                                #   demolition, architect, style, address, NRHP number; the surveys'
                                #   names, dates, designer, demolition; SHAARD's historic name; the
                                #   parcel's number and address. Only the site's vocabulary ids.
      cite: true                # (true) the result becomes a bundle source; every row cites it
      images: 4                 # photo sources (Commons, Flickr, LoC): free-licence photos to images.md
      facts: { wikidata_label: "${title}" }   # and anything else, from ${title}, ${date}, ${url}, ${data.…}
    on: { found: measure, empty: measure, error: measure }

  measure:                      # "save output as fact"
    type: command
    run: python floors.py ${bundle}
    save:
      parse: json               # text (${output}) | json (${json.path}) | lines (${line.1}…)
      match: 'Opened (\d{4})'   # optional: ${match.0}, ${match.1}…
      facts: { floors: "${json.floors}" }
      set: { from: "${match.1}" }
      source: { title: Assessor's record card, kind: public_record }
    on: { pass: basics, fail: basics }

  basics:
    type: fill
    set: { kind: "${subject.kind}", summary: "${subject.notes}" }
    addresses: ["${subject.address}"]
    conditions: [{ status: demolished, from: "${heritage.data.demolishedOn}" }]
    names: ["${survey.data.name}"]
    links: [{ predicate: part_of, target: "${complex}" }]   # a pipeline var
    tags: [gary]
    place: true                 # located_on the streets it fronts, located_in its district (needs a site)
    on: { done: compose, unchanged: compose }

  compose:
    type: compose
    overwrite: composed         # empty | composed (default: empty, or only ever written by this stage) | always
    status: stub                # when the article has none
    summary: true               # also the one-line summary, when empty
    template: |                 # optional; this is the default
      ${lead} ${lifespan} ${names}

      ## History

      ${history}

      ## Details

      ${details} ${connections}
    on: { written: check, unchanged: check }
```

Fill outcomes are `done` (it changed something) and `unchanged`; compose's
are `written` and `unchanged`; lookups keep `found` and `empty` whether or not
they save. Compose writes in the site's words: "**Palace Theater** is a
building at 791 Broadway in Gary. It was built in 1925.[cite:…] It has also
been known as Palace Theatre.[cite:…]", the condition timeline a sentence a
row, facts as "Its architect is recorded as John Eberson.", links with the
link type's label, every sentence cited with its row's source. Headings with
nothing under them are dropped. It's a skeleton: correct as far as the
details go, for a person or a later writer to build on.

## Variables

A run keeps variables: named lists of values its stages build up and later
stages use. They live with the run (the Research tab shows them, and they
can be changed there), never in the article.

```yaml
  terms:
    type: vars                  # no agent; outcomes done (and empty, with if_empty)
    set:
      names: "${subject.name:variants}"              # every printed form
      addresses: "${subject.address:address_variants}"
      search_terms:
        set: ["${names:quote}", "${addresses:quote}"]
        unique: true            # also add, remove, clear, sort, max (1,000 values of 2,000 characters at most)
      directory_terms: ["${names:last_first}", "${addresses:directory}"]
    if_empty: search_terms      # route `empty` when it has no values
    on: { done: files, empty: maps }

  survey:
    type: lookup
    source: shaard
    vars:                       # after a lookup: ${best.…}, ${all.…} (every result's), ${at.…} (those at the address), ${here.…} (those its point is in), ${count}
      names: { add: "${best.title:bare}" }

  files:
    type: lookup
    source: corpus
    for_each: directory_terms   # once per value, as ${term}: { var: …, as: term, max: N } (25 values unless max is set)
    args: { q: "${term}" }
    report: summary             # the conversation gets a line; the results go to the Research tab

  measure:
    type: command
    run: python years.py ${bundle}     # DECAY_VARS has every variable, as JSON
    vars: { years: "${json.years}" }  # ${output}, ${lines}, ${line.N}, ${json.…}, ${match.N}, ${matches}
```

A template that is a single list-valued placeholder gives every value; in
text, the values are joined with "; ". A fill field that is a list makes one
row per value (`names: ["${names}"]`). Filters follow a colon and chain
(`${names:variants:quote}`):

| Filter | |
|---|---|
| `variants` | every likely printed form, by what the value looks like (a person, a business or an address) |
| `person_variants`, `business_variants`, `address_variants` | the same for one kind: name orders and initials; The/Inc, theater/theatre, &/and, possessives; W/West, 5th/Fifth, Avenue/Ave/av, Broadway/Bway |
| `first_last`, `last_first`, `last_comma`, `initials`, `surname`, `given` | John A. Smith, Smith John A, Smith, John A., J. A. Smith, Smith, John A (people only; other values pass through). `Jno`, `Wm`, `Chas` are read as John, William, Charles |
| `directory` | how a city directory prints it: Smith Jno A; 512 Bway; 404 W 5th av |
| `short` | the shorter names a business was listed under: Sears, Roebuck & Co. → Sears Roebuck, Sears; Palace Theater → Palace (never a word alone that every business has, like Church or Indiana; people and addresses give nothing). A result that matches only one of these is a lead, marked "check", never in *Read first* |
| `bare`, `street`, `house` | a business without The/Inc; an address's street; its number |
| `expand`, `ranges` | a range (900-910 Broadway) as each address in it on its side of the street (900, 902 … 910), one address as itself without the town; only the values that are ranges (908-12 Bway) |
| `quote`, `lower`, `upper`, `title`, `first`, `last`, `unique`, `count`, `year` | |

Run variables are scoped per subject in a run of several. An agent stage's
prompt can use them as `${name}`; commands get them the same way and all of
them as JSON in `DECAY_VARS`.

## The Research tab

Lookups put every result in the run's Research tab, once each however many
search terms (and stages) found it, with the terms, the score and the source.
Each result is also checked against the subject: does it name it (in any
printed form), is it at its address, or both; a result that never names the
subject's town (*Where the subjects are*, or the address's) counts for less,
since every town had a Palace Theater.

*Read first* (the tab's default, and `RESEARCH.md` in the article folder) is
what to consult out of the hundreds of results. In a run of several
subjects, it is per subject: the tab lists them, a line each (its listings,
possible matches, what to read first, maps and aerials, sources that
couldn't be searched), and shows the one you pick; RESEARCH.md starts with
the same index, then a section each.

- **The directories**, year by year, with the page and the crop, by what
  the run's research flow (its `flow` variable) was:
  - **Tenants by year** (a building): who each edition lists at each of its
    addresses, number by number, and the editions that list no one there
    (vacant, gone, or not built yet).
  - **Where they lived and worked** (a person): each listing as printed,
    with the occupation and the address. One that matches only part of the
    name is marked "check: partial name".
  - **Listings and locations** (an organization): its listings, then, set
    apart, the others listed at its addresses.
  - Otherwise **In the directories**: what each edition lists under the
    name and at the address, and the editions that list neither (a business
    missing from 1930 on probably closed).
- **Your maps**: every crop of your own maps at the place (Library › Your
  maps), whichever lookup found it, oldest first, each with **Cite**. Always
  all of them and always first, however many other maps there are.
- **Possible matches**: directory listings close to a name or an address
  searched but not clearly it (a misspelling, an OCR slip, a namesake),
  with what each was close to. Cite the right ones, dismiss the rest.
- **Read first**: the few results of each source that name the subject or
  are at its address, strongest first.
- **At the place**: the best of the maps, the historic map and the parcel
  history. Historic maps are taken most detailed first, and only those of
  the town or smaller.
- **Aerial photos, year by year**: every one, oldest first, as a strip.
- **What was searched**: the names, the shorter names, the addresses with
  what a range stood for (900-910 Broadway → 900, 902 … 910), the
  directories and their years, the sources, and the ones that couldn't be
  searched (blocked, timed out, or no place on the map), so you know what
  "not listed" covers.

*Every result* has the rest. Nothing there is in the article until a person
uses it:

- **Cite** adds the result's source to the bundle (the document, for your
  files) and copies its `[cite:…]`.
- **+ Name**, **+ Address**, **+ Fact** add it to the page, cited, as a
  revision of yours.
- **Dismiss** hides one that isn't about the subject (and **Restore**).

Nothing is ever dropped from the Research tab: it keeps every result of every
subject, however many (`research.json` in the article folder). *Every result*
shows them 200 at a time, a subject at a time in a group, your maps first
(the source menu has a *Your maps* choice). With a large `max_area`,
Allmaps finds thousands of maps over Gary, most of them of the county, the
state, the country or the world; each historic map is classed by the ground it
covers (`data.scale`: `town` up to 250 km², `region` up to 10,000 km²,
`state` up to 500,000 km², `world` beyond), and *Every result* folds those
larger than the town into a collapsed group per scale, with its count,
opened with a click and shown 200 at a time.

**Look it all up again** (at the top of the tab; `POST
/api/runs/:id/research/refresh`, with `{ "onlyEmpty": true }` for only the
subjects that have nothing kept) runs the research step again for every
subject, into this tab only: nothing is saved into the article, and no
revision is made. Use it to fetch what the sources have now, or to bring back
results a run lost (runs before this version kept at most 3,000 results and
dropped the oldest, so a group's first subjects could show nothing). Pages
already fetched come from the cache. It works while the run waits for you,
or once it has stopped; not while a stage is running.

**The Library of Congress in the background.** Chronicling America and the
Library of Congress's Sanborn atlases take 30 seconds or more a search, and
the site often asks to be left alone for a minute. The research step doesn't
wait for them: they go into a queue that runs one search at a time for the
whole server, and the run carries on to the next subject and its gate. A bar
at the top of the Research tab says what it's searching ("Chronicling America
for Palace Theater, 3 of 12"), each finished search adds its results to the
tab, and the conversation gets one line ("Chronicling America for Palace
Theater (in the background): 14 results, in the Research tab"). Your own
Sanborn books still come at once. Searching in the background, a page that
fails is retried at length (waiting as long as the site asks); any other
lookup gets one quick retry, then says which results are missing. A restart
drops what's still queued; *Look it all up again* searches it again.

In a pipeline with no agent stages the conversation stays short: no line for
the route out of a step with no agent, none for a fill that changed nothing,
one checklist per subject from a research step, and one line from a lookup ("4 results for 6 values of `search_terms`… The results are in
the Research tab and DOSSIER.md"); with agents, every result, as before
(`report: summary | full` sets it). Fields a person edited by hand (summary,
status, a fact) are never overwritten by a `save`, a fill or a Research action,
`overwrite: true` or not.

## DecayHarness as an MCP server

For Claude Desktop, Claude Code or another agent: `POST /mcp` speaks MCP
(streamable HTTP, JSON responses) behind the same network policy and token as
the UI, and `decayharness mcp` bridges it to stdio:

```json
{ "mcpServers": { "decayharness": { "command": "bun", "args": ["/path/to/DecayHarness/src/cli.ts", "mcp"],
  "env": { "DECAYHARNESS_SERVER": "http://127.0.0.1:7319", "DECAYHARNESS_TOKEN": "" } } } }
```

```sh
claude mcp add decayharness -- bun /path/to/DecayHarness/src/cli.ts mcp    # Claude Code
```

| Tools | |
|---|---|
| `status`, `list_pipelines`, `vocabulary`, `settings` | what's going on; change runs at once, the site, the default model, the cost cap |
| `start_article`, `start_batch`, `list_articles`, `get_article`, `list_batches`, `batch_status` | start and follow work (`get_article` can include the bundle) |
| `edit_article` | change a page's name, summary, lifespan, status or timelines by hand |
| `run_action`, `batch_action` | start, start now, pause, interrupt, resume, cancel, retry (from where it stopped or the start), re-run, optionally on another model; start, cancel, retry, re-run or delete a batch's failed runs |
| `switch_model`, `delete_articles`, `collect_articles` | put runs on another model; delete runs (by id, or every failed/cancelled one); gather runs into a new batch |
| `waiting`, `answer`, `decide`, `comment` | everything waiting on a person, and answering it (`decide` also answers an `ask` stage: `choice`, `text`, `picked`) |
| `check_bundle`, `export_bundle` | check any bundle; finished articles as one import bundle |
| `search_sources`, `read_source`, `add_sources`, `remove_source`, `library_stats`, `fetch_page` | the source library |
| `list_sources`, `lookup` | the sources DecayHarness queries itself (for a run, its subject and place, and its dossier) |
| `run_vars`, `research` | a run's variables (read and set) and its Research tab (list, what to read first with `digest`, cite, add as name/address/fact, dismiss) |
| `corpus_files`, `add_corpus_file`, `link_corpus_folder` | your files: list, add a CSV or text file with what document it is, search a folder (PolkaDot's output) where it is |
| `cache_stats`, `clear_cache`, `set_cache_ttl` | the cache |
| `search_site`, `read_site_page`, `nearby` | the Decaynet site, read-only |

## What an agent gets

On its first turn: its instructions, the subject's brief, the guides, the
rules for the subject's kind, `PLACE.md`, the sources handed to the run, the
bundle format card (writers and reviewers), the pipeline (planners), and how
to finish. Every turn: the conversation since its last
turn, the plan if it changed, and the bundle and images as they are now.
The exact wording is in `src/engine/prompts.ts`.

| Tool | |
|---|---|
| `decay_submit` | writers: the bundle becomes a revision (refused if it isn't valid JSON) |
| `decay_verdict` | reviewers: a verdict with findings (`path` in the bundle) and optional `todos` |
| `decay_plan`, `decay_answer`, `decay_brief` | planners, researchers and loop briefings finish with these |
| `decay_ask`, `decay_log` | pause for a human decision; read the whole conversation |
| `decay_read` | a file in the article folder, or one part of `bundle.json` by path (`pages[0].conditions`), or its outline |
| `decay_edit` | writers: change `bundle.json` by path (set, insert, remove, move; all or nothing, always valid JSON), or one passage of `images.md` |
| `decay_write` | writers: `bundle.json` or `images.md` whole (a first draft) |
| `decay_check` | the pipeline's checks on the files as they are |
| `decay_sources`, `decay_source`, `decay_fetch` | the source library and the cache |
| `decay_lookup` | DecayHarness's own sources: aerial photos, Street View, photographs, newspapers, historic maps, Wikipedia, Wikidata, surveys, parcels and their history, your files |
| `decay_vocabulary` | the site's ids, verbs, link-type kinds and fact units |
| `decay_search`, `decay_page`, `decay_nearby` | the Decaynet site, read-only |

## CLI

```
decayharness serve [--port 7319] [--articles DIR] [--backend opencode|mock|none] …
decayharness check bundle.json [--images images.md] [--site URL] [--min-words N] [--seed seed.json]
decayharness run article --title "Palace Theater" --brief @brief.md [--seed @page.json]
decayharness batch article --subjects @subjects.txt --name "Broadway"
decayharness batch nwi-rewrite --bundle @export.json --name "Rewrite queue"
decayharness bundle <run> -o palace-theater.json
decayharness export <run> [--with-bundle] -o conversation.md
decayharness mcp [--server URL] [--token T]     # MCP over stdio, forwarding to a running server
decayharness runs | models [words] | validate pipeline.yaml
```

`check` works offline on any bundle (the built-in vocabulary, or `--site`'s)
and exits non-zero when it fails, so it fits a script or CI.

## HTTP API

The UI's API, for scripts: `POST /api/runs` (with `slug`, `seed` or
`subject`), `GET /api/runs/:id/article?rev=N` (files and their check),
`PUT /api/runs/:id/article` (an edit), `GET /api/runs/:id/bundle.json`,
`/images.md`, `/place`, `POST /api/batches` (`style`, `subjects` or `bundle`, `groupSize`, `groups`),
`POST /api/batches/preview` (the articles, and with `groupSize` the groups),
`POST /api/batches/:id/start|cancel|rerun|retry|delete-stopped`, `POST /api/runs/:id/retry|rerun|model`,
`POST /api/runs/bulk` (`ids`, `action`: retry, rerun, model, cancel, delete or collect; `stop: true` with delete stops running ones first, `files: true` deletes their folders), `DELETE /api/runs/:id?stop=1&files=1`, `DELETE /api/batches/:id?runs=1&files=1` (the batch and every run in it), `POST /api/pipelines/:id/reset`,
`GET /api/export/bundle.json?batch=…` (or `?runs=a,b`; `&all=1` for unfinished
ones too), `GET /api/export/images.md`, `POST /api/check`, `POST /api/place`,
`GET /api/vocabulary`, `GET /api/site/bundle?slug=…`, `GET/POST /api/library`,
`GET /api/library/:id`, `PATCH /api/runs/:id/page`, `GET /api/cache`, `POST /api/cache/clear`,
`GET/PUT /api/runs/:id/vars` (`scope`, `vars`: a list, a value a line, or null to remove), `GET /api/runs/:id/research` (the results and the digest),
`POST /api/runs/:id/research/:hit` (`action`: cite, name, address, fact, dismiss, restore; `value`, `key`, `from`, `until`),
`GET /api/subjects?q=…`, `GET/PATCH /api/subjects/:id`, `POST /api/subjects/:id/marks` (`key`, `mark`: relevant, wrong, used or null), `POST /api/subjects/:id/runs` (`pipelineId`), `POST /api/runs/:id/research/:hit/mark` (`mark`),
`GET/POST /api/corpus`, `PUT/DELETE /api/corpus/:id`, `GET/POST/DELETE /api/corpus/links` (`path`, `collection`), `GET /api/corpus/:id/asset?path=…` (a listing's crop), `GET /api/corpus/search?q=…&match=person|business|address|text&collection=…`,
`GET/POST /api/maps` (the zip as the body, `content-type: application/zip`; `title`, `kind`, `year`, `citation`, `description`, `license`, `name` in the query), `POST /api/maps/link` (JSON: `url` and the same fields), `POST /api/maps/:id/refresh` (download again), `PATCH/DELETE /api/maps/:id`, `GET /api/maps/crops/:file`,
`GET /api/sources`, `POST /api/lookup` (`source`, `runId` or `q`/`lat`/`lon`/`address`, `save` for the run's dossier), and the
MCP endpoint `POST /mcp`.

## Architecture

```
src/core/     browser-safe: pipeline schema, YAML, graph checks; bundles, fuzzy dates,
              vocabulary, checks, images file, geometry, place context, batch inputs,
              filling pages in from templates and lookups (hydrate), skeleton articles (compose)
src/engine/   run state machine, scheduler (runs at once), article folders, revisions,
              batches, exports, prompts, the source library (FTS5), the HTTP cache, SQLite store,
              lookups and src/engine/sources (one module per kind of source)
src/backends/ OpenCode 2.x, the mock, and none (pipelines without agents)
src/server/   Hono API, SSE, the agents' MCP endpoint (decay_* tools), the control MCP server
web/          Svelte 5 UI: article renderer, Leaflet map, editors
guides/       the bundle format card, the per-kind rules and the research guides agents read
```

## Development

```sh
bun test                       # engine, checks, bundles, batches, grouping, questions, lookups, the fake site
bun run typecheck              # tsc + svelte-check
bun run dev                    # server with --watch
bun run dev:web                # Vite on :5173, proxied to :7319
node scripts/screenshots.mjs   # regenerate docs/screenshots (Playwright + Chromium)
```

The built-in vocabulary is the Decaynet NWI export of 2026-11-28; the
research guides come from the AutoResearch project's rules. The harness is
tested against scripted stand-ins for the Claude API, an OpenAI-style API and
OpenCode.
