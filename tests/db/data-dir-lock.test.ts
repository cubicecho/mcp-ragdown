import { mkdtemp, readdir, readFile, rm, utimes, writeFile } from "node:fs/promises";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  DATA_DIR_LOCK_FILE,
  type DataDirLock,
  type LockTimings,
  lockDataDir,
} from "../../server/db/data-dir-lock.ts";
import { eventually } from "../helpers.ts";

/** Short enough for a test, with the beat well inside the stale time. */
const TIMINGS: LockTimings = { beatMs: 50, staleMs: 600, pollMs: 25 };
/** Above every pid Linux hands out, so nothing is running under it. */
const DEAD_PID = 2 ** 30;

let dir: string;
let path: string;
let locks: DataDirLock[];

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "ragdown-lock-"));
  path = join(dir, DATA_DIR_LOCK_FILE);
  locks = [];
});
afterEach(async () => {
  await Promise.all(locks.map((lock) => lock.release()));
  await rm(dir, { recursive: true, force: true });
});

/** Takes the lock, to be released after the test. */
async function take(onLost: (error: Error) => void = () => undefined, timings = TIMINGS) {
  const lock = await lockDataDir(dir, onLost, timings);
  locks.push(lock);
  return lock;
}

/** Leaves a lockfile behind, last touched `ageMs` ago. */
async function leaveLock(holder: { pid: number; host: string }, ageMs = 60_000) {
  await writeFile(path, JSON.stringify({ ...holder, token: "left-behind" }));
  const touched = new Date(Date.now() - ageMs);
  await utimes(path, touched, touched);
}

describe("lockDataDir", () => {
  it("writes who holds it, and deletes the file on release", async () => {
    const lock = await take();

    expect(JSON.parse(await readFile(path, "utf8"))).toMatchObject({
      pid: process.pid,
      host: hostname(),
    });
    await lock.release();
    expect(await readdir(dir)).toEqual([]);
  });

  it("refuses at once while another process here holds a fresh file", async () => {
    // The process that started this one is running, and is not this one.
    await leaveLock({ pid: process.ppid, host: hostname() }, 0);

    await expect(take(undefined, { ...TIMINGS, staleMs: 60_000 })).rejects.toThrow(
      new RegExp(`in use by process ${process.ppid} on .*DATABASE_URL`),
    );
  });

  it("takes over at once from a process that is not running here", async () => {
    await leaveLock({ pid: DEAD_PID, host: hostname() }, 0);

    await take(undefined, { ...TIMINGS, staleMs: 60_000 });

    expect(await readFile(path, "utf8")).toContain(`"pid":${process.pid}`);
  });

  it.each([
    { left: "this process's own pid", holder: { pid: process.pid, host: hostname() } },
    { left: "a pid something else has now", holder: { pid: process.ppid, host: hostname() } },
    { left: "another host", holder: { pid: 1, host: "another-container" } },
  ])("takes over a file nobody touches, left by $left", async ({ holder }) => {
    await leaveLock(holder);

    await take();

    expect(await readFile(path, "utf8")).not.toContain("left-behind");
    expect(await readdir(dir)).toEqual([DATA_DIR_LOCK_FILE]);
  });

  it("takes over a file that names nobody", async () => {
    await writeFile(path, "");

    await take();

    expect(await readFile(path, "utf8")).toContain(`"pid":${process.pid}`);
  });

  it("clears a takeover that was cut off", async () => {
    await leaveLock({ pid: DEAD_PID, host: hostname() });
    const guard = `${path}.takeover`;
    await writeFile(guard, "");
    const longAgo = new Date(Date.now() - 60_000);
    await utimes(guard, longAgo, longAgo);

    await take();

    expect(await readdir(dir)).toEqual([DATA_DIR_LOCK_FILE]);
  });

  it("refuses a file that is still being touched, whatever host it names", async () => {
    await take();
    const text = await readFile(path, "utf8");
    expect(text).toContain(`"pid":${process.pid}`);

    // The same pid and host, as a second container's would be with a shared hostname.
    await expect(take()).rejects.toThrow(/in use/);
    expect(await readFile(path, "utf8")).toBe(text);
  });

  it.each([
    { left: "another host", holder: { pid: 1, host: "another-container" } },
    { left: "a process that is not running", holder: { pid: DEAD_PID, host: hostname() } },
  ])("lets one of many contenders take a file left by $left", async ({ holder }) => {
    await leaveLock(holder);

    const results = await Promise.allSettled(Array.from({ length: 20 }, () => take()));

    expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
  });

  it("puts the file back when it is deleted under a running holder", async () => {
    await take();
    await rm(path);

    await eventually(async () => (await readdir(dir)).includes(DATA_DIR_LOCK_FILE));
  });

  it("says when another process has taken it, and leaves that one's file alone", async () => {
    const onLost = vi.fn<(error: Error) => void>();
    const lock = await take(onLost);
    await writeFile(path, JSON.stringify({ pid: 1, host: "other", token: "theirs" }));

    await eventually(async () => onLost.mock.calls.length > 0);
    await lock.release();

    expect(onLost).toHaveBeenCalledOnce();
    expect(await readFile(path, "utf8")).toContain("theirs");
  });
});
