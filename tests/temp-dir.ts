import { rm } from "node:fs/promises";

/** How many times a removal is tried again. */
const REMOVE_RETRIES = 10;
/** Wait before the first retry, in milliseconds. Each later one waits this much longer. */
const REMOVE_RETRY_DELAY_MS = 50;

/** Removes a temp directory, retrying the ENOTEMPTY that LanceDB causes while it is still writing there. */
export async function removeTempDir(dir: string): Promise<void> {
  await rm(dir, {
    recursive: true,
    force: true,
    maxRetries: REMOVE_RETRIES,
    retryDelay: REMOVE_RETRY_DELAY_MS,
  });
}
