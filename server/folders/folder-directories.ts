import type { Dirent } from "node:fs";
import { lstat, readdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { Refusal } from "../core/refusal.ts";
import { HttpStatus } from "../core/vocabulary.ts";
import { isIndexedName, MARKDOWN } from "../documents/document-paths.ts";

/** Names a folder may be created or renamed to. Folders already on disk are found whatever their name. */
const CREATABLE = /^[A-Za-z0-9_][A-Za-z0-9 _.-]{0,63}$/;

/**
 * Checks a name before a folder is made under it.
 *
 * @param name - The name.
 * @throws {@link Refusal} If it is not one a folder may be created under.
 */
export function assertCreatableName(name: string): void {
  if (!CREATABLE.test(name) || name.trim() !== name || name === "node_modules") {
    throw new Refusal(
      HttpStatus.BadRequest,
      `not a valid folder name: ${JSON.stringify(name)} (letters, digits, space, _ . -; up to 64; not starting with . or -)`,
    );
  }
}

/**
 * The folders of a docs dir: every top-level directory the indexer walks into. Symlinks are not
 * folders, as the indexer does not follow them.
 *
 * @param docsDir - The docs dir.
 * @returns Their names, sorted. Empty when the docs dir cannot be read.
 */
export async function listFolderNames(docsDir: string): Promise<string[]> {
  const entries = await listEntries(docsDir);
  return entries
    .filter((entry) => entry.isDirectory() && isIndexedName(entry.name))
    .map((entry) => entry.name)
    .sort((a, b) => a.localeCompare(b));
}

/**
 * Whether a docs dir has a folder, without reading its settings.
 *
 * @param docsDir - The docs dir.
 * @param name - The folder's name.
 * @returns true for a top-level directory the indexer walks into.
 */
export async function hasFolder(docsDir: string, name: string): Promise<boolean> {
  if (!name || !isIndexedName(name)) {
    return false;
  }
  const info = await lstat(join(docsDir, name)).catch(() => undefined);
  return info?.isDirectory() ?? false;
}

/**
 * Markdown directly in the docs dir, outside every folder: in folders mode, never indexed.
 *
 * @param docsDir - The docs dir.
 * @returns The files' names, sorted.
 */
export async function looseFiles(docsDir: string): Promise<string[]> {
  const entries = await listEntries(docsDir);
  return entries
    .filter((entry) => entry.isFile() && isIndexedName(entry.name) && MARKDOWN.test(entry.name))
    .map((entry) => entry.name)
    .sort();
}

/**
 * Deletes one Markdown file that sits directly in the docs dir, outside every folder.
 *
 * @param docsDir - The docs dir.
 * @param name - The file's name.
 * @throws {@link Refusal} If `looseFiles` does not list it: a path, a folder or another file.
 */
export async function deleteLooseFile(docsDir: string, name: string): Promise<void> {
  if (!(await looseFiles(docsDir)).includes(name)) {
    throw new Refusal(HttpStatus.NotFound, `no such file outside a folder: ${name}`);
  }
  await rm(join(docsDir, name));
}

/**
 * What is directly in the docs dir.
 *
 * @param docsDir - The docs dir.
 * @returns Its entries, none when it cannot be read.
 */
async function listEntries(docsDir: string): Promise<Dirent[]> {
  return readdir(docsDir, { withFileTypes: true }).catch(() => []);
}
