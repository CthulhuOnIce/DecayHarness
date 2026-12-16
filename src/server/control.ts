/**
 * DecayHarness as an MCP server for other agents and apps (Claude Desktop,
 * Claude Code, another agent): start and follow articles and batches,
 * answer what they ask, read and export their bundles, search and preload the
 * source library, manage the cache, and look things up on the Decaynet site.
 *
 * Served at POST /mcp (same network policy and token as the UI), and over
 * stdio by `decayharness mcp`, which forwards to a running server.
 */
import { runDigestMarkdown } from "../engine/digest";
import { itemsFromBundle, subjectsFromText } from "../core/batchitems";
import { parseBundleText } from "../core/bundle";
import { SEVERITIES, type Severity, checkBundle, formatReport } from "../core/checks";
import { CheckRulesSchema } from "../core/schema";
import { type BatchStyle, type Run, STOPPED, TERMINAL } from "../core/types";
import { describeVocabulary } from "../core/vocabulary";
import type { Engine } from "../engine/engine";
import { CACHE_KINDS, type CacheKind } from "../engine/cache";
import { COMMON_PARAMS, SOURCE_CATALOG } from "../core/lookups";
import type { SourceOrigin } from "../engine/library";
import type { McpServerDef } from "./mcp";

const S = (description: string, extra: object = {}) => ({ type: "string", description, ...extra });
const N = (description: string) => ({ type: "number", description });
const B = (description: string) => ({ type: "boolean", description });
const obj = (properties: Record<string, object>, required: string[] = []) => ({ type: "object", properties, required });
const RO = { readOnlyHint: true };

const DATED = { from: { type: "string" }, until: { type: "string" }, confidence: { type: "string" }, source: { type: "string", description: "A source's key in the bundle" } };
const rows = (props: Record<string, object>, what: string) => ({ type: "array", items: { type: "object", properties: { ...props, ...DATED } }, description: `${what}: the whole timeline (it replaces the current one)` });

