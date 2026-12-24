import { existsSync } from "node:fs";
import { chmod, mkdir, readdir, writeFile } from "node:fs/promises";
import { type AddressInfo, createServer } from "node:net";
import { join } from "node:path";
import { sql } from "drizzle-orm";
import { afterEach, describe, expect, it, vi } from "vitest";
import { type Config, loadConfig } from "../../server/core/config.ts";
import { createPing, databaseReason } from "../../server/db/client.ts";
import { DATA_DIR_LOCK_FILE } from "../../server/db/data-dir-lock.ts";
import { PGLITE_DIR } from "../../server/db/pglite.ts";
import { openPostgres } from "../../server/db/postgres.ts";
import { serverSettings } from "../../server/db/schema.ts";
import { startDatabase } from "../../server/db/start-database.ts";
import { temporaryPostgres, tempSetup, testDatabase } from "../helpers.ts";

const POSTGRES_URL = process.env.DATABASE_URL;
/** Root ignores a folder's mode. */
const IS_ROOT = process.getuid?.() === 0;

const closers: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const close of closers.splice(0).reverse()) {
    await close();
  }
});

const unexpectedLoss = (error: Error) => {
  throw error;
};

describe("startDatabase", () => {
  it("keeps a PGlite database in the data dir when DATABASE_URL is unset", async () => {
    const t = await tempSetup({}, "folders");
    closers.push(t.cleanup);

    const { database } = await startDatabase(t.config, unexpectedLoss);
    await database.client.insert(serverSettings).values({ textLimit: 5 });
    await database.close();

    expect(existsSync(join(t.config.dataDir, PGLITE_DIR, "PG_VERSION"))).toBe(true);
    expect(await readdir(t.config.dataDir)).not.toContain(DATA_DIR_LOCK_FILE);
    const { database: reopened } = await startDatabase(t.config, unexpectedLoss);
    closers.push(reopened.close);
    expect(await reopened.client.select().from(serverSettings)).toMatchObject([{ textLimit: 5 }]);
  });

  it("goes on when the query log's old records cannot be removed", async () => {
    const t = await tempSetup({}, "folders");
    closers.push(t.cleanup);
    const { database } = await startDatabase(t.config, unexpectedLoss);
    await database.client.execute(
      sql`create function refuse() returns trigger language plpgsql as $$ begin raise exception 'removal failed'; end $$`,
    );
    await database.client.execute(
      sql`create trigger refuse_removal before delete on query_log execute function refuse()`,
    );
    await database.client.insert(serverSettings).values({ textLimit: 5 });
    await database.close();
    const errors = vi.spyOn(console, "error").mockImplementation(() => undefined);

    const { database: reopened, saved } = await startDatabase(t.config, unexpectedLoss);
    closers.push(reopened.close);

    expect(saved).toEqual({ text_limit: 5 });
    expect(errors.mock.calls).toEqual([
      ["[db] cannot remove old query log records: removal failed"],
    ]);
  });

  it.runIf(POSTGRES_URL)("uses the Postgres DATABASE_URL names", async () => {
    const own = await temporaryPostgres(POSTGRES_URL ?? "");
    closers.push(own.close);
    const t = await tempSetup({ DATABASE_URL: own.url }, "folders");
    closers.push(t.cleanup);

    // Two servers starting at once: one migrates, and the other finds it done.
    const both = await Promise.all([
      startDatabase(t.config, unexpectedLoss),
      startDatabase(t.config, unexpectedLoss),
    ]);
    closers.push(() => Promise.all(both.map(({ database }) => database.close())));

    await both[0].database.client.insert(serverSettings).values({ textLimit: 5 });
    expect(await both[1].database.client.select().from(serverSettings)).toMatchObject([
      { textLimit: 5 },
    ]);
    expect(existsSync(t.config.dataDir)).toBe(false);
  });
});

