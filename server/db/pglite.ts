import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { PGlite } from "@electric-sql/pglite";
import { drizzle } from "drizzle-orm/pglite";
import { migrate } from "drizzle-orm/pglite/migrator";
import { createPing, type Database, databaseReason, MIGRATIONS_DIR } from "./client.ts";
import { lockDataDir } from "./data-dir-lock.ts";
import { relations } from "./relations.ts";

/** The PGlite database's folder in the data dir. */
export const PGLITE_DIR = "pg";

/**
 * Opens the PGlite database in a data dir, creating both when they are missing.
 *
 * @param dataDir - `RAGDOWN_DATA_DIR`.
 * @param onLost - Called if another process takes the folder over.
 * @param [signal] - Gives up waiting for another process's lockfile.
 * @returns The database, not yet migrated.
 * @throws If another process has it open, or it cannot be read.
 *
 * @remarks
 * PGlite itself lets two processes write to one folder: the lockfile is what keeps the second out.
 */
export async function openPglite(
  dataDir: string,
  onLost: (error: Error) => void,
  signal?: AbortSignal,
): Promise<Database> {
  await mkdir(dataDir, { recursive: true });
  const lock = await lockDataDir(dataDir, onLost, {}, signal);
  const path = join(dataDir, PGLITE_DIR);
  try {
    const database = await pgliteDatabase(path);
    return {
      ...database,
      close: async () => {
        try {
          await database.close();
        } finally {
          await lock.release();
        }
      },
    };
  } catch (error) {
    await lock.release();
    throw new Error(`the database in ${path} cannot be opened: ${databaseReason(error)}`);
  }
}

/**
 * A PGlite database with no lock around it.
 *
 * @param [path] - Its folder; in memory when left out.
 * @returns The database, not yet migrated.
 */
export async function pgliteDatabase(path?: string): Promise<Database> {
  const pglite = await PGlite.create(path);
  const client = drizzle({ client: pglite, relations });
  return {
    client,
    ping: createPing(() => pglite.query("select 1")),
    // The lockfile already keeps every other process out.
    exclusively: (work) => work(),
    migrate: async () => {
      await migrate(client, { migrationsFolder: MIGRATIONS_DIR });
    },
    close: () => pglite.close(),
  };
}
