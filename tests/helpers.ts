import type { ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { type AddressInfo, createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import postgres from "postgres";
import { type Config, loadConfig, type Mode } from "../server/core/config.ts";
import type { Database } from "../server/db/client.ts";
import { pgliteDatabase } from "../server/db/pglite.ts";
import { openPostgres } from "../server/db/postgres.ts";
import { completedImports, folderSettings, queryLog, serverSettings } from "../server/db/schema.ts";

/**
 * A docs folder and data dir under a fresh temp dir, with the hash embedder so tests need no model.
 * Not a test file itself: shared by the `*.test.ts` files.
 */
export async function tempSetup(env: Record<string, string> = {}, mode: Mode = "single") {
  const root = await mkdtemp(join(tmpdir(), "ragdown-test-"));
  const docsDir = join(root, "docs");
  await mkdir(docsDir);
  const config: Config = loadConfig(
    {
      RAGDOWN_DOCS_DIR: docsDir,
      RAGDOWN_DATA_DIR: join(root, "data"),
      RAGDOWN_MODELS: join(root, "models"),
      RAGDOWN_EMBEDDER: "hash",
      RAGDOWN_WATCH: "false",
      // The hash embedder's cosines are not on the real models' scale, so both hook thresholds are
      // relaxed here; the tests that care about them pass their own.
      RAGDOWN_HOOK_MIN_SCORE: "0.2",
      RAGDOWN_HOOK_MIN_RATIO: "0",
      ...env,
    },
    mode,
  );
  return {
    root,
    docsDir,
    config,
    write: async (path: string, text: string) => {
      await mkdir(dirname(join(docsDir, path)), { recursive: true });
      await writeFile(join(docsDir, path), text);
    },
    // LanceDB can still be writing an index file as the test ends, and removing a directory it is
    // filling fails with ENOTEMPTY. The retries wait it out instead of failing the test.
    cleanup: () => rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }),
  };
}

/** Poll until `check` returns true or `timeoutMs` passes. */
export async function eventually(check: () => Promise<boolean>, timeoutMs = 5000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const isMet = await check();
    if (isMet) {
      return;
    }
    if (Date.now() > deadline) {
      throw new Error("condition not met in time");
    }
    await new Promise((done) => setTimeout(done, 50));
  }
}

/**
 * Finds a port nothing listens on at the moment.
 *
 * @returns The port number.
 *
 * @remarks
 * Another process can take the port before the caller's does. `untilListening` tells the two apart.
 */
export async function freePort(): Promise<number> {
  const probe = createServer().listen(0, "127.0.0.1");
  await once(probe, "listening");
  const { port } = probe.address() as AddressInfo;
  probe.close();
  await once(probe, "close");
  return port;
}

/**
 * Waits until a `serve` process says that it listens itself, whatever else answers on its port.
 *
 * @param child - The process, just started, with its stderr piped.
 * @param log - What it has written to stderr so far.
 * @param port - The `PORT` it was given.
 * @param timeoutMs - How long it may take.
 * @throws If another process has the port, if `serve` ends, or if it takes too long.
 */
export async function untilListening(
  child: ChildProcess,
  log: () => string,
  port: number,
  timeoutMs: number,
): Promise<void> {
  let hasClosed = false;
  // Not "exit", which can come before the last of stderr.
  child.once("close", () => {
    hasClosed = true;
  });
  const isListening = () => log().includes(`[ragdown] http on :${port}/`);
  await eventually(async () => isListening() || hasClosed, timeoutMs).catch(() => {
    throw new Error(`serve did not listen on port ${port} in ${timeoutMs} ms: ${log()}`);
  });
  if (isListening()) {
    return;
  }
  if (log().includes("EADDRINUSE")) {
    throw new Error(`serve lost port ${port} to another process: ${log()}`);
  }
  throw new Error(`serve ended before it listened: ${log()}`);
}

/** A test file's database: one for the whole file, emptied between its tests. */
export interface TestDatabase extends Database {
  /** Deletes every row. */
  empty(): Promise<void>;
}

/**
 * A migrated database of a test file's own: PGlite in memory, or with `DATABASE_URL` set, a new
 * database on that Postgres, dropped on close.
 */
export async function testDatabase(): Promise<TestDatabase> {
  const url = process.env.DATABASE_URL;
  const database = url ? await temporaryPostgres(url) : await pgliteDatabase();
  await database.migrate();
  return {
    ...database,
    empty: async () => {
      for (const table of [serverSettings, folderSettings, queryLog, completedImports]) {
        await database.client.delete(table);
      }
    },
  };
}

/** A new, empty database on the server `url` names. */
export async function temporaryPostgres(url: string): Promise<Database & { url: string }> {
  const name = `ragdown_test_${randomUUID().replaceAll("-", "")}`;
  const admin = postgres(url, { max: 1, onnotice: () => undefined });
  await admin`create database ${admin(name)}`;
  const own = new URL(url);
  own.pathname = `/${name}`;
  const database = await openPostgres(own.href);
  return {
    ...database,
    url: own.href,
    close: async () => {
      await database.close();
      await admin`drop database ${admin(name)} with (force)`;
      await admin.end();
    },
  };
}