describe("a database that a newer version migrated", () => {
  /** Records a migration that only a later version has, as that version's start would. */
  const migrateFurther = async (config: Config) => {
    const { database } = await startDatabase(config, unexpectedLoss);
    await database.client.execute(
      sql`insert into drizzle.__drizzle_migrations (hash, created_at, name) values ('later', 1, '29990101000000_later')`,
    );
    await database.close();
  };

  it("is refused in PGlite, and the data dir is freed", async () => {
    const t = await tempSetup({}, "folders");
    closers.push(t.cleanup);
    await migrateFurther(t.config);

    await expect(startDatabase(t.config, unexpectedLoss)).rejects.toThrow(/newer version.*backup/);

    expect(await readdir(t.config.dataDir)).not.toContain(DATA_DIR_LOCK_FILE);
  });

  it.runIf(POSTGRES_URL)("is refused in Postgres", async () => {
    const own = await temporaryPostgres(POSTGRES_URL ?? "");
    closers.push(own.close);
    const t = await tempSetup({ DATABASE_URL: own.url }, "folders");
    closers.push(t.cleanup);
    await migrateFurther(t.config);

    await expect(startDatabase(t.config, unexpectedLoss)).rejects.toThrow(/newer version.*backup/);
  });
});

describe("a start that is given up", () => {
  it("closes the database and frees the data dir", async () => {
    const t = await tempSetup({}, "folders");
    closers.push(t.cleanup);

    const start = startDatabase(t.config, unexpectedLoss, AbortSignal.abort());

    await expect(start).rejects.toThrow(/aborted/);
    expect(await readdir(t.config.dataDir)).not.toContain(DATA_DIR_LOCK_FILE);
  });

  it.runIf(POSTGRES_URL)("does not wait for another server's migrations", async () => {
    const own = await temporaryPostgres(POSTGRES_URL ?? "");
    closers.push(own.close);
    const second = await openPostgres(own.url);
    closers.push(second.close);
    let finishMigrating = () => {};
    let migrating: Promise<void> | undefined;
    await new Promise<void>((held) => {
      migrating = own.exclusively(() => {
        held();
        return new Promise<void>((done) => {
          finishMigrating = done;
        });
      });
    });
    const giveUp = new AbortController();
    let hasRun = false;

    const waiting = second.exclusively(async () => {
      hasRun = true;
    }, giveUp.signal);
    setTimeout(() => giveUp.abort(), 200);

    await expect(waiting).rejects.toThrow(/cancel/);
    finishMigrating();
    await migrating;
    expect(hasRun).toBe(false);
    // The lock was not left behind for the next start.
    await expect(second.exclusively(async () => "free")).resolves.toBe("free");
  });
});

describe("the migrated database", () => {
  it("refuses a second row of settings", async () => {
    const database = await testDatabase();
    closers.push(database.close);
    await database.client.insert(serverSettings).values({});

    await expect(database.client.insert(serverSettings).values({})).rejects.toThrow();
    await expect(
      database.client.insert(serverSettings).values({ singleton: false }),
    ).rejects.toThrow();
  });

  it("makes ids and times of its own", async () => {
    const database = await testDatabase();
    closers.push(database.close);

    const [row] = await database.client.insert(serverSettings).values({}).returning();

    expect(row?.id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-7/);
    expect(row?.createdAt).toBeInstanceOf(Date);
  });
});

