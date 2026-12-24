import { join } from "node:path";
import type { PgAsyncDatabase, PgQueryResultHKT } from "drizzle-orm/pg-core";
import type { Config } from "../core/config.ts";
import { defaults } from "../core/defaults.ts";
import { errorMessage, isErrorWithCause } from "../core/errors.ts";
import { isRecord } from "../core/json.ts";
import type { relations } from "./relations.ts";

/** The migrations drizzle-kit generated from `schema.ts`. */
export const MIGRATIONS_DIR = join(import.meta.dirname, "../../drizzle");

/** What to do about a file system error of PGlite's, by its `errno`: WASI's numbers, not the host's. */
const REASON_BY_PGLITE_ERRNO: Readonly<Record<number, string>> = Object.freeze({
  2: "no permission. The folder and everything in it must belong to the user the server runs as",
  51: "no space left on the disk. Free some, then start again",
});

/** The Drizzle client, the same whichever of the two databases is under it. */
export type DatabaseClient = PgAsyncDatabase<PgQueryResultHKT, typeof relations>;

/** The server's own database: PGlite in the data dir, or the Postgres `DATABASE_URL` names. */
export interface Database {
  client: DatabaseClient;
  /**
   * Asks the database for an answer.
   *
   * @returns Once it has answered.
   * @throws If it fails, or takes longer than `defaults.databasePingTimeoutMs`.
   */
  ping(): Promise<void>;
  /**
   * Runs the work of a start while no other server does the same to this database.
   *
   * @typeParam T - What the work answers with.
   * @param work - The migrations, and whatever else must happen once.
   * @param [signal] - Gives up waiting for the other server. Work that has begun is finished.
   * @returns What `work` returned.
   */
  exclusively<T>(work: () => Promise<T>, signal?: AbortSignal): Promise<T>;
  /** Applies the migrations it has not had yet. */
  migrate(): Promise<void>;
  /** Closes the connections, and gives up the data dir. */
  close(): Promise<void>;
}

/**
 * Opens the database the config names, waiting for a Postgres that is still starting.
 *
 * @param config - Read for `databaseUrl` and `dataDir`.
 * @param onLost - Called if another process takes the PGlite dir over: stop writing at once.
 * @param [signal] - Gives up waiting for the database.
 * @returns The database, not yet migrated.
 * @throws If the database cannot be used, with what to do about it.
 */
export async function openDatabase(
  config: Pick<Config, "databaseUrl" | "dataDir">,
  onLost: (error: Error) => void,
  signal?: AbortSignal,
): Promise<Database> {
  // Only the driver in use is loaded.
  if (config.databaseUrl === null) {
    const { openPglite } = await import("./pglite.ts");
    return openPglite(config.dataDir, onLost, signal);
  }
  const { openPostgres } = await import("./postgres.ts");
  return openPostgres(config.databaseUrl, { signal });
}

/**
 * Makes a `Database.ping` of a query.
 *
 * @param query - The query to send.
 * @param [timeoutMs] - How long a caller waits, in milliseconds.
 * @returns The ping. Callers that overlap share one query.
 */
export function createPing(
  query: () => Promise<unknown>,
  timeoutMs: number = defaults.databasePingTimeoutMs,
): () => Promise<void> {
  let inFlight: Promise<unknown> | undefined;
  return async () => {
    inFlight ??= query().finally(() => {
      inFlight = undefined;
    });
    await withTimeLimit(inFlight, timeoutMs);
  };
}

/**
 * Waits for `work`, but not for ever.
 *
 * @typeParam T - What the work answers with.
 * @param work - What to wait for. It is not stopped, only no longer waited for.
 * @param timeoutMs - How long to wait, in milliseconds.
 * @returns What `work` resolved to.
 * @throws If the time runs out first.
 */
export async function withTimeLimit<T>(work: Promise<T>, timeoutMs: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(
      () => reject(new Error(`the database did not answer within ${timeoutMs} ms`)),
      timeoutMs,
    );
  });
  try {
    return await Promise.race([work, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Why a query failed, in the database's words.
 *
 * @param error - What was caught.
 * @returns The message of the error at the bottom of the chain.
 *
 * @remarks
 * Drizzle's own message is the SQL and its values.
 */
export function databaseReason(error: unknown): string {
  const isSeveral = error instanceof AggregateError && error.errors.length > 0;
  if (isSeveral) {
    return databaseReason(error.errors[0]);
  }
  if (isErrorWithCause(error)) {
    return databaseReason(error.cause);
  }
  return isPgliteFileError(error)
    ? (REASON_BY_PGLITE_ERRNO[error.errno] ?? `file system error ${error.errno}`)
    : errorMessage(error);
}

/**
 * Whether something caught is what PGlite throws when it cannot use a file.
 *
 * @param error - What was caught.
 * @returns True for its plain object, which is not an `Error` and has no message.
 */
function isPgliteFileError(error: unknown): error is { errno: number } {
  return isRecord(error) && error.name === "ErrnoError" && typeof error.errno === "number";
}
