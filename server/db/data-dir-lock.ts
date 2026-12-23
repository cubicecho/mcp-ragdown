import { randomUUID } from "node:crypto";
import { open, rm, utimes, writeFile } from "node:fs/promises";
import { hostname } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { defaults } from "../core/defaults.ts";
import { errorMessage, hasCode } from "../core/errors.ts";
import { isRecord } from "../core/json.ts";

/** The lockfile's name in the data dir, beside the `pg` folder it guards. */
export const DATA_DIR_LOCK_FILE = "pg.lock";

/** How the lock keeps time, in milliseconds. */
export interface LockTimings {
  /** Between two touches of the file by its holder. */
  beatMs: number;
  /** How long an untouched file's holder still counts as running. */
  staleMs: number;
  /** Between two looks at the file by a process waiting on it. */
  pollMs: number;
}

/** Who holds the lock, as the file says it. */
interface Holder {
  pid: number;
  /** The machine's name, or the container's: a pid means nothing outside it. */
  host: string;
  /** Tells two holders apart that have the same pid and host, as a restarted container's do. */
  token: string;
}

/** One look at the lockfile. */
interface Sighting {
  text: string;
  mtimeMs: number;
}

/** The lock, held. */
export interface DataDirLock {
  /** Stops touching the file and deletes it, unless it is another process's by now. */
  release(): Promise<void>;
}

/**
 * Makes this process the only one that uses the PGlite database in a data dir.
 *
 * @param dataDir - The data dir, which must exist.
 * @param onLost - Called if another process takes the lock over, as it may after this one hung.
 * @param [overrides] - Timings to change.
 * @param [signal] - Gives up waiting for the holder of the file.
 * @returns The lock.
 * @throws If a running process holds it, naming the process.
 *
 * @remarks
 * A lockfile whose holder is gone is taken over: at once when its pid is not running here,
 * otherwise once the file has gone untouched for `staleMs`.
 */
export async function lockDataDir(
  dataDir: string,
  onLost: (error: Error) => void,
  overrides: Partial<LockTimings> = {},
  signal?: AbortSignal,
): Promise<DataDirLock> {
  const timings: LockTimings = {
    beatMs: defaults.dataDirLockBeatMs,
    staleMs: defaults.dataDirLockStaleMs,
    pollMs: defaults.dataDirLockPollMs,
    ...overrides,
  };
  const path = join(dataDir, DATA_DIR_LOCK_FILE);
  const holder: Holder = { pid: process.pid, host: hostname(), token: randomUUID() };
  const text = `${JSON.stringify(holder)}\n`;
  for (;;) {
    const isTaken = !(await createFile(path, text));
    if (isTaken) {
      await clearAbandoned(dataDir, timings, signal);
      continue;
    }
    return keepLock(path, text, timings.beatMs, onLost);
  }
}

/**
 * Makes way for a new lockfile, if the holder of the present one is gone.
 *
 * @param dataDir - The data dir.
 * @param timings - How long to watch the file, and how often to look.
 * @param [signal] - Gives up waiting.
 * @throws If a running process holds it, naming the process.
 */
async function clearAbandoned(
  dataDir: string,
  timings: LockTimings,
  signal?: AbortSignal,
): Promise<void> {
  const path = join(dataDir, DATA_DIR_LOCK_FILE);
  const seen = await look(path);
  if (!seen) {
    // Released since.
    return;
  }
  const isInUse = !(await isAbandoned(path, seen, timings, signal));
  if (isInUse) {
    const current = await look(path);
    throw new Error(inUseMessage(dataDir, current?.text ?? seen.text));
  }
  const isRemoved = await removeAbandoned(path, seen, timings, signal);
  if (isRemoved) {
    console.error(`[db] took over ${path}: the process that held it is gone`);
  }
}

/**
 * Touches the lockfile until it is released, so others can see its holder is running.
 *
 * @param path - The lockfile.
 * @param text - What this process wrote in it.
 * @param beatMs - Between two touches, in milliseconds.
 * @param onLost - Called once if the file turns out to be another process's.
 * @returns The lock.
 */
function keepLock(
  path: string,
  text: string,
  beatMs: number,
  onLost: (error: Error) => void,
): DataDirLock {
  const beat = async () => {
    try {
      const seen = await look(path);
      // Deleted by hand: put it back before another process starts.
      const isOurs = seen ? seen.text === text : await createFile(path, text);
      if (!isOurs) {
        clearInterval(timer);
        onLost(new Error(`another process took over ${path} while this one was not responding`));
        return;
      }
      const now = new Date();
      await utimes(path, now, now);
    } catch (error) {
      console.error(`[db] could not touch ${path}: ${errorMessage(error)}`);
    }
  };
  let beating = Promise.resolve();
  const timer = setInterval(() => {
    beating = beating.then(beat);
  }, beatMs);
  timer.unref();
  return {
    release: async () => {
      clearInterval(timer);
      await beating;
      const seen = await look(path);
      if (seen?.text === text) {
        await rm(path, { force: true });
      }
    },
  };
}

