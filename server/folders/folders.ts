import { lstat, mkdir, realpath, rename, rm, rmdir } from "node:fs/promises";
import { join } from "node:path";
import { hasCode } from "../core/errors.ts";
import { Refusal } from "../core/refusal.ts";
import { HttpStatus } from "../core/vocabulary.ts";
import { type DatabaseClient, databaseReason } from "../db/client.ts";
import {
  deleteFolderSettings,
  deleteSavedFolders,
  findFolderSettings,
  listSavedFolders,
  renameFolderSettings,
  type SavedFolder,
  saveFolderSettings,
} from "../db/folder-store.ts";
import type { HookOverrides } from "../hook/hook-settings.ts";
import { assertCreatableName, hasFolder, listFolderNames } from "./folder-directories.ts";
import { type Folder, type FolderChanges, withDefaults } from "./folder-settings.ts";

/**
 * The folders `serve` serves: the top-level directories of the docs dir, with the settings the
 * database holds for them. The directories decide which folders there are.
 *
 * @remarks
 * It keeps nothing between calls, so a change is seen by the next call in any process.
 */
export class Folders {
  readonly #docsDir: string;
  readonly #client: DatabaseClient;

  /**
   * @param docsDir - The docs dir.
   * @param client - The database, migrated.
   */
  constructor(docsDir: string, client: DatabaseClient) {
    this.#docsDir = docsDir;
    this.#client = client;
  }

  /**
   * Every folder, sorted by name.
   *
   * @returns The folders. Settings whose directory is gone are cleared on the way.
   */
  async list(): Promise<Folder[]> {
    const { names, saved } = await this.#forgetMissing();
    const settings = new Map(saved.map((folder) => [folder.name, folder.settings]));
    return names.map((name) => ({ name, ...withDefaults(settings.get(name), name) }));
  }

