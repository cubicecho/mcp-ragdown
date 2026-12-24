import { and, eq, or, sql } from "drizzle-orm";
import type { FolderChanges, SavedFolderSettings } from "../folders/folder-settings.ts";
import type { HookChanges } from "../hook/hook-settings.ts";
import type { DatabaseClient } from "./client.ts";
import { type HookColumns, toHook } from "./hook-columns.ts";
import { completedImports, folderSettings } from "./schema.ts";

type Row = typeof folderSettings.$inferSelect;
/** The columns that hold a setting: all but the row's own. */
type SettingColumns = Omit<Row, "id" | "name" | "createdAt" | "updatedAt">;

/** One folder's row. */
export interface SavedFolder {
  id: string;
  name: string;
  settings: SavedFolderSettings;
}

/**
 * The settings saved for a folder.
 *
 * @param client - The database.
 * @param name - The folder's name.
 * @returns The settings, or undefined when nothing is saved for it.
 */
export async function findFolderSettings(
  client: DatabaseClient,
  name: string,
): Promise<SavedFolderSettings | undefined> {
  const [row] = await client.select().from(folderSettings).where(eq(folderSettings.name, name));
  return row && toSettings(row);
}

/**
 * Every folder settings are saved for, whether or not its directory is there.
 *
 * @param client - The database.
 * @returns The rows, in no order.
 */
export async function listSavedFolders(client: DatabaseClient): Promise<SavedFolder[]> {
  const rows = await client.select().from(folderSettings);
  return rows.map((row) => ({ id: row.id, name: row.name, settings: toSettings(row) }));
}

/**
 * Saves changes to a folder's settings.
 *
 * @param client - The database.
 * @param name - The folder's name.
 * @param changes - What to change; the rest is kept.
 */
export async function saveFolderSettings(
  client: DatabaseClient,
  name: string,
  changes: FolderChanges,
): Promise<void> {
  const columns = toColumns(changes);
  await client
    .insert(folderSettings)
    .values({ ...columns, name })
    .onConflictDoUpdate({
      target: folderSettings.name,
      set: { ...columns, updatedAt: sql`now()` },
    });
}

/**
 * Moves a folder's settings to its new name.
 *
 * @param client - The database, which has no settings under `to`.
 * @param from - The name they are saved under.
 * @param to - The new name.
 */
export async function renameFolderSettings(
  client: DatabaseClient,
  from: string,
  to: string,
): Promise<void> {
  await client
    .update(folderSettings)
    .set({ name: to, updatedAt: sql`now()` })
    .where(eq(folderSettings.name, from));
}

/**
 * Clears a folder's settings.
 *
 * @param client - The database.
 * @param name - The folder's name.
 * @returns What was saved, or undefined when nothing was.
 */
export async function deleteFolderSettings(
  client: DatabaseClient,
  name: string,
): Promise<SavedFolderSettings | undefined> {
  const [row] = await client
    .delete(folderSettings)
    .where(eq(folderSettings.name, name))
    .returning();
  return row && toSettings(row);
}

/**
 * Clears the settings of several folders.
 *
 * @param client - The database.
 * @param folders - The rows to clear, as they were read.
 * @returns The names of the folders whose settings were cleared.
 *
 * @remarks
 * A row goes only while it has both the id and the name it was read with. A renamed folder's row
 * keeps its id, and a folder made again under the same name has a new one: both are kept.
 */
export async function deleteSavedFolders(
  client: DatabaseClient,
  folders: SavedFolder[],
): Promise<string[]> {
  if (folders.length === 0) {
    return [];
  }
  const rows = await client
    .delete(folderSettings)
    .where(
      or(
        ...folders.map(({ id, name }) =>
          and(eq(folderSettings.id, id), eq(folderSettings.name, name)),
        ),
      ),
    )
    .returning();
  return rows.map((row) => row.name);
}

/**
 * Whether a one-time import has run.
 *
 * @param client - The database.
 * @param name - The import.
 * @returns true once `recordImport` has been called for it.
 */
export async function hasImported(client: DatabaseClient, name: string): Promise<boolean> {
  const rows = await client.select().from(completedImports).where(eq(completedImports.name, name));
  return rows.length > 0;
}

/**
 * Records that a one-time import has run.
 *
 * @param client - The database.
 * @param name - The import.
 */
export async function recordImport(client: DatabaseClient, name: string): Promise<void> {
  await client.insert(completedImports).values({ name });
}

/**
 * Settings changes as a row's columns.
 *
 * @param changes - The changes.
 * @returns Only the columns that change. An empty title and a null hook value clear theirs.
 */
function toColumns(changes: FolderChanges): Partial<SettingColumns> {
  const { title, mcp, createdBy, hook = {} } = changes;
  const trimmedTitle = title?.trim();
  return {
    ...(title === undefined ? {} : { title: trimmedTitle ? trimmedTitle : null }),
    ...(mcp === undefined ? {} : { mcp }),
    ...(createdBy === undefined ? {} : { createdBy: createdBy ? createdBy : null }),
    ...changedHookColumns(hook),
  };
}

/**
 * Changes to the hook defaults as a row's columns.
 *
 * @param changes - The changes.
 * @returns Only the columns that change, null for a default that is taken away.
 */
function changedHookColumns(changes: HookChanges): Partial<HookColumns> {
  const { top_k, min_score, min_ratio, max_chars } = changes;
  return {
    ...(top_k === undefined ? {} : { hookTopK: top_k }),
    ...(min_score === undefined ? {} : { hookMinScore: min_score }),
    ...(min_ratio === undefined ? {} : { hookMinRatio: min_ratio }),
    ...(max_chars === undefined ? {} : { hookMaxChars: max_chars }),
  };
}

/**
 * The settings a row holds.
 *
 * @param row - The row.
 * @returns The settings, empty text for a null column.
 */
function toSettings(row: SettingColumns): SavedFolderSettings {
  return {
    title: row.title ?? "",
    mcp: row.mcp,
    createdBy: row.createdBy ?? "",
    hook: toHook(row),
  };
}
