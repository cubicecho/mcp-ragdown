import { existsSync } from "node:fs";
import { rename } from "node:fs/promises";
import { errorMessage } from "../core/errors.ts";

/** What an imported file's name gets at its end. */
const IMPORTED_SUFFIX = ".imported";

/**
 * Renames a file that was imported into the database, unless an earlier import's is in the way.
 *
 * @param path - The file.
 * @returns What happened to it, for the log. A file that cannot be renamed is not an error.
 */
export async function setAside(path: string): Promise<string> {
  const target = `${path}${IMPORTED_SUFFIX}`;
  if (existsSync(target)) {
    return `${path} stays where it is, as there is already a ${target}`;
  }
  try {
    await rename(path, target);
    return `${path} is now ${target}`;
  } catch (error) {
    return `${path} stays where it is and is not read again (${errorMessage(error)})`;
  }
}
