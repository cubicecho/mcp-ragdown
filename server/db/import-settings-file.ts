import { existsSync } from "node:fs";
import { readFile, rename } from "node:fs/promises";
import { join } from "node:path";
import { errorMessage, hasCode } from "../core/errors.ts";
import { isRecord } from "../core/json.ts";
import {
  countSettings,
  parseSavedSettings,
  SERVER_SETTINGS_FILE,
  type ServerSettings,
} from "../core/server-settings.ts";
import type { DatabaseClient } from "./client.ts";
import { findSavedSettings, insertSettings } from "./settings-store.ts";

/** What the settings file is called once its settings are in the database. */
export const IMPORTED_SETTINGS_FILE = `${SERVER_SETTINGS_FILE}.imported`;

/**
 * Moves the settings an older version kept in `.ragdown-server.json` into the database.
 *
 * @param client - The database.
 * @param docsDir - The docs dir, which may be read-only.
 *
 * @remarks
 * The file is renamed afterwards. Nothing happens once there is a row, so a file that could not be
 * renamed is never read again.
 */
export async function importSettingsFile(client: DatabaseClient, docsDir: string): Promise<void> {
  if (await findSavedSettings(client)) {
    return;
  }
  const path = join(docsDir, SERVER_SETTINGS_FILE);
  const settings = await readSettingsFile(path);
  if (!settings) {
    return;
  }
  const isImported = await insertSettings(client, settings);
  if (!isImported) {
    return;
  }
  const outcome = await setAside(path, join(docsDir, IMPORTED_SETTINGS_FILE));
  console.error(
    `[db] imported ${countSettings(settings)} server settings from ${path}; ${outcome}`,
  );
}

/**
 * Reads the settings file, skipping each value that is not valid.
 *
 * @param path - The file.
 * @returns The settings, or undefined when there is no file or it is not a JSON object.
 */
async function readSettingsFile(path: string): Promise<ServerSettings | undefined> {
  const ignore = (reason: string) => console.error(`[ragdown] ignoring ${path}: ${reason}`);
  try {
    const raw: unknown = JSON.parse(await readFile(path, "utf8"));
    if (!isRecord(raw)) {
      ignore("it is not a JSON object");
      return undefined;
    }
    return parseSavedSettings(raw, (reason) =>
      console.error(`[ragdown] skipping a setting in ${path}: ${reason}`),
    );
  } catch (error) {
    if (!hasCode(error, "ENOENT")) {
      ignore(errorMessage(error));
    }
    return undefined;
  }
}

/**
 * Renames the imported file, unless an earlier import's is in the way.
 *
 * @param path - The settings file.
 * @param target - Its new name.
 * @returns What happened to it, for the log.
 */
async function setAside(path: string, target: string): Promise<string> {
  if (existsSync(target)) {
    return `the file stays where it is, as there is already a ${target}`;
  }
  try {
    await rename(path, target);
    return `the file is now ${target}`;
  } catch (error) {
    return `the file stays where it is and is not read again (${errorMessage(error)})`;
  }
}
