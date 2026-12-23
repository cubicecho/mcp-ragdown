import type { Config } from "../core/config.ts";
import type { ServerSettings } from "../core/server-settings.ts";
import { type Database, databaseReason, openDatabase } from "./client.ts";
import { importSettingsFile } from "./import-settings-file.ts";
import { findSavedSettings } from "./settings-store.ts";

/** What a start gets from the database. */
export interface StartedDatabase {
  database: Database;
  /** The settings saved from the web UI, to lay over the environment's. */
  saved: ServerSettings;
}

/**
 * Opens the database, brings its tables up to date, and imports the settings file of an older
 * version once.
 *
 * @param config - Read for `databaseUrl`, `dataDir` and `docsDir`.
 * @param onLost - Called if another process takes the PGlite dir over: stop writing at once.
 * @param [signal] - Gives the start up, at the next point where nothing is half done.
 * @returns The database, ready to use, and the saved settings.
 * @throws If the database cannot be used. Nothing is left open.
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
      await database.migrate();
      await importSettingsFile(database.client, config.docsDir);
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
