import { setTimeout as delay } from "node:timers/promises";
import { drizzle } from "drizzle-orm/postgres-js";
import { migrate } from "drizzle-orm/postgres-js/migrator";
import postgres, { type Sql } from "postgres";
import { defaults } from "../core/defaults.ts";
import { errorMessage } from "../core/errors.ts";
import { isRecord } from "../core/json.ts";
import { createPing, type Database, databaseReason, MIGRATIONS_DIR } from "./client.ts";

/** The first Postgres with `uuidv7()` built in. */
const MIN_POSTGRES_MAJOR = 18;
/** `server_version_num` is the major version times this, plus the minor. */
const VERSION_NUM_PER_MAJOR = 10_000;
/** The advisory lock a start holds. The same in every version, so two versions cannot overlap. */
const BOOT_LOCK = "mcp-ragdown:boot";
/** SQLSTATE classes that waiting does not cure: a refused login, a missing database, no permission. */
const PERMANENT_ERROR = /^(28|3D|42)/;

/** How long a start waits for Postgres. */
export interface WaitOptions {
  /** Milliseconds before giving up. */
  waitMs: number;
}

/**
 * Connects to Postgres, waiting while it cannot be reached.
 *
 * @param url - `DATABASE_URL`. No message repeats it.
 * @param [options] - How long to wait.
 * @returns The database, not yet migrated.
 * @throws If Postgres refuses, is too old, or does not answer in time.
 */
export async function openPostgres(
  url: string,
  { waitMs }: WaitOptions = { waitMs: defaults.databaseWaitMs },
): Promise<Database> {
  const sql = connect(url);
  const close = () => sql.end({ timeout: defaults.databaseCloseSeconds });
  try {
    const version = await waitForVersion(sql, Date.now() + waitMs);
    const major = Math.floor(version / VERSION_NUM_PER_MAJOR);
    if (major < MIN_POSTGRES_MAJOR) {
      throw new Error(
        `the Postgres at DATABASE_URL is version ${major}, and ragdown needs ${MIN_POSTGRES_MAJOR} or later: upgrade it, or unset DATABASE_URL to keep the database in RAGDOWN_DATA_DIR`,
      );
    }
  } catch (error) {
    await close();
    throw error;
  }

  const client = drizzle({ client: sql });
  return {
    client,
    ping: createPing(async () => sql`select 1`),
    exclusively: (work) => holdingBootLock(sql, work),
    migrate: async () => {
      await migrate(client, { migrationsFolder: MIGRATIONS_DIR });
    },
    close,
  };
}

/**
 * Makes the connection pool. Nothing connects until the first query.
 *
 * @param url - `DATABASE_URL`.
 * @returns The pool.
 * @throws If the URL cannot be read.
 */
function connect(url: string): Sql {
  try {
    return postgres(url, {
      connect_timeout: defaults.databaseConnectSeconds,
      query_timeout: defaults.databaseQuerySeconds,
      // Notices would go to stdout.
      onnotice: () => undefined,
    });
  } catch (error) {
    throw new Error(`DATABASE_URL cannot be read: ${errorMessage(error)}`);
  }
}

/**
 * Asks Postgres for its version until it answers.
 *
 * @param sql - The pool.
 * @param deadlineMs - When to give up, in milliseconds since the epoch.
 * @returns `server_version_num`, such as 180001.
 * @throws If Postgres refuses the login, or the time runs out.
 */
async function waitForVersion(sql: Sql, deadlineMs: number): Promise<number> {
  for (let retryMs = defaults.databaseRetryMs; ; retryMs *= 2) {
    try {
      const [row] = await sql`select current_setting('server_version_num')::int as version`;
      return Number(row?.version);
    } catch (error) {
      const reason = databaseReason(error);
      const isPermanent =
        isRecord(error) && typeof error.code === "string" && PERMANENT_ERROR.test(error.code);
      if (isPermanent) {
        throw new Error(`Postgres refused DATABASE_URL: ${reason}`);
      }
      const waitMs = Math.min(retryMs, defaults.databaseRetryMaxMs);
      const isOutOfTime = Date.now() + waitMs > deadlineMs;
      if (isOutOfTime) {
        throw new Error(
          `the Postgres at DATABASE_URL did not answer (${reason}): check that it is running and that the host and port are right`,
        );
      }
      console.error(`[db] waiting for Postgres: ${reason}`);
      await delay(waitMs);
    }
  }
}

/**
 * Runs `work` while holding the boot lock, on a connection of its own.
 *
 * @typeParam T - What the work answers with.
 * @param sql - The pool. `work` uses its other connections.
 * @param work - What to run.
 * @returns What `work` returned.
 */
async function holdingBootLock<T>(sql: Sql, work: () => Promise<T>): Promise<T> {
  const reserved = await sql.reserve();
  try {
    await reserved`select pg_advisory_lock(hashtextextended(${BOOT_LOCK}, 0))`;
    try {
      return await work();
    } finally {
      await reserved`select pg_advisory_unlock(hashtextextended(${BOOT_LOCK}, 0))`;
    }
  } finally {
    reserved.release();
  }
}
