import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

/**
 * Gives the test run a temp directory of its own.
 *
 * @returns The teardown, which removes the directory with everything in it.
 *
 * @remarks
 * LanceDB makes a `.tmpXXXXXX` folder per connection and leaves it when a process is stopped.
 * Tests put unix sockets under this directory, and a socket path is capped near 104 bytes: a
 * longer prefix goes past that on macOS, whose own temp directory has a long path.
 */
export default async function setup(): Promise<() => Promise<void>> {
  const dir = await mkdtemp(join(tmpdir(), "rd-"));
  // The workers start after this and inherit it.
  process.env.TMPDIR = dir;
  // LanceDB can still be writing as the run ends: the retries wait out an ENOTEMPTY.
  return () => rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
}