describe("DATABASE_URL", () => {
  it.each(["mysql://u:hunter2@db/x", "hunter2", "file:///data/pg"])(
    "refuses %s without repeating it",
    (url) => {
      const load = () => loadConfig({ RAGDOWN_DOCS_DIR: ".", DATABASE_URL: url }, "folders");

      expect(load).toThrow(/^(?!.*hunter2).*postgres:\/\//);
    },
  );

  it.each([
    "postgres://u:hun/ter2@db/x",
    "postgres://u:hun?ter2@db/x",
    "postgres://u:hun#ter2@db/x",
    "postgres://u:123/ter2@db/x",
    "postgresql://u:hun/ter2@h1:1,h2:2/x",
  ])("refuses the unescaped password in %s without repeating it", (url) => {
    const load = () => loadConfig({ RAGDOWN_DOCS_DIR: ".", DATABASE_URL: url }, "folders");

    expect(load).toThrow(/^(?!.*(hun|123|ter2)).*percent-encoded.*%2F/);
  });

  it.each([
    "postgres://u:hun%2Fter2@db:5432/x?sslmode=require",
    "postgres://u:p@h1:1,h2:2/x",
    "postgres://db/x",
    "postgres://u:p@db",
  ])("takes %s as it is", (url) => {
    const config = loadConfig({ RAGDOWN_DOCS_DIR: ".", DATABASE_URL: url }, "folders");

    expect(config.databaseUrl).toBe(url);
  });

  it("is not read for stdio", () => {
    const config = loadConfig({ RAGDOWN_DOCS_DIR: ".", DATABASE_URL: "mysql://db/x" }, "single");

    expect(config.databaseUrl).toBeNull();
  });
});

describe("a PGlite folder that cannot be used", () => {
  it.skipIf(IS_ROOT)("is refused with what to do about its owner", async () => {
    const t = await tempSetup({}, "folders");
    closers.push(t.cleanup);
    const path = join(t.config.dataDir, PGLITE_DIR);
    await mkdir(path, { recursive: true });
    await chmod(path, 0o000);
    closers.push(() => chmod(path, 0o755));

    const start = startDatabase(t.config, unexpectedLoss);

    await expect(start).rejects.toThrow(/cannot be opened: no permission.*must belong to the user/);
    expect(await readdir(t.config.dataDir)).not.toContain(DATA_DIR_LOCK_FILE);
  });

  it("is refused with the error's number when it is a file", async () => {
    const t = await tempSetup({}, "folders");
    closers.push(t.cleanup);
    await mkdir(t.config.dataDir, { recursive: true });
    await writeFile(join(t.config.dataDir, PGLITE_DIR), "");

    const start = startDatabase(t.config, unexpectedLoss);

    await expect(start).rejects.toThrow(/cannot be opened: file system error 54$/);
  });
});

describe("databaseReason", () => {
  it("says that the disk is full, also under Drizzle's own error", () => {
    // What PGlite throws for ENOSPC: a plain object, not an Error.
    const diskFull = { name: "ErrnoError", errno: 51 };

    expect(databaseReason(diskFull)).toMatch(/no space left/);
    expect(databaseReason(new Error("insert into …", { cause: diskFull }))).toMatch(
      /no space left/,
    );
  });
});

describe("openPostgres", () => {
  it("gives up on a server that is not there, without the password", async () => {
    // Bound and closed again, so nothing listens on the port.
    const probe = createServer();
    await new Promise<void>((done) => probe.listen(0, "127.0.0.1", done));
    const { port } = probe.address() as AddressInfo;
    await new Promise((done) => probe.close(done));

    const open = openPostgres(`postgres://u:hunter2@127.0.0.1:${port}/x`, { waitMs: 300 });

    await expect(open).rejects.toThrow(/^(?!.*hunter2).*did not answer.*ECONNREFUSED/);
  });

  it.runIf(POSTGRES_URL)("does not wait on a refused login", async () => {
    const url = new URL(POSTGRES_URL ?? "");
    url.pathname = "/no_such_database";

    await expect(openPostgres(url.href)).rejects.toThrow(/refused DATABASE_URL.*no_such_database/);
  });
});

describe("ping", () => {
  it("answers while the database is open and fails once it is closed", async () => {
    const database = await testDatabase();
    await database.client.execute(sql`select 1`);

    await expect(database.ping()).resolves.toBeUndefined();
    await database.close();
    await expect(database.ping()).rejects.toThrow();
  });

  it("fails after its time limit, with one query out however many ask", async () => {
    let queries = 0;
    const ping = createPing(() => {
      queries += 1;
      return new Promise(() => undefined);
    }, 20);

    const results = await Promise.allSettled([ping(), ping(), ping()]);

    expect(results.map((result) => result.status)).toEqual(["rejected", "rejected", "rejected"]);
    expect(queries).toBe(1);
  });
});
