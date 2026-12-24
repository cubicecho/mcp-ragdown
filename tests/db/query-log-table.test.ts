import { mkdir } from "node:fs/promises";
import { sql } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { DatabaseClient } from "../../server/db/client.ts";
import { QueryLogTable, type QueryLogTableSettings } from "../../server/db/query-log-table.ts";
import { queryLog } from "../../server/db/schema.ts";
import type { QueryRecord, SearchRecord } from "../../server/usage/query-log.ts";
import { QueryLogFile } from "../../server/usage/query-log-file.ts";
import { summarize } from "../../server/usage/usage-summary.ts";
import { eventually, type TestDatabase, tempSetup, testDatabase } from "../helpers.ts";

let database: TestDatabase;
beforeAll(async () => {
  database = await testDatabase();
});
afterAll(() => database.close());

const closers: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const close of closers.splice(0).reverse()) {
    await close();
  }
  await database.empty();
});

const timeOf = (second: number) => new Date(Date.UTC(2026, 0, 1, 0, 0, second)).toISOString();

const read = (second: number, path = `ops/${second}.md`): QueryRecord => ({
  kind: "read",
  time: timeOf(second),
  scope: "ops",
  path,
});

const search = (second: number, extra: Partial<SearchRecord> = {}): SearchRecord => ({
  kind: "search",
  time: timeOf(second),
  endpoint: "ragdown_recall",
  scope: "*",
  query: "restore postgres",
  hits: [
    {
      path: "ops/1.md",
      lines: [1, 5],
      similarity: 0.8123,
      score: 0.0325,
      sources: ["dense", "lexical"],
    },
  ],
  ms: 3,
  ...extra,
});

/** One of every shape a record has. */
const RECORDS: QueryRecord[] = [
  search(0),
  search(1, { filters: { folder: "ops", tag: "db" }, hits: [] }),
  search(2, {
    endpoint: "ragdown_context",
    hook: {
      skipped: "short",
      min_score: 0.8,
      seen: 1,
      below_min_score: 2,
      below_ratio: 3,
      over_top_k: 4,
      over_budget: 5,
      injected: search(0).hits,
    },
  }),
  read(3, "ops/1.md"),
];

/** A log over the test database, closed after the test. */
function table(settings: Partial<QueryLogTableSettings> = {}) {
  const log = new QueryLogTable(database.client, settings);
  closers.push(() => log.close());
  return log;
}

const countRows = () => database.client.$count(queryLog);

const logged = () => {
  const errors = vi.spyOn(console, "error").mockImplementation(() => undefined);
  return () => errors.mock.calls.map(([line]) => String(line));
};

