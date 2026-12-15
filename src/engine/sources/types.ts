import type { BBox, Pos } from "../../core/geo";
import type { SourceKey } from "../../core/lookups";

/** What a lookup asks for, with the run's subject and place filled in where the caller gave nothing. */
export interface LookupQuery {
  /** Words to search for. */
  q?: string;
  /** The place: a point, and the subject's footprint box when known. */
  center?: Pos;
  bbox?: BBox;
  radius?: number;
  from?: number;
  to?: number;
  limit: number;
  /** Every argument as given (source-specific ones too), as strings. */
  args: Record<string, string>;
}

export interface LookupItem {
  title: string;
  /** A year, a year-month or a date. */
  date?: string;
  /** Where to read or see it (cited as the source's url). */
  url?: string;
  /** A picture of it that can be shown (and, where the licence allows, put in images.md). */
  image?: string;
  license?: string;
  author?: string;
  publisher?: string;
  /** What it says: an extract, an OCR snippet, a record's fields. */
  text?: string;
  /** A Decaynet source kind: newspaper, photograph, public_record, map… */
  kind?: string;
  /** Metres from the place, when it has a location. */
  distance?: number;
  data?: Record<string, unknown>;
  /**
   * What to cite when it isn't the result itself: a transcription cites the
   * document it was made from, with where in it (`p. 214`).
   */
  cite?: { title: string; kind?: string; url?: string; publisher?: string; published?: string; notes?: string; detail?: string };
}

export interface SourceResult {
  /** The query as the source understood it, for the dossier heading. */
  query: string;
  items: LookupItem[];
  notes?: string[];
}

export interface HttpResult {
  status: number;
  body: string;
  fromCache: boolean;
  /** Seconds the service asked to wait before trying again (Retry-After). */
  retryAfter?: number;
}

export interface LookupContext {
  /**
   * GET through the shared cache. `secret` is removed from the URL before it's
   * used as the cache key, so keys never land in the cache.
   */
  get(url: string, opts?: RequestOpts): Promise<HttpResult>;
  /** GET JSON; throws with the service's own message on an HTTP error. */
  json<T = any>(url: string, opts?: RequestOpts): Promise<T>;
  key(name: SourceKey): string | undefined;
  /** Add a note to the lookup's outcome (e.g. a page of results that couldn't be fetched). */
  note?(text: string): void;
  /**
   * Nothing is waiting on it (a search in the background): a page that fails is retried at length and
   * fetched in smaller pieces. Otherwise one quick retry, then the lookup says what failed.
   */
  patient?: boolean;
}

export interface RequestOpts {
  secret?: string;
  timeoutMs?: number;
  headers?: Record<string, string>;
}

/** What Wikimedia's API policy asks clients to send. */
export const WIKIMEDIA_HEADERS = { "user-agent": "DecayHarness/0.1 (local research tool; read-only)", "api-user-agent": "DecayHarness/0.1 (local research tool; read-only)" };

export type SourceImpl = (q: LookupQuery, ctx: LookupContext) => Promise<SourceResult>;

/** A lookup that can't be done as asked (no place, no key…): reported as such, not as a failure of the service. */
export class LookupRefused extends Error {}