export const CONTROL_TOOLS: McpServerDef["tools"] = [
  { name: "status", description: "What DecayHarness is doing: runs by status, what's waiting on a person, the library and the cache, the Decaynet site and limits.", inputSchema: obj({}), annotations: RO },
  { name: "list_pipelines", description: "The pipelines articles can run, with their descriptions.", inputSchema: obj({}), annotations: RO },
  {
    name: "list_articles",
    description: "Article runs, newest first, with status, stage, latest check, words and sources.",
    inputSchema: obj({ status: S("Only this status: queued, running, waiting, paused, succeeded, failed, cancelled"), batch: S("Only this batch's runs"), limit: N("Most to list (default 30)") }),
    annotations: RO,
  },
  {
    name: "get_article",
    description: "One article run: its status, latest check (with findings), revisions, the end of its conversation, and optionally the bundle itself.",
    inputSchema: obj({ run: S("Run id"), bundle: B("Include bundle.json and images.md"), revision: N("A revision number instead of the folder as it is now") }, ["run"]),
    annotations: RO,
  },
  {
    name: "start_article",
    description: "Start (or queue) one article: a subject and what's known about it, optionally starting from an existing site page or a bundle, with sources handed to the agents.",
    inputSchema: obj(
      {
        pipeline: S("Pipeline id (default: article)"),
        title: S("The subject, as a reader would name it"),
        brief: S("What it is, what's known, where to look (markdown)"),
        kind: S("A page kind: building, organization, person, event, media…"),
        address: S("For a place, or where a subject was"),
        slug: S("Rewrite this existing page of the Decaynet site"),
        seed: S("Start from this bundle (JSON text)"),
        sources: { type: "array", items: { type: "string" }, description: "Library source ids or URLs to hand the agents (URLs are fetched into the library)" },
        batch: S("Add it to this batch"),
        queue: B("Don't start it yet"),
        model: S("provider/model for its agents"),
      },
      ["title"],
    ),
  },
  {
    name: "start_batch",
    description:
      "Start many articles: subjects one a line ('Name | kind | address | notes') or a Decaynet export (one rewrite per page). style: parallel (a run each, several at once), grouped (grouped by what ties them: links, streets, places, names; one writer per group, the groups at once), together (one writer for all).",
    inputSchema: obj(
      {
        name: S("The batch's name"),
        pipeline: S("Pipeline id (default: article for parallel, group otherwise)"),
        style: S("parallel | grouped | together", { enum: ["parallel", "grouped", "together"] }),
        group_size: N("grouped: the most articles one writer takes (default 6)"),
        subjects: S("One subject a line"),
        bundle: S("A Decaynet export (JSON text): one rewrite per page"),
        notes: S("Added to every brief"),
        sources: { type: "array", items: { type: "string" }, description: "Library source ids or URLs for every article" },
        queue: B("Create the runs but don't start them"),
        model: S("provider/model for its agents"),
      },
      ["name"],
    ),
  },
  {
    name: "edit_article",
    description:
      "Edit a page's details by hand: its name, kind, summary, lifespan (from/until), article status, and its timelines (names, conditions, addresses, facts, links, tags). " +
      "Only the fields you give change; a list replaces that timeline. Saved as a revision the agents see. For a page that exists on the site, edited sections are marked to replace the site's on import.",
    inputSchema: obj(
      {
        run: S("Run id"),
        page: S("Which page of the bundle: its index (0 is the subject) or name; default the first"),
        name: S("The page's name now"),
        kind: S("A page kind id"),
        summary: S("One line"),
        from: S("When it began (Built / Founded / Born / Began…): 1925, 1920s, c. 1925"),
        until: S("When it ended; '' to clear"),
        confidence: S("Of the lifespan: confirmed, probable, approximate, speculative, disputed"),
        event_type: S("For an event"),
        status: S("Article status: draft, needs_review…"),
        names: rows({ name: { type: "string" }, type: { type: "string", description: "official, common, historic, alternate, nickname, misspelling" } }, "Names"),
        conditions: rows({ status: { type: "string", description: "A condition id" }, description: { type: "string" } }, "Conditions"),
        addresses: rows({ raw: { type: "string" } }, "Addresses"),
        facts: rows({ key: { type: "string" }, value: { type: "string" } }, "Facts"),
        links: rows({ predicate: { type: "string" }, target: { type: "string" }, direction: { type: "string", enum: ["out", "in"] }, target_kind: { type: "string" } }, "Links"),
        tags: { type: "array", items: { type: "string" } },
        keep_old_name: B("When renaming, keep the old name as a historic name (default true)"),
        note: S("What you changed (shown on the revision)"),
      },
      ["run"],
    ),
  },
  {
    name: "run_vars",
    description:
      "A run's variables (what its vars stages and stages' `vars` built: names, addresses, search terms…), and setting them by hand. " +
      "Give `set` to change them: a list of values per variable, null to remove one. Later stages see the change (`${name}`, for_each).",
    inputSchema: obj(
      {
        run: S("Run id"),
        scope: S("'' for the run (default); a subject's name in a run of several subjects"),
        set: { type: "object", description: "Variable → list of values (or null to remove it)", additionalProperties: { anyOf: [{ type: "array", items: { type: "string" } }, { type: "null" }] } },
      },
      ["run"],
    ),
  },
  {
    name: "research",
    description:
      "What a run's lookups found (its Research tab): every result once, with the stages and search terms that found it, and how clearly it names the subject or is at its address (relevance). " +
      "With digest: true, what to read first instead (RESEARCH.md): the directories' timeline by year, the editions that don't list it, the strongest results of each source. " +
      "With `hit` and `action`, use one: cite (its source goes into the bundle; answers with the [cite:…] to use), name / address / fact (added to the page, cited), dismiss, restore.",
    inputSchema: obj(
      {
        run: S("Run id"),
        hit: S("A result's id (from the list)"),
        digest: { type: "boolean", description: "What to read first, as Markdown" },
        action: { type: "string", enum: ["cite", "name", "address", "fact", "dismiss", "restore"] },
        value: S("The name, address or fact value (default: what the result says)"),
        key: S("A fact's key"),
        from: S("When it applies from"),
        until: S("When it applies until"),
        include_dismissed: B("List dismissed results too"),
      },
      ["run"],
    ),
  },
  { name: "batch_status", description: "A batch: every article's status and check, and what the export would hold.", inputSchema: obj({ batch: S("Batch id") }, ["batch"]), annotations: RO },
  { name: "list_batches", description: "Batches, newest first, with counts by status.", inputSchema: obj({}), annotations: RO },
  {
    name: "run_action",
    description:
      "start (queued: when a slot frees), start_now (ignore the limit), pause (after this stage), interrupt, resume, or cancel a run. " +
      "For a failed or cancelled run: retry (pick up where it stopped, keeping its article and conversation, with fresh limits), retry_from_start (the same, from the first stage), or rerun (a fresh run of the same article). " +
      "retry and rerun take an optional model to switch to.",
    inputSchema: obj(
      {
        run: S("Run id"),
        action: S("start | start_now | pause | interrupt | resume | cancel | retry | retry_from_start | rerun", { enum: ["start", "start_now", "pause", "interrupt", "resume", "cancel", "retry", "retry_from_start", "rerun"] }),
        model: S("retry/rerun: provider/model to switch to ('' for the pipeline's)"),
        variant: S("The model's variant"),
        all_stages: B("The model also replaces models stages name for themselves"),
      },
      ["run", "action"],
    ),
  },
  {
    name: "switch_model",
    description: "Put runs on another model (or back on their pipeline's with model ''). Queued runs are rebuilt; started ones keep their history and their agents start fresh sessions on it from the next stage. Not for succeeded runs (rerun those).",
    inputSchema: obj({ runs: { type: "array", items: { type: "string" }, description: "Run ids" }, model: S("provider/model, or '' for the pipeline's"), variant: S("The model's variant"), all_stages: B("Also replace models stages name for themselves") }, ["runs", "model"]),
  },
  {
    name: "delete_articles",
    description: "Delete runs (succeeded, failed, cancelled or queued; with stop, also those still running or waiting, stopped first): their conversations and revisions, and with files their article folders. With status (e.g. failed, cancelled, or 'stopped' for both) and no runs, deletes every run with that status, in a batch if given.",
    inputSchema: obj({ runs: { type: "array", items: { type: "string" } }, status: S("failed | cancelled | stopped (both) | succeeded | queued"), batch: S("With status: only this batch's runs"), files: B("Also delete their article folders"), stop: B("Stop runs still running or waiting, then delete them too") }),
    annotations: { destructiveHint: true },
  },
  {
    name: "collect_articles",
    description: "Gather runs into a new batch (they leave the batch they were in), e.g. every failed run, to retry, rerun or export them together. Give runs, or a status (failed, cancelled, stopped).",
    inputSchema: obj({ runs: { type: "array", items: { type: "string" } }, status: S("failed | cancelled | stopped (both)"), name: S("The new batch's name") }),
  },
  {
    name: "batch_action",
    description:
      "start (queue every not-started run), cancel (every unfinished run), rerun (a fresh run for each failed or cancelled one), retry (pick each failed or cancelled run up where it stopped), or delete_stopped (delete the failed and cancelled runs). rerun and retry take an optional model.",
    inputSchema: obj(
      {
        batch: S("Batch id"),
        action: S("start | cancel | rerun | retry | delete_stopped", { enum: ["start", "cancel", "rerun", "retry", "delete_stopped"] }),
        model: S("rerun/retry: provider/model to switch to"),
        variant: S("The model's variant"),
        all_stages: B("The model also replaces models stages name for themselves"),
        files: B("delete_stopped: also delete their article folders"),
      },
      ["batch", "action"],
    ),
  },
  { name: "waiting", description: "Everything waiting on a person: agents' questions (with suggested answers), approval gates, permission requests.", inputSchema: obj({}), annotations: RO },
  { name: "answer", description: "Answer an agent's question (its ask id from `waiting`). The agent continues with it.", inputSchema: obj({ ask: S("Ask id"), answer: S("The answer") }, ["ask", "answer"]) },
  {
    name: "decide",
    description: "Approve or send back at an approval gate, or answer a stage that asks a person (its ask id and form from `waiting`: pick a choice, type text, tick values).",
    inputSchema: obj(
      {
        ask: S("Ask id"),
        approve: B("A gate: true approves, false sends it back. An ask: the first choice, or the last (give `choice` instead)"),
        comment: S("Shown to the agents; when sending back, what to fix"),
        choice: S("An ask's choice: one of its form's choices (default: the first)"),
        text: S("An ask's box: what to type (one value a line)"),
        picked: { type: "array", items: { type: "string" }, description: "An ask's list: the values to tick (of its form's pick.options)" },
      },
      ["ask"],
    ),
  },
  { name: "comment", description: "Post a comment to a run's conversation; every agent sees it on its next turn.", inputSchema: obj({ run: S("Run id"), text: S("The comment (markdown)") }, ["run", "text"]) },
  {
    name: "check_bundle",
    description: "Check any bundle the way a check stage does (the site's vocabulary, citations, dates, timelines, rules).",
    inputSchema: obj({ bundle: S("Bundle JSON text"), images: S("Optional images.md"), rules: { type: "object", description: "Optional rules: min_words, min_domains, require_source_kinds, fail_on…" } }, ["bundle"]),
    annotations: RO,
  },
  {
    name: "export_bundle",
    description: "Finished articles as one Decaynet import bundle (JSON text): a batch's succeeded runs, or the runs you list.",
    inputSchema: obj({ batch: S("Batch id"), runs: { type: "array", items: { type: "string" }, description: "Run ids instead of a batch" }, all: B("With a batch: every run that has an article, finished or not") }),
    annotations: RO,
  },
  {
    name: "search_sources",
    description: "Search the source library (every source articles used, preloaded or fetched; full text), best first.",
    inputSchema: obj({ query: S("Words to find"), kind: S("Only this source kind"), limit: N("Most to list (default 15)") }, ["query"]),
    annotations: RO,
  },
  { name: "read_source", description: "A library source's details and saved text, 8,000 characters at a time.", inputSchema: obj({ id: S("Source id"), offset: N("Where to start") }, ["id"]), annotations: RO },
  {
    name: "corpus_files",
    description: "Your own files the `corpus` source searches (CSV and text, in collections), with what each was made from and how many rows or lines it has.",
    inputSchema: obj({}),
    annotations: RO,
  },
  {
    name: "link_corpus_folder",
    description:
      "Search a folder on the server where it is: a PolkaDot output folder (a scanned city directory, every listing parsed, with crops), a folder of them, or any folder of CSV and text files. " +
      "Every lookup of the `corpus` source then searches it. With remove: true, stop searching it.",
    inputSchema: obj({ path: S("The folder's path on the server"), collection: S("A collection name for it (default: the folder's name)"), remove: { type: "boolean", description: "Unlink it instead" } }, ["path"]),
  },
  {
    name: "add_corpus_file",
    description:
      "Add a file to the corpus (or replace one of the same name): a CSV of a directory or census transcription, or text (OCR, notes). " +
      "Say what document it was made from (title, kind, published, url): results cite that document, with the page, never the file. " +
      "CSV columns are guessed from the header (Name, Address, Year, Page, Note); give `columns` to say otherwise.",
    inputSchema: obj(
      {
        name: S("File name (e.g. polk-1925-broadway.csv)"),
        content: S("The file's text"),
        collection: S("A collection (folder) to put it in, e.g. directories (default files)"),
        title: S("The document it transcribes, e.g. Polk's Gary City Directory 1925"),
        kind: S("Its source kind: directory, census, newspaper, public_record…"),
        published: S("When the document was published (a year)"),
        url: S("Where the document is (a scan)"),
        publisher: S("Its publisher"),
        names: { type: "string", enum: ["person", "business", "auto"], description: "What its names are (default auto)" },
        columns: { type: "object", description: "Column roles: { name, address, year, page, note } → header names", additionalProperties: { type: "string" } },
      },
      ["name", "content", "title"],
    ),
  },
  {
    name: "add_sources",
    description:
      "Preload the library so agents don't research it again: URLs (fetched through the cache, their text saved), entries ({ title, url, kind, author, publisher, published, notes, text }), or a bundle's sources. Hand them to runs with start_article/start_batch `sources`.",
    inputSchema: obj({
      urls: { type: "array", items: { type: "string" } },
      sources: { type: "array", items: { type: "object" }, description: "Source entries; `text` is the content to save (a transcription, notes, an OCR)" },
      bundle: S("A bundle (JSON text) whose sources to add"),
      tags: { type: "array", items: { type: "string" } },
    }),
  },
  { name: "remove_source", description: "Remove a source from the library (articles that cited it keep their own copies).", inputSchema: obj({ id: S("Source id") }, ["id"]) },
  { name: "library_stats", description: "How big the library is, by origin and kind.", inputSchema: obj({}), annotations: RO },
  { name: "fetch_page", description: "Read a web page through the cache (and keep it in the library).", inputSchema: obj({ url: S("http(s) URL"), offset: N("Where to start in the text"), refresh: B("Fetch again even if cached") }, ["url"]) },
  {
    name: "list_sources",
    description: "The sources lookups can use (aerial photos, Street View, photographs, newspapers, Wikipedia, Wikidata, historic surveys, parcels): what each needs, whether it's turned on, and whether its key is set.",
    inputSchema: obj({}),
    annotations: RO,
  },
  {
    name: "lookup",
    description:
      "Look something up in one of DecayHarness's sources (list_sources). For a run, leave out q/lat/lon to use its subject's name and place; the results are also added to its DOSSIER.md. Citable results are saved to the library.",
    inputSchema: obj(
      {
        source: S(`Which source: ${SOURCE_CATALOG.map((s) => s.id).join(", ")}. Several: separate with commas. "list" describes them.`),
        run: S("Optional: a run id, for its subject and place"),
        ...Object.fromEntries(Object.entries(COMMON_PARAMS).map(([k, d]) => [k, ["lat", "lon", "radius", "from", "to", "limit"].includes(k) ? N(d) : S(d)])),
        address: S("Optional: an address to place the lookup at (geocoded)"),
        params: { type: "object", description: "The source's own options" },
      },
    ),
    annotations: RO,
  },
  { name: "cache_stats", description: "The cache by kind (site: the Decaynet API; web: pages and preloads): entries, size, hits, freshness.", inputSchema: obj({}), annotations: RO },
  {
    name: "clear_cache",
    description: "Drop cached responses: of a kind, older than some hours, matching a URL, only the expired ones, or everything.",
    inputSchema: obj({ kind: S("site | web", { enum: CACHE_KINDS }), older_than_hours: N("Only entries older than this"), url: S("Only URLs containing this"), expired: B("Only entries past their freshness") }),
  },
  { name: "set_cache_ttl", description: "How long cached responses stay fresh, in hours, by kind (0: don't cache).", inputSchema: obj({ site: N("Decaynet site API"), web: N("Web pages and preloads") }) },
  { name: "search_site", description: "Pages on the Decaynet site by any name they've had.", inputSchema: obj({ query: S("A name or part of one"), kinds: { type: "array", items: { type: "string" } } }, ["query"]), annotations: RO },
  { name: "read_site_page", description: "A page of the Decaynet site, as a bundle.", inputSchema: obj({ slug: S("Its slug") }, ["slug"]), annotations: RO },
  { name: "nearby", description: "What the Decaynet site's map shows around a point in a year: streets, the pages covering the spot, neighbours.", inputSchema: obj({ lon: N("Longitude"), lat: N("Latitude"), year: S("A year or YYYY-MM-DD"), radius: N("Meters (default 200)") }, ["lon", "lat"]), annotations: RO },
  { name: "vocabulary", description: "The site's ids for kinds, conditions, link types, facts, statuses and source kinds.", inputSchema: obj({}), annotations: RO },
  {
    name: "settings",
    description: "Read the settings, or change some: maxConcurrent (runs at once), decaynetUrl (read-only site), siteName, defaultModel, maxCostUsd.",
    inputSchema: obj({ maxConcurrent: N("Runs at once"), decaynetUrl: S("The Decaynet site, or '' to unset"), siteName: S("The site's name in exported bundles"), defaultModel: S("provider/model"), maxCostUsd: N("Cost cap per run") }),
  },
];

