import { existsSync } from "node:fs";
import { rename } from "node:fs/promises";
import { join } from "node:path";
import { errorMessage } from "../core/errors.ts";
import { listFolderNames } from "../folders/folder-directories.ts";
import {
  findSettingsFile,
  type SavedFolderSettings,
  SETTINGS_FILE,
} from "../folders/folder-settings.ts";
import type { DatabaseClient } from "./client.ts";
import { hasImported, listSavedFolders, recordImport, saveFolderSettings } from "./folder-store.ts";

/** What a folder's settings file is called once its settings are in the database. */
export const IMPORTED_FOLDER_SETTINGS_FILE = `${SETTINGS_FILE}.imported`;

/** The name this import is recorded under. */
const IMPORT_NAME = "folder-settings-files";

/**
 * Moves the settings an older version kept in each folder's `.ragdown.json` into the database.
 *
 * @param client - The database.
 * @param docsDir - The docs dir, which may be read-only.
 *
 * @remarks
 * It runs once, and the files are renamed afterwards. Settings already saved for a folder win over
 * its file. A docs dir that shows no folder may be a volume that is not mounted, so the import then
 * waits for the next start.
 */
export async function importFolderSettings(client: DatabaseClient, docsDir: string): Promise<void> {
  if (await hasImported(client, IMPORT_NAME)) {
    return;
  }
  const names = await listFolderNames(docsDir);
  if (names.length === 0) {
    return;
  }
  const found: { name: string; settings: SavedFolderSettings }[] = [];
  const saved = new Set((await listSavedFolders(client)).map((folder) => folder.name));
  for (const name of names.filter((each) => !saved.has(each))) {
    const settings = await findSettingsFile(join(docsDir, name));
    if (settings) {
      found.push({ name, settings });
    }
  }
  await client.transaction(async (transaction) => {
    for (const { name, settings } of found) {
      await saveFolderSettings(transaction, name, settings);
    }
    await recordImport(transaction, IMPORT_NAME);
  });
  if (found.length === 0) {
    return;
  }
  const kept: string[] = [];
  for (const { name } of found) {
    const reason = await setAside(join(docsDir, name));
    if (reason) {
      kept.push(`${name} (${reason})`);
    }
  }
  const outcome =
    kept.length === 0
      ? `each file is now ${IMPORTED_FOLDER_SETTINGS_FILE}`
      : `these keep their file, which is not read again: ${kept.join(", ")}`;
  console.error(
    `[db] imported the settings of ${found.length} folder(s) from their ${SETTINGS_FILE}; ${outcome}`,
  );
}

/**
 * Renames a folder's imported file, unless an earlier import's is in the way.
 *
 * @param dir - The folder's directory.
 * @returns Why the file stays, or undefined once it is renamed.
 */
async function setAside(dir: string): Promise<string | undefined> {
  const target = join(dir, IMPORTED_FOLDER_SETTINGS_FILE);
  if (existsSync(target)) {
    return `there is already a ${IMPORTED_FOLDER_SETTINGS_FILE}`;
  }
  try {
    await rename(join(dir, SETTINGS_FILE), target);
    return undefined;
  } catch (error) {
    return errorMessage(error);
  }
}
