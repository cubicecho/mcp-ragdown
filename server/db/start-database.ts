import type { Config } from "../core/config.ts";
import { type Database, databaseReason, openDatabase } from "./client.ts";

/**
 * Opens the database and brings its tables up to date.
 *
 * @param config - Read for `databaseUrl` and `dataDir`.
 * @param onLost - Called if another process takes the PGlite dir over: stop writing at once.
 * @returns The database, ready to use.
 * @throws If the database cannot be used. Nothing is left open.
 */
export async function startDatabase(
  config: Pick<Config, "databaseUrl" | "dataDir">,
  onLost: (error: Error) => void,
): Promise<Database> {
  const database = await openDatabase(config, onLost);
  try {
    await database.exclusively(() => database.migrate());
    return database;
  } catch (error) {
    await database.close();
    throw new Error(`the database could not be prepared: ${databaseReason(error)}`, {
      cause: error,
    });
  }
}
