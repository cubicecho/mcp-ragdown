import { posix } from "node:path";
import type { Config } from "../core/config.ts";
import type { HookTrace } from "../hook/hook-context.ts";
import type { Hit } from "../indexing/store.ts";

/** Where a search came from. `/api/search` means the web UI. */
export type SearchEndpoint = "ragdown_recall" | "ragdown_context" | "/api/search";

/** A hit as the log keeps it: enough to judge the ranking again, none of the text. */
export interface LoggedHit {
  /** Relative to the docs dir, folder first, whichever endpoint returned it. */
  path: string;
  lines: [number, number];
  similarity: number;
  /** The fused score, comparable only within its own search. */
  score: number;
  sources: Hit["sources"];
}

/** One search: a `ragdown_recall`, a `ragdown_context` or one from the web UI. */
export interface SearchRecord {
  kind: "search";
  time: string;
  endpoint: SearchEndpoint;
  /** The endpoint's directory relative to the docs dir; `*` for the root endpoint. */
  scope: string;
  query: string;
  filters?: Record<string, string>;
  /** What search returned, in its order; for a hook call, before the gates. */
  hits: LoggedHit[];
  ms: number;
  /** For a hook call, what each of its gates did. */
  hook?: {
    skipped?: HookTrace["skipped"];
    min_score: number;
    seen: number;
    below_min_score: number;
    below_ratio: number;
    over_top_k: number;
    over_budget: number;
    injected: LoggedHit[];
  };
}

/** One `ragdown_read_doc`: read soon after a search that returned it, it is the hit having helped. */
export interface ReadRecord {
  kind: "read";
  time: string;
  scope: string;
  /** Relative to the docs dir, as `LoggedHit.path` is. */
  path: string;
}

export type QueryRecord = SearchRecord | ReadRecord;

/** Where the query log's records are kept: the database under `serve`, a file under `stdio`. */
export interface QueryLogStore {
  /**
   * Takes a record, without making the caller wait for it to be saved.
   *
   * @param record - The record.
   *
   * @remarks
   * Never throws: a record that cannot be saved is lost, and the log says so once.
   */
  append(record: QueryRecord): void;
  /**
   * Reads the log, the records just appended included.
   *
   * @returns Every record, oldest first.
   */
  records(): Promise<QueryRecord[]>;
  /** Deletes every record. */
  clear(): Promise<void>;
  /** Saves what is still to be saved, for a limited time. */
  close(): Promise<void>;
}

/**
 * The opt-in record of how search is used (`RAGDOWN_QUERY_LOG`, or the web UI's server settings):
 * every search and hook call with its hits, and every read. Never sent anywhere. Off, it writes
 * nothing.
 */
export class QueryLog {
  private readonly config: Pick<Config, "queryLog">;
  private readonly store: QueryLogStore;

  /**
   * @param config - Read for `queryLog` at every record, since a settings change updates it in place.
   * @param store - Where the records go.
   */
  constructor(config: Pick<Config, "queryLog">, store: QueryLogStore) {
    this.config = config;
    this.store = store;
  }

  /** Record a search, when the log is on. */
  search(record: Omit<SearchRecord, "kind" | "time">): void {
    if (this.config.queryLog) {
      this.store.append({ kind: "search", time: new Date().toISOString(), ...record });
    }
  }

  /** Record a read, when the log is on. */
  read(scope: string, path: string): void {
    if (this.config.queryLog) {
      this.store.append({ kind: "read", time: new Date().toISOString(), scope, path });
    }
  }

  /**
   * Reads the log, whether or not it is on.
   *
   * @returns Every record, oldest first.
   */
  records(): Promise<QueryRecord[]> {
    return this.store.records();
  }

  /** Delete every record, whether or not the log is on. */
  clear(): Promise<void> {
    return this.store.clear();
  }

  /** Save what is still to be saved. For a shutdown, once nothing searches any more. */
  close(): Promise<void> {
    return this.store.close();
  }
}

/**
 * A hit as the log keeps it.
 *
 * @param dir - the scope's directory relative to the docs dir, which the hit's path is relative
 *   to; undefined at the root endpoint, whose hits each name their folder.
 */
export function loggedHit(hit: Hit, dir: string | undefined): LoggedHit {
  return {
    path: docsPath(dir ?? hit.folder ?? "", hit.path),
    lines: [hit.lineStart, hit.lineEnd],
    similarity: round(hit.similarity),
    score: round(hit.score),
    sources: hit.sources,
  };
}

/** A path relative to the scope's directory, made relative to the docs dir. */
export function docsPath(dir: string, path: string): string {
  return dir ? posix.join(dir, path) : path;
}

/** What the log records of a hook call's trace. */
export function loggedTrace(
  trace: HookTrace,
  dir: string | undefined,
): NonNullable<SearchRecord["hook"]> {
  return {
    ...(trace.skipped ? { skipped: trace.skipped } : {}),
    min_score: trace.minScore,
    seen: trace.seen,
    below_min_score: trace.belowMinScore,
    below_ratio: trace.belowRatio,
    over_top_k: trace.overTopK,
    over_budget: trace.overBudget,
    injected: trace.injected.map((hit) => loggedHit(hit, dir)),
  };
}

/** Decimals a logged score is kept to. */
const LOGGED_DIGITS = 4;

const round = (value: number) => Number(value.toFixed(LOGGED_DIGITS));