/**
 * Whether the holder of a lockfile is gone.
 *
 * @param path - The lockfile.
 * @param seen - The file as it was found.
 * @param timings - How long to watch it, and how often to look.
 * @param [signal] - Gives up waiting.
 * @returns False as soon as the holder shows it is running.
 *
 * @remarks
 * Waits up to `staleMs` to find out, unless the pid is one of this machine's and settles it.
 */
async function isAbandoned(
  path: string,
  seen: Sighting,
  timings: LockTimings,
  signal?: AbortSignal,
): Promise<boolean> {
  const holder = parseHolder(seen.text);
  const isOtherProcessHere = holder?.host === hostname() && holder.pid !== process.pid;
  if (isOtherProcessHere) {
    if (!isRunning(holder.pid)) {
      return true;
    }
    // A pid is reused after a crash, so a running one counts only beside a file touched lately.
    const isFresh = Math.abs(Date.now() - seen.mtimeMs) < timings.staleMs;
    if (isFresh) {
      return false;
    }
  }
  const deadlineMs = Date.now() + timings.staleMs;
  while (Date.now() < deadlineMs) {
    await delay(timings.pollMs, undefined, { signal });
    const now = await look(path);
    const isGone = !now;
    if (isGone) {
      return true;
    }
    const hasMoved = now.mtimeMs !== seen.mtimeMs || now.text !== seen.text;
    if (hasMoved) {
      return false;
    }
  }
  return true;
}

/**
 * Deletes an abandoned lockfile, unless another process has replaced it.
 *
 * @param path - The lockfile.
 * @param abandoned - The file as it was when it was found to be abandoned.
 * @param timings - How long another's removal may take, and how long to wait before trying again.
 * @param [signal] - Gives up waiting.
 * @returns Whether it was this process that deleted it.
 *
 * @remarks
 * A second file, which only one process can create, makes the check and the delete one step to
 * every other contender.
 */
async function removeAbandoned(
  path: string,
  abandoned: Sighting,
  timings: LockTimings,
  signal?: AbortSignal,
): Promise<boolean> {
  const guard = `${path}.takeover`;
  const isGuardTaken = !(await createFile(guard, ""));
  if (isGuardTaken) {
    const other = await look(guard);
    const isLeftBehind = other !== undefined && Date.now() - other.mtimeMs > timings.staleMs;
    if (isLeftBehind) {
      await rm(guard, { force: true });
    }
    await delay(timings.pollMs, undefined, { signal });
    return false;
  }
  try {
    const current = await look(path);
    const isUnchanged = current?.text === abandoned.text && current.mtimeMs === abandoned.mtimeMs;
    if (isUnchanged) {
      await rm(path, { force: true });
    }
    return isUnchanged;
  } finally {
    await rm(guard, { force: true });
  }
}

/**
 * Creates a file, unless there is one.
 *
 * @param path - The file.
 * @param text - What to write in it.
 * @returns False when there was one, which is left as it is.
 */
async function createFile(path: string, text: string): Promise<boolean> {
  try {
    await writeFile(path, text, { flag: "wx" });
    return true;
  } catch (error) {
    if (hasCode(error, "EEXIST")) {
      return false;
    }
    throw error;
  }
}

/**
 * Reads a file and when it was last touched.
 *
 * @param path - The file.
 * @returns What was seen, or undefined when there is no file.
 *
 * @remarks
 * Opening the file refreshes what NFS cached of it.
 */
async function look(path: string): Promise<Sighting | undefined> {
  try {
    await using file = await open(path, "r");
    const text = await file.readFile("utf8");
    const { mtimeMs } = await file.stat();
    return { text, mtimeMs };
  } catch (error) {
    if (hasCode(error, "ENOENT")) {
      return undefined;
    }
    throw error;
  }
}

/**
 * Reads the holder out of a lockfile's text.
 *
 * @param text - The text.
 * @returns The holder, or undefined when the text does not name one.
 */
function parseHolder(text: string): Holder | undefined {
  try {
    const raw: unknown = JSON.parse(text);
    if (!isRecord(raw)) {
      return undefined;
    }
    const { pid, host, token } = raw;
    const isHolder =
      typeof pid === "number" && typeof host === "string" && typeof token === "string";
    return isHolder ? { pid, host, token } : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Whether a process is running on this machine, whoever owns it.
 *
 * @param pid - Its process id.
 * @returns True while it runs.
 */
function isRunning(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return hasCode(error, "EPERM");
  }
}

/**
 * What a process is told when another has the data dir.
 *
 * @param dataDir - The data dir.
 * @param text - The lockfile's text.
 * @returns The message, naming the holder when the text does.
 */
function inUseMessage(dataDir: string, text: string): string {
  const holder = parseHolder(text);
  const who = holder ? `process ${holder.pid} on ${holder.host}` : "another process";
  return `the database in ${dataDir} is in use by ${who}: stop that server first, give this one its own RAGDOWN_DATA_DIR, or set DATABASE_URL on both to share one Postgres`;
}
