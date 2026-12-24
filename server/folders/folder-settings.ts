import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { errorMessage, hasCode } from "../core/errors.ts";
import { isRecord, isTrue } from "../core/json.ts";
import { type HookChanges, type HookOverrides, readHookOverrides } from "../hook/hook-settings.ts";

/**
 * A folder's settings file, at its root, which `stdio` reads. `serve` keeps the settings in its
 * database, and reads the file only to import it. A dot-file: Obsidian and the indexer skip it.
 */
export const SETTINGS_FILE = ".ragdown.json";

/** What is saved about a folder, with the defaults filled in. */
export interface FolderSettings {
  /** Shown in the UI and the MCP instructions; the directory name when unset. */
  title: string;
  /**
   * Whether agents reach it, at `/mcp/<folder>` and through the root endpoint. Off until someone
   * turns it on: a folder a person makes is human-only.
   */
  mcp: boolean;
  /** The tool an agent made the folder with; empty when a person did. */
  createdBy: string;
  /** The folder's own `ragdown_context` defaults: only the ones it sets, over `RAGDOWN_HOOK_*`. */
  hook: HookOverrides;
}

/** A folder's settings as they are saved, where empty text is a setting nobody made. */
export type SavedFolderSettings = FolderSettings;

/** What a change may say about the settings: a `null` hook value takes the override away. */
export type FolderChanges = Partial<Omit<FolderSettings, "hook">> & {
  hook?: HookChanges;
};

/** A top-level directory of the docs dir, with its settings. */
export interface Folder extends FolderSettings {
  /** The directory name, which is also the `/mcp/<name>` segment. */
  name: string;
}

/** Settings files already reported as invalid, keyed by path and contents, so each is logged once. */
const reported = new Set<string>();

/**
 * The settings `stdio` serves a folder with, from its `.ragdown.json`.
 *
 * @param dir - The folder's directory.
 * @param name - The folder's name.
 * @returns The settings. A missing file means the defaults, and so does one that cannot be used.
 */
export async function readSettings(dir: string, name: string): Promise<FolderSettings> {
  return withDefaults(await findSettingsFile(dir), name);
}

/**
 * The settings in a folder's `.ragdown.json`.
 *
 * @param dir - The folder's directory.
 * @returns The settings, or undefined when there is no file or it is not a JSON object.
 */
export async function findSettingsFile(dir: string): Promise<SavedFolderSettings | undefined> {
  const raw = await findRaw(dir);
  return (
    raw && {
      title: typeof raw.title === "string" ? raw.title.trim() : "",
      mcp: isTrue(raw.mcp),
      createdBy: typeof raw.created_by === "string" ? raw.created_by : "",
      hook: readHookOverrides(raw.hook),
    }
  );
}

/**
 * A folder's settings with the defaults filled in.
 *
 * @param saved - What is saved, if anything is.
 * @param name - The folder's name, its title when it has no other.
 * @returns The settings. With nothing saved, MCP is off.
 */
export function withDefaults(saved: SavedFolderSettings | undefined, name: string): FolderSettings {
  const { title = "", mcp = false, createdBy = "", hook = {} } = saved ?? {};
  return { title: title || name, mcp, createdBy, hook };
}

/**
 * What a folder's settings file holds. One that cannot be used is logged once, rather than failing
 * every request that reads it.
 *
 * @param dir - The folder's directory.
 * @returns The file's object, or undefined when there is no file or it cannot be used.
 */
async function findRaw(dir: string): Promise<Record<string, unknown> | undefined> {
  const path = join(dir, SETTINGS_FILE);
  let text = "";
  try {
    text = await readFile(path, "utf8");
    const parsed: unknown = JSON.parse(text);
    if (isRecord(parsed)) {
      return parsed;
    }
    throw new Error("not a JSON object");
  } catch (error) {
    const key = `${path}\0${text}`;
    const isNews = !hasCode(error, "ENOENT") && !reported.has(key);
    if (isNews) {
      reported.add(key);
      console.error(`[ragdown] ignoring ${path}, using defaults: ${errorMessage(error)}`);
    }
    return undefined;
  }
}
