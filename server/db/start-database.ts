import { and, eq, sql } from "drizzle-orm";
import { readMigrationFiles } from "drizzle-orm/migrator";
import { pgSchema, text } from "drizzle-orm/pg-core";
import type { Config } from "../core/config.ts";
import { defaults } from "../core/defaults.ts";
import type { ServerSettings } from "../core/server-settings.ts";
import {
  type Database,
  type DatabaseClient,
  databaseReason,
  MIGRATIONS_DIR,
  openDatabase,
} from "./client.ts";
import { importFolderSettings } from "./import-folder-settings.ts";
import { importQueryLog } from "./import-query-log.ts";
import { importSettingsFile } from "./import-settings-file.ts";
import { pruneRecords } from "./query-log-rows.ts";
import { findSavedSettings } from "./settings-store.ts";

/** Where Drizzle's migrator records the migrations a database has had, by folder name. */
const MIGRATIONS_SCHEMA = "drizzle";
const MIGRATIONS_TABLE = "__drizzle_migrations";
const appliedMigrations = pgSchema(MIGRATIONS_SCHEMA).table(MIGRATIONS_TABLE, { name: text() });

/** What a start gets from the database. */
export interface StartedDatabase {
  database: Database;
  /** The settings saved from the web UI, to lay over the environment's. */
  saved: ServerSettings;
}

/**
 * Opens the database, migrates it, and imports what an older version kept in files once.
 *
 * @param config - Read for `databaseUrl`, `dataDir` and `docsDir`.
 * @param onLost - Called if another process takes the PGlite dir over: stop writing at once.
 * @param [signal] - Gives the start up, at the next point where nothing is half done.
 * @returns The database, ready to use, and the saved settings.
 * @throws If the database cannot be used, or the start was given up. Nothing is left open.
 */
export async function startDatabase(
  config: Pick<Config, "databaseUrl" | "dataDir" | "docsDir">,
  onLost: (error: Error) => void,
  signal?: AbortSignal,
): Promise<StartedDatabase> {
  const database = await openDatabase(config, onLost, signal);
  try {
    signal?.throwIfAborted();
    await database.exclusively(async () => {
      await refuseNewerDatabase(database.client);
      await database.migrate();
      await importSettingsFile(database.client, config.docsDir);
      await importFolderSettings(database.client, config.docsDir);
      await importQueryLog(database.client, config.dataDir);
      await pruneQueryLog(database.client);
    }, signal);
    const saved = (await findSavedSettings(database.client)) ?? {};
    signal?.throwIfAborted();
    return { database, saved };
  } catch (error) {
    await database.close();
    throw new Error(`the database could not be prepared: ${databaseReason(error)}`, {
      cause: error,
    });
  }
}

/**
 * Removes the query log's records past its limit.
 *
 * @param client - The database, migrated.
 *
 * @remarks
 * Never throws: a failure is logged.
 */
async function pruneQueryLog(client: DatabaseClient): Promise<void> {
  try {
    await pruneRecords(client, defaults.queryLogRows);
  } catch (error) {
    console.error(`[db] cannot remove old query log records: ${databaseReason(error)}`);
  }
}

/**
 * Stops a start on a database that a newer version has migrated.
 *
 * @param client - The database, which may be empty.
 * @throws If it has had a migration this version does not know.
 */
async function refuseNewerDatabase(client: DatabaseClient): Promise<void> {
  const tables = await client
    .select({ name: sql<string>`table_name` })
    .from(sql`information_schema.tables`)
    .where(and(eq(sql`table_schema`, MIGRATIONS_SCHEMA), eq(sql`table_name`, MIGRATIONS_TABLE)));
  const isNew = tables.length === 0;
  if (isNew) {
    return;
  }
  const applied = await client.select().from(appliedMigrations);
  const known = new Set(
    readMigrationFiles({ migrationsFolder: MIGRATIONS_DIR }).map((migration) => migration.name),
  );
  const isNewer = applied.some(({ name }) => {
    if (name === null) {
      return false;
    }
    return !known.has(name);
  });
  if (isNewer) {
    throw new Error(
      "a newer version of ragdown wrote it. Run that version again, or restore the backup taken before the upgrade",
    );
  }
}