describe("QueryLogTable", () => {
  it("keeps the newest records by their time, whatever order they came in", async () => {
    const log = table({ keepRows: 3, pruneRows: 5, batchRows: 2 });
    for (const second of [7, 1, 9, 3, 8, 2]) {
      log.append(read(second));
    }

    const kept = (await log.records()).map((record) => record.time);

    expect(kept).toEqual([7, 8, 9].map(timeOf));
  });

  it("does not grow on disk as old records give way to new ones", async () => {
    const log = table({ keepRows: 200, pruneRows: 50 });
    const sizeAfter = async (records: number) => {
      for (let sent = 0; sent < records; sent++) {
        log.append(search(sent));
      }
      await log.records();
      const [table] = await database.client
        .select({ bytes: sql<string>`pg_total_relation_size('query_log')` })
        .from(sql`(select 1)`);
      return Number(table?.bytes);
    };

    const first = await sizeAfter(1000);
    let last = first;
    for (let round = 0; round < 5; round++) {
      last = await sizeAfter(1000);
    }

    expect(await countRows()).toBe(200);
    expect(last).toBeLessThan(first * 1.5);
  });

  it("gives back what the file does for the same records, and the same summary", async () => {
    const t = await tempSetup();
    closers.push(t.cleanup);
    await mkdir(t.config.dataDir, { recursive: true });
    const file = new QueryLogFile(t.config.dataDir);
    const log = table();
    for (const record of RECORDS) {
      file.append(record);
      log.append(record);
    }

    const records = await log.records();

    expect(records).toEqual(RECORDS);
    expect(records).toEqual(await file.records());
    expect(summarize(records, 0.5)).toEqual(summarize(await file.records(), 0.5));
  });

  it("saves records by itself, in the background", async () => {
    const log = table({ flushMs: 20 });

    log.append(read(0));
    log.append(read(1));

    expect(await countRows()).toBe(0);
    await eventually(async () => (await countRows()) === 2);
    log.append(read(2));
    await eventually(async () => (await countRows()) === 3);
  });

  it("saves a record that arrives while others are being saved", async () => {
    const log = table({ flushMs: 0, batchRows: 1 });
    for (let second = 0; second < 40; second++) {
      log.append(read(second));
      await new Promise((done) => setTimeout(done, second % 4));
    }

    await eventually(async () => (await countRows()) === 40);
  });

  it("reads page by page, in the order of time and then of arrival", async () => {
    const log = table({ pageRows: 2, batchRows: 3 });
    const records = [read(5), read(1, "a.md"), read(1, "b.md"), read(1, "c.md"), read(0), read(9)];
    for (const record of records) {
      log.append(record);
    }

    const paths = (await log.records()).map((record) => record.kind === "read" && record.path);

    expect(paths).toEqual(["ops/0.md", "a.md", "b.md", "c.md", "ops/5.md", "ops/9.md"]);
  });

  it("keeps a query that holds characters Postgres refuses", async () => {
    const log = table();
    log.append(search(0, { query: "a\0b\ud800c", filters: { tag: "\0\udfff" } }));
    log.append(search(1, { query: String.raw`a\u0000b` }));

    expect(await log.records()).toMatchObject([
      { query: "a\uFFFDb\uFFFDc", filters: { tag: "\uFFFD\uFFFD" } },
      { query: String.raw`a\u0000b` },
    ]);
  });

  it("clears the saved records and the ones still waiting", async () => {
    const log = table();
    log.append(read(0));
    await log.records();
    log.append(read(1));

    await log.clear();

    expect(await log.records()).toEqual([]);
  });

  it("saves the last records on close, and takes none after it", async () => {
    const log = new QueryLogTable(database.client);
    log.append(read(0));

    await log.close();
    log.append(read(1));
    await log.close();

    expect(await countRows()).toBe(1);
  });

  it("logs a failure once until a write succeeds again, and drops only what failed", async () => {
    const lines = logged();
    let isBroken = true;
    const flaky = {
      insert: (table: typeof queryLog) => {
        if (isBroken) {
          throw new Error("insert into …", { cause: new Error("disk full") });
        }
        return database.client.insert(table);
      },
    } as unknown as DatabaseClient;
    const log = new QueryLogTable(flaky, { flushMs: 0, batchRows: 1 });

    log.append(read(0));
    log.append(read(1));
    await eventually(async () => lines().length > 0);
    isBroken = false;
    log.append(read(2));
    await eventually(async () => (await countRows()) === 1);
    isBroken = true;
    log.append(read(3));
    await log.close();

    const complaint = "[db] cannot write the query log, so records are lost: disk full";
    expect(lines()).toEqual([complaint, complaint]);
  });

  it("logs a removal that fails once until one succeeds, and never as lost records", async () => {
    const lines = logged();
    const failure = () => {
      throw new Error("delete from …", { cause: new Error("lock timeout") });
    };
    const remove = vi.spyOn(database.client, "delete");
    const log = table({ keepRows: 1, pruneRows: 1, batchRows: 1 });
    const complaint = "[db] cannot remove old query log records: lock timeout";

    remove.mockImplementationOnce(failure).mockImplementationOnce(failure);
    log.append(read(0));
    log.append(read(1));
    await log.records();
    expect(await countRows()).toBe(2);
    expect(lines()).toEqual([complaint]);

    log.append(read(2));
    await log.records();
    expect(await countRows()).toBe(1);

    remove.mockImplementationOnce(failure);
    log.append(read(3));
    await log.records();
    expect(lines()).toEqual([complaint, complaint]);
  });

  it("keeps no more records waiting than its limit, and closes, on a database that never answers", async () => {
    const lines = logged();
    let inserted = 0;
    const stuck = {
      insert: () => ({
        values: (rows: unknown[]) => {
          inserted += rows.length;
          return new Promise(() => undefined);
        },
      }),
    } as unknown as DatabaseClient;
    const log = new QueryLogTable(stuck, { pendingRows: 3, closeMs: 30 });
    for (let second = 0; second < 10; second++) {
      log.append(read(second));
    }

    await log.close();

    expect(inserted).toBe(3);
    expect(lines()).toEqual([
      expect.stringContaining("not keeping up"),
      expect.stringMatching(/last of the query log was not saved.*within 30 ms/),
    ]);
  });

  it("refuses a read that fails without the SQL in the message", async () => {
    const lines = logged();
    const broken = {
      select: () => {
        throw new Error("select secrets", { cause: new Error("connection lost") });
      },
    } as unknown as DatabaseClient;

    await expect(new QueryLogTable(broken).records()).rejects.toThrow(
      /^the query log could not be read: the database failed$/,
    );
    expect(lines()).toEqual([expect.stringContaining("connection lost")]);
  });
});

describe("the query_log table", () => {
  it.each([
    { row: "a read with a query", values: { kind: "read" as const, path: "a.md", query: "x" } },
    { row: "a search without hits", values: { kind: "search" as const, query: "x", ms: 1 } },
    { row: "a kind of its own", values: { kind: "write" as "read", path: "a.md" } },
  ])("refuses $row", async ({ values }) => {
    const insert = database.client
      .insert(queryLog)
      .values({ at: new Date(), scope: "", ...values });

    await expect(insert).rejects.toThrow();
  });
});