export const CONTROL_SERVER: McpServerDef = {
  name: "decayharness",
  title: "DecayHarness",
  tools: CONTROL_TOOLS,
  instructions:
    "DecayHarness writes Decaynet wiki articles (page bundles) with pipelines of agents, many at once. Start articles or batches, follow them (list_articles, get_article, batch_status), answer what they ask (waiting, answer, decide), " +
    "and export what's finished as one Decaynet import bundle. Preload the source library (add_sources) and hand sources to runs to save research; the library and the cache are shared by every run.",
};

const j = (v: unknown) => JSON.stringify(v, null, 2);
const short = (r: Run) => ({
  id: r.id,
  title: r.title,
  status: r.status === "queued" && r.meta?.autoStart ? "queued (waiting for a slot)" : r.status,
  stage: r.stage,
  pipeline: r.pipelineId,
  batch: r.batchId,
  check: r.meta?.lastCheck ? { ok: r.meta.lastCheck.ok, words: r.meta.lastCheck.words, sources: r.meta.lastCheck.sources, serious: r.meta.lastCheck.counts.blocker + r.meta.lastCheck.counts.major } : null,
  costUsd: Number(r.costUsd.toFixed(4)),
  error: r.error,
});

export function controlCall(engine: Engine): (name: string, args: Record<string, unknown>) => Promise<string> {
  const str = (v: unknown) => (v === undefined || v === null ? "" : String(v)).trim();
  const run = (id: unknown) => {
    const r = engine.store.getRun(str(id));
    if (!r) throw new Error(`no run "${str(id)}"`);
    return r;
  };
  const modelArgs = (a: Record<string, unknown>) => (a.model !== undefined ? { model: str(a.model) || null, variant: str(a.variant) || null, allStages: a.all_stages === true } : {});
  /** Run ids by status ("stopped": failed and cancelled), optionally in one batch. */
  const byStatus = (a: Record<string, unknown>) => {
    const st = str(a.status);
    if (!st) return [];
    const want = st === "stopped" ? STOPPED : [st];
    return (a.batch ? engine.store.runsInBatch(str(a.batch)) : engine.store.listRuns(100_000)).filter((r) => want.includes(r.status)).map((r) => r.id);
  };
  const list = (v: unknown) => (Array.isArray(v) ? v.map((x) => String(x).trim()).filter(Boolean) : typeof v === "string" && v.trim() ? v.split(/[\n,]/).map((x) => x.trim()).filter(Boolean) : []);

  return async (raw, a) => {
    const name = raw.replace(/^decayharness[_.]/, "");
    switch (name) {
      case "status": {
        const runs = engine.store.listRuns(1000);
        const by: Record<string, number> = {};
        for (const r of runs) by[r.status] = (by[r.status] ?? 0) + 1;
        const waiting = runs.flatMap((r) => engine.store.openAsks(r.id)).length;
        const s = engine.settings.get();
        return j({
          runs: by,
          waitingOnYou: waiting,
          runsAtOnce: engine.maxConcurrent(),
          decaynetSite: s.decaynetUrl ?? null,
          vocabulary: (await engine.vocabulary()).origin,
          library: engine.library.stats(),
          cache: engine.cache.stats(),
          backend: engine.backend.name,
        });
      }
      case "list_pipelines":
        return j(engine.pipelines.list().map((p) => ({ id: p.id, name: p.name, description: p.description, valid: p.valid })));
      case "list_articles": {
        let rs = a.batch ? engine.store.runsInBatch(str(a.batch)) : engine.store.listRuns(500);
        if (a.status) rs = rs.filter((r) => r.status === str(a.status));
        return j(rs.slice(0, Number(a.limit) || 30).map(short));
      }
      case "get_article": {
        const r = run(a.run);
        const d = engine.detail(r.id)!;
        const files = r.workspace || a.revision !== undefined ? engine.articleFiles(r, a.revision !== undefined ? Number(a.revision) : undefined) : null;
        const report = files?.bundle ? await engine.checkRun(r, engine.rulesFor(pipelineOf(r)), files, "cached") : null;
        const tail = d.log
          .filter((e) => e.kind !== "transition")
          .slice(-10)
          .map((e) => `[${e.kind}${e.outcome ? `:${e.outcome}` : ""}] ${e.author}: ${e.body.slice(0, 400)}`);
        return [
          j({ ...short(r), folder: r.workspace || null, revisions: d.revisions.map((x) => ({ n: x.n, stage: x.stage, words: x.words, sources: x.sources, summary: x.summary })), waiting: d.asks.filter((x) => !x.resolved).map((x) => ({ ask: x.id, kind: x.kind, title: x.title })) }),
          report ? `## Check\n\n${formatReport(report, { max: 40 })}` : "",
          `## Conversation (last entries)\n\n${tail.join("\n\n")}`,
          a.bundle && files ? `## bundle.json\n\n${files.bundle}\n\n## images.md\n\n${files.images || "(none)"}` : "",
        ]
          .filter(Boolean)
          .join("\n\n");
      }
      case "start_article": {
        const title = str(a.title);
        if (!title) throw new Error("title is required");
        let seed: unknown;
        if (str(a.slug)) seed = await engine.siteBundle(str(a.slug));
        else if (str(a.seed)) {
          const p = parseBundleText(str(a.seed));
          if (!p.bundle) throw new Error(`the seed bundle is ${p.error}`);
          seed = p.bundle;
        }
        const r = await engine.createRun({
          pipelineId: str(a.pipeline) || "article",
          title,
          issue: str(a.brief),
          deferred: a.queue === true,
          batchId: str(a.batch) || null,
          model: str(a.model) || undefined,
          seed,
          sources: list(a.sources),
          subjects: [{ name: title, ...(str(a.kind) ? { kind: str(a.kind) } : {}), ...(str(a.address) ? { address: str(a.address) } : {}) }],
        });
        return j(short(r));
      }
      case "start_batch": {
        const style = (str(a.style) || "parallel") as BatchStyle;
        if (!["parallel", "grouped", "together"].includes(style)) throw new Error("style is parallel, grouped or together");
        let drafts;
        if (str(a.bundle)) {
          const p = parseBundleText(str(a.bundle));
          if (!p.bundle) throw new Error(`the bundle is ${p.error}`);
          drafts = itemsFromBundle(p.bundle);
        } else drafts = subjectsFromText(str(a.subjects), (await engine.vocabulary()).kinds.map((k) => k.id));
        const res = await engine.createBatch({
          name: str(a.name),
          pipelineId: str(a.pipeline) || (style === "parallel" ? "article" : "group"),
          groupSize: a.group_size !== undefined ? Number(a.group_size) : undefined,
          style,
          notes: str(a.notes),
          model: str(a.model) || undefined,
          items: drafts.map((d) => ({ title: d.title, issue: d.issue, seed: d.seed, subject: d.subject })),
          sources: list(a.sources),
          start: a.queue !== true,
        });
        return j({ batch: res.batch.id, name: res.batch.name, style, runs: res.runs.map(short), skipped: res.errors });
      }
      case "edit_article": {
        const { run: id, keep_old_name, note, ...fields } = a;
        const res = engine.editPage(run(id).id, fields, { keepOldName: keep_old_name !== false, note: str(note) || undefined });
        if (!res.changed.length) return "Nothing changed.";
        const f = engine.articleFiles(res.run);
        const r = await engine.checkRun(res.run, engine.rulesFor(pipelineOf(res.run)), f);
        return [`Changed ${res.changed.join(", ")}; saved as revision ${engine.store.revision(res.run.id)?.n}.`, ...res.notes, "", formatReport(r, { max: 20 })].join("\n");
      }
      case "run_vars": {
        const id = run(a.run).id;
        if (a.set && typeof a.set === "object") engine.setRunVariables(id, str(a.scope) ?? "", a.set as Record<string, string[] | null>, "mcp");
        return j(engine.runVariables(id));
      }
      case "research": {
        const id = run(a.run).id;
        if (a.hit && a.action) {
          const r = engine.researchAction(id, str(a.hit)!, a.action as "cite", { value: str(a.value) || undefined, key: str(a.key) || undefined, from: str(a.from) || undefined, until: str(a.until) || undefined });
          return [r.changes.length ? `Changed: ${r.changes.join("; ")}.` : "Nothing new in the article.", r.cite ? `Cite it as ${r.cite}.` : ""].filter(Boolean).join(" ");
        }
        if (a.digest === true) return runDigestMarkdown(engine.store.getRun(id)!.title, engine.researchDigests(id));
        const hits = engine.research(id).filter((h) => a.include_dismissed || !h.dismissed);
        return j(hits.map((h) => ({ id: h.id, source: h.source, subject: h.subject, terms: h.terms, title: h.item.title, date: h.item.date, url: h.item.url, text: h.item.text?.slice(0, 400), score: h.score, relevance: h.relevance, matches: h.relevanceWhy, cited: h.cited, used: h.used, dismissed: h.dismissed })));
      }
      case "list_batches":
        return j(
          engine.store.listBatches().map((b) => {
            const rs = engine.store.runsInBatch(b.id);
            const by: Record<string, number> = {};
            for (const r of rs) by[r.status] = (by[r.status] ?? 0) + 1;
            return { id: b.id, name: b.name, style: b.style, pipeline: b.pipelineId, runs: by };
          }),
        );
      case "batch_status": {
        const b = engine.store.getBatch(str(a.batch));
        if (!b) throw new Error("no such batch");
        const rs = engine.store.runsInBatch(b.id);
        const exp = engine.exportBundle(rs.filter((r) => r.status === "succeeded").map((r) => r.id));
        return j({ batch: b, runs: rs.map(short), export: { pages: exp.bundle.pages.length, sources: exp.bundle.sources?.length ?? 0, notes: exp.notes } });
      }
      case "run_action": {
        const r = run(a.run);
        const act = str(a.action);
        const m = modelArgs(a);
        const out =
          act === "start" ? await engine.startRun(r.id)
          : act === "start_now" ? await engine.startRun(r.id, { force: true })
          : act === "pause" ? engine.pause(r.id)
          : act === "interrupt" ? engine.pause(r.id, true)
          : act === "resume" ? engine.resume(r.id)
          : act === "cancel" ? await engine.cancel(r.id)
          : act === "retry" ? await engine.retry(r.id, m)
          : act === "retry_from_start" ? await engine.retry(r.id, { ...m, fromStart: true })
          : act === "rerun" ? await engine.rerun(r.id, m)
          : null;
        if (!out) throw new Error("action is start, start_now, pause, interrupt, resume, cancel, retry, retry_from_start or rerun");
        return j(short(out));
      }
      case "batch_action": {
        const id = str(a.batch);
        const act = str(a.action);
        if (act === "start") return j({ queued: await engine.startBatch(id) });
        if (act === "cancel") return j({ cancelled: await engine.cancelBatch(id) });
        if (act === "rerun") return j((await engine.rerunFailed(id, true, modelArgs(a))).map(short));
        if (act === "retry") {
          const res = await engine.retryBatch(id, modelArgs(a));
          return j({ retried: res.retried.map(short), errors: res.errors });
        }
        if (act === "delete_stopped") {
          if (!engine.store.getBatch(id)) throw new Error("no such batch");
          return j(await engine.deleteRuns(engine.store.runsInBatch(id).filter((r) => STOPPED.includes(r.status)).map((r) => r.id), { files: a.files === true }));
        }
        throw new Error("action is start, cancel, rerun, retry or delete_stopped");
      }
      case "switch_model": {
        const ids = list(a.runs);
        if (!ids.length) throw new Error("runs is required");
        const res = await engine.bulk(ids, "model", { model: str(a.model) || null, variant: str(a.variant) || null, allStages: a.all_stages === true });
        return j({ switched: res.done.map(short), errors: res.errors });
      }
      case "delete_articles": {
        const ids = list(a.runs).length ? list(a.runs) : byStatus(a);
        if (!ids.length) throw new Error("nothing to delete: give runs, or a status that matches some");
        return j(await engine.deleteRuns(ids, { files: a.files === true, stop: a.stop === true }));
      }
      case "collect_articles": {
        const ids = list(a.runs).length ? list(a.runs) : byStatus(a);
        if (!ids.length) throw new Error("nothing to collect: give runs, or a status that matches some");
        const { batch, moved } = engine.collect(ids, str(a.name) || undefined);
        return j({ batch: batch.id, name: batch.name, runs: moved.map(short) });
      }
      case "waiting": {
        const out = [];
        for (const r of engine.store.listRuns(1000)) {
          if (TERMINAL.includes(r.status)) continue;
          for (const x of engine.store.openAsks(r.id))
            out.push({ ask: x.id, kind: x.kind, run: r.id, article: r.title, stage: x.stage, question: x.body, context: x.data?.context ?? undefined, options: x.data?.options ?? undefined, form: x.data?.form ?? undefined });
        }
        return out.length ? j(out) : "Nothing is waiting on you.";
      }
      case "answer":
        engine.answerQuestion(str(a.ask), str(a.answer));
        return "Answered; the agent continues.";
      case "decide": {
        const form = engine.store.getAsk(str(a.ask))?.data?.form;
        if (!form && typeof a.approve !== "boolean") throw new Error("a gate needs approve: true or false");
        const response = a.choice !== undefined || a.text !== undefined || a.picked !== undefined ? { ...(a.choice !== undefined ? { choice: str(a.choice) } : {}), ...(a.text !== undefined ? { text: str(a.text) } : {}), ...(Array.isArray(a.picked) ? { picked: (a.picked as unknown[]).map(String) } : {}) } : undefined;
        const ask = engine.decideGate(str(a.ask), a.approve !== false, str(a.comment), response);
        return ask.data?.form ? "Answered; the run continues." : a.approve === true ? "Approved." : "Sent back.";
      }
      case "comment":
        engine.comment(run(a.run).id, str(a.text));
        return "Posted.";
      case "check_bundle": {
        const { fail_on, ...rest } = (a.rules ?? {}) as Record<string, unknown>;
        if (fail_on !== undefined && !(SEVERITIES as readonly string[]).includes(String(fail_on))) throw new Error(`fail_on must be one of ${SEVERITIES.join(", ")}`);
        const rules = { ...CheckRulesSchema.parse(rest), ...(fail_on ? { fail_on: fail_on as Severity } : {}), ...(str(a.images) ? {} : { images: "off" as const }) };
        return formatReport(checkBundle({ bundle: str(a.bundle), images: str(a.images), vocabulary: await engine.vocabulary(), rules }), { max: 200 });
      }
      case "export_bundle": {
        const ids = list(a.runs).length ? list(a.runs) : a.batch ? engine.store.runsInBatch(str(a.batch)).filter((r) => (a.all === true ? !!r.workspace : r.status === "succeeded")).map((r) => r.id) : [];
        if (!ids.length) throw new Error("nothing to export: give a batch (with finished runs) or runs");
        const { bundle, notes, skipped } = engine.exportBundle(ids);
        return `${notes.length || skipped.length ? `${[...notes, ...skipped.map((s) => `Skipped ${s.title}: ${s.why}`)].join("\n")}\n\n` : ""}${JSON.stringify(bundle, null, 2)}`;
      }
      case "search_sources": {
        const hits = engine.library.search(str(a.query), { kind: str(a.kind) || undefined, limit: Number(a.limit) || 15 });
        return j(hits.map((h) => ({ ...h.source, snippet: h.snippet, usedBy: h.usedBy })));
      }
      case "read_source":
        return engine.readSourceTool(str(a.id), Number(a.offset) || 0);
      case "corpus_files":
        return j({ ...engine.corpus.stats(), files: engine.corpus.list().map((f) => ({ id: f.id, collection: f.collection, path: f.path, type: f.type, units: f.units, described: f.described, meta: f.meta, columns: f.columns })) });
      case "link_corpus_folder": {
        if (a.remove === true) return engine.corpus.unlink(str(a.path)!) ? `No longer searching ${str(a.path)}.` : `${str(a.path)} wasn't linked.`;
        const l = engine.corpus.link(str(a.path)!, str(a.collection) || undefined);
        const files = engine.corpus.list().filter((f) => f.collection === l.collection);
        return `Searching ${l.path} as ${l.collection}: ${files.map((f) => `${f.path} (${f.units} rows${f.meta.polkadot ? `, ${f.meta.title}` : ""})`).join("; ") || "no CSV or text files found yet"}.`;
      }
      case "add_corpus_file": {
        const meta = Object.fromEntries(["title", "kind", "published", "url", "publisher", "names", "columns"].filter((k) => a[k] !== undefined && a[k] !== "").map((k) => [k, a[k]]));
        const f = engine.corpus.add({ collection: str(a.collection) || undefined, name: str(a.name)!, content: String(a.content ?? ""), meta: meta as never });
        return `Added ${f.path}: ${f.units} ${f.type === "table" ? "rows" : "lines or paragraphs"}${f.meta.columns ? `, columns ${JSON.stringify(f.meta.columns)}` : ""}. Search it with lookup (source "corpus").`;
      }
      case "add_sources": {
        const tags = list(a.tags);
        const added = await engine.preload([...list(a.urls), ...((Array.isArray(a.sources) ? a.sources : []) as never[])], tags);
        let fromBundle = 0;
        if (str(a.bundle)) {
          const p = parseBundleText(str(a.bundle));
          if (!p.bundle) throw new Error(`the bundle is ${p.error}`);
          fromBundle = engine.library.harvest(p.bundle, null, "preload");
        }
        return j({ added: added.map((s) => ({ id: s.id, title: s.title, url: s.url, textLength: s.textLength })), fromBundle, library: engine.library.stats() });
      }
      case "remove_source":
        return engine.library.remove(str(a.id)) ? "Removed." : "No such source.";
      case "library_stats":
        return j(engine.library.stats());
      case "fetch_page":
        return engine.fetchTool(null, str(a.url), Number(a.offset) || 0, a.refresh === true);
      case "list_sources":
        return j(engine.lookups.catalog().map(({ id, title, needs, key, keySet, enabled, coverage, license }) => ({ id, title, needs, key, keySet, enabled, coverage, license })));
      case "lookup": {
        const { run: runId, ...rest } = a;
        const r = runId ? engine.store.getRun(str(runId)) : null;
        if (runId && !r) throw new Error(`no run ${str(runId)}`);
        return engine.lookupTool(r ?? null, rest);
      }
      case "cache_stats":
        return j(engine.cache.stats());
      case "clear_cache": {
        const kind = str(a.kind) as CacheKind;
        if (kind && !CACHE_KINDS.includes(kind)) throw new Error("kind is site or web");
        const n = engine.cache.clear({ kind: kind || undefined, olderThanHours: a.older_than_hours !== undefined ? Number(a.older_than_hours) : undefined, url: str(a.url) || undefined, expired: a.expired === true });
        return `Removed ${n} cached response${n === 1 ? "" : "s"}.`;
      }
      case "set_cache_ttl": {
        const cur = engine.settings.get().cacheTtlHours ?? {};
        const next = { ...cur, ...(a.site !== undefined ? { site: Number(a.site) } : {}), ...(a.web !== undefined ? { web: Number(a.web) } : {}) };
        engine.updateSettings({ ...engine.settings.get(), cacheTtlHours: next });
        return j(engine.cache.stats().map((s) => ({ kind: s.kind, ttlHours: s.ttlHours })));
      }
      case "search_site":
        return engine.siteSearch(str(a.query), a.kinds);
      case "read_site_page":
        return engine.sitePage(str(a.slug));
      case "nearby":
        return engine.nearby(null, a);
      case "vocabulary":
        return describeVocabulary(await engine.vocabulary());
      case "settings": {
        const keys = ["maxConcurrent", "decaynetUrl", "siteName", "defaultModel", "maxCostUsd"] as const;
        const patch = Object.fromEntries(keys.filter((k) => a[k] !== undefined).map((k) => [k, a[k] === "" ? null : a[k]]));
        return j(Object.keys(patch).length ? engine.updateSettings({ ...engine.settings.get(), ...patch }) : engine.settings.public());
      }
      default:
        throw new Error(`unknown tool ${raw}`);
    }
  };

  function pipelineOf(r: Run) {
    return engineLoad(r.pipelineYaml);
  }
}

import { loadPipeline } from "../core/yamlio";
function engineLoad(yaml: string) {
  const { pipeline } = loadPipeline(yaml);
  if (!pipeline) throw new Error("the run's pipeline snapshot is invalid");
  return pipeline;
}

export type { SourceOrigin };