  /**
   * One folder.
   *
   * @param name - Its name.
   * @returns The folder, or undefined when there is no such directory.
   */
  async find(name: string): Promise<Folder | undefined> {
    const isFolder = await hasFolder(this.#docsDir, name);
    if (!isFolder) {
      return undefined;
    }
    const saved = await reading(() => findFolderSettings(this.#client, name));
    return { name, ...withDefaults(saved, name) };
  }

  /**
   * A folder's own `ragdown_context` defaults.
   *
   * @param name - The folder's name.
   * @returns Only the ones it sets.
   */
  async hookDefaults(name: string): Promise<HookOverrides> {
    const saved = await reading(() => findFolderSettings(this.#client, name));
    return saved?.hook ?? {};
  }

  /**
   * Makes a folder.
   *
   * @param name - Its name.
   * @param [settings] - What to save for it.
   * @returns The folder. What was saved for a folder of that name before is gone.
   * @throws {@link Refusal} If the name is not valid, or something by that name exists.
   */
  async create(name: string, settings: FolderChanges = {}): Promise<Folder> {
    assertCreatableName(name);
    const dir = join(this.#docsDir, name);
    let isMade = false;
    try {
      await saving(() =>
        this.#client.transaction(async (transaction) => {
          await deleteFolderSettings(transaction, name);
          await saveFolderSettings(transaction, name, settings);
          await makeDirectory(dir, name);
          isMade = true;
        }),
      );
    } catch (error) {
      if (isMade) {
        await rmdir(dir);
      }
      throw error;
    }
    return this.#get(name);
  }

  /**
   * Changes a folder's settings, and with `rename` moves its directory.
   *
   * @param name - Its name.
   * @param changes - What to change; the rest is kept.
   * @returns The folder, and whether its name is another now.
   * @throws {@link Refusal} If there is no such folder, or the new name is not valid or is taken.
   */
  async update(
    name: string,
    changes: FolderChanges & { rename?: string },
  ): Promise<{ folder: Folder; renamed: boolean }> {
    const { rename: newName = name, ...settings } = changes;
    await this.#get(name);
    const isRenamed = newName !== name;
    if (isRenamed) {
      await this.#rename(name, newName, settings);
    } else if (Object.keys(settings).length > 0) {
      await saving(() => saveFolderSettings(this.#client, name, settings));
    }
    return { folder: await this.#get(newName), renamed: isRenamed };
  }

  /**
   * Deletes a folder and everything in it.
   *
   * @param name - Its name.
   * @throws {@link Refusal} If there is no such folder.
   *
   * @remarks
   * The settings go first, so a deletion that stops part way leaves MCP off. They come back when the
   * directory could not be deleted.
   */
  async delete(name: string): Promise<void> {
    await this.#get(name);
    const settings = await saving(() => deleteFolderSettings(this.#client, name));
    try {
      await rm(join(this.#docsDir, name), { recursive: true });
    } catch (error) {
      if (settings) {
        await saving(() => saveFolderSettings(this.#client, name, settings));
      }
      throw error;
    }
  }

  /**
   * Clears the settings of folders deleted or renamed outside the server, so that a new folder of the
   * same name does not get them.
   */
  async forgetMissing(): Promise<void> {
    await this.#forgetMissing();
  }

  /**
   * One folder that must be there.
   *
   * @param name - Its name.
   * @returns The folder.
   * @throws {@link Refusal} If there is no such folder.
   */
  async #get(name: string): Promise<Folder> {
    const folder = await this.find(name);
    if (!folder) {
      throw new Refusal(HttpStatus.NotFound, `no such folder: ${name}`);
    }
    return folder;
  }

  /**
   * Moves a folder's directory and its settings to a new name, both or neither.
   *
   * @param from - The folder's name.
   * @param to - Its new name.
   * @param settings - What else to change.
   * @throws {@link Refusal} If the new name is not valid, or something by that name exists.
   */
  async #rename(from: string, to: string, settings: FolderChanges): Promise<void> {
    assertCreatableName(to);
    const source = join(this.#docsDir, from);
    const target = join(this.#docsDir, to);
    await assertFree(source, target, to);
    let isMoved = false;
    try {
      await saving(() =>
        this.#client.transaction(async (transaction) => {
          await deleteFolderSettings(transaction, to);
          await renameFolderSettings(transaction, from, to);
          await saveFolderSettings(transaction, to, settings);
          await rename(source, target);
          isMoved = true;
        }),
      );
    } catch (error) {
      if (isMoved) {
        await rename(target, source);
      }
      throw error;
    }
  }

  /**
   * Clears the settings whose directory is gone.
   *
   * @returns The names of the folders on disk, and the settings that are left.
   *
   * @remarks
   * The rows are read before the directories, and one is cleared only while it is still the row that
   * was read, so a folder made or renamed meanwhile keeps its settings. A docs dir that shows no
   * folder may be a volume that is not mounted: nothing is cleared then.
   */
  async #forgetMissing(): Promise<{ names: string[]; saved: SavedFolder[] }> {
    const saved = await reading(() => listSavedFolders(this.#client));
    const names = await listFolderNames(this.#docsDir);
    const onDisk = new Set(names);
    const missing = names.length === 0 ? [] : saved.filter(({ name }) => !onDisk.has(name));
    const cleared = await saving(() => deleteSavedFolders(this.#client, missing));
    if (cleared.length > 0) {
      console.error(`[db] cleared the settings of folders that are gone: ${cleared.join(", ")}`);
    }
    return { names, saved: saved.filter(({ name }) => onDisk.has(name)) };
  }
}

/**
 * Makes a folder's directory.
 *
 * @param dir - Its path.
 * @param name - The folder's name, for the message.
 * @throws {@link Refusal} If something is there already.
 */
async function makeDirectory(dir: string, name: string): Promise<void> {
  try {
    await mkdir(dir);
  } catch (error) {
    if (!hasCode(error, "EEXIST")) {
      throw error;
    }
    throw new Refusal(HttpStatus.Conflict, `already exists: ${name}`);
  }
}

/**
 * Checks that a folder can be renamed to a path.
 *
 * @param source - The folder's directory.
 * @param target - Its new path.
 * @param name - The new name, for the message.
 * @throws {@link Refusal} If something else is there.
 */
async function assertFree(source: string, target: string, name: string): Promise<void> {
  const existing = await lstat(target).catch(() => undefined);
  if (!existing) {
    return;
  }
  // A case-only rename on a case-insensitive disk finds the folder itself there.
  const [from, to] = await Promise.all([realpath(source), realpath(target).catch(() => undefined)]);
  const isSame = from === to;
  if (!isSame) {
    throw new Refusal(HttpStatus.Conflict, `already exists: ${name}`);
  }
}

/**
 * Reads settings from the database.
 *
 * @typeParam T - What is read.
 * @param read - The query.
 * @returns What it found.
 * @throws If the database does not answer. Why is logged, and is not in the message.
 */
async function reading<T>(read: () => Promise<T>): Promise<T> {
  try {
    return await read();
  } catch (error) {
    console.error(`[db] reading the folders' settings failed: ${databaseReason(error)}`);
    throw new Error("the folders' settings could not be read: the database did not answer", {
      cause: error,
    });
  }
}

/**
 * Changes settings in the database, and what goes with them on disk.
 *
 * @typeParam T - What the change answers with.
 * @param change - The change.
 * @returns What it answered.
 * @throws What the disk refused, as it is.
 * @throws If the database does not take the change. Why is logged, and is not in the message.
 */
async function saving<T>(change: () => Promise<T>): Promise<T> {
  try {
    return await change();
  } catch (error) {
    const isFromDisk = error instanceof Refusal || isSystemError(error);
    if (isFromDisk) {
      throw error;
    }
    console.error(`[db] saving a folder's settings failed: ${databaseReason(error)}`);
    throw new Error("the folder's settings were not saved: the database did not take them", {
      cause: error,
    });
  }
}

/**
 * Whether something caught is a failed file operation.
 *
 * @param error - What was caught.
 * @returns true for Node's error of a system call on a path.
 */
function isSystemError(error: unknown): boolean {
  return error instanceof Error && "syscall" in error && "path" in error;
}
