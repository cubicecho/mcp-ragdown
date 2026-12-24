import { ErrorCode } from "@cubicecho/server-kit/graphql";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { insertRecords } from "../../server/db/query-log-rows.ts";
import { QueryLogTable } from "../../server/db/query-log-table.ts";
import { queryLog as queryLogTable } from "../../server/db/schema.ts";
import { Ragdown } from "../../server/serving/engine.ts";
import { type LoggedHit, QueryLog, type QueryRecord } from "../../server/usage/query-log.ts";
import { askGraphQL, codeOf } from "../ask-graphql.ts";
import { type TestDatabase, tempSetup, testDatabase } from "../helpers.ts";
import { serveApp } from "../serve-app.ts";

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

const TOKEN = "s3cret";
const FIELDS = `
  enabled since searches
  gaps { query endpoint scope best count last }
  hook { calls injected chunksPerCall skipped }
  reads { total afterSearch }
  documents { path reads returned }
`;
const USAGE = `{ usage { ${FIELDS} } }`;
const CLEAR = `mutation { clearQueryLog { ${FIELDS} } }`;
const LOGGED = "{ queryLogs { id } }";

const NOTHING_LOGGED = {
  enabled: false,
  since: null,
  searches: 0,
  gaps: [],
  hook: { calls: 0, injected: 0, chunksPerCall: 0, skipped: 0 },
  reads: { total: 0, afterSearch: 0 },
  documents: [],
};

/** A document as the query log keeps it in a search's hits. */
const loggedDocument = (path: string, similarity: number): LoggedHit => ({
  path,
  lines: [1, 5],
  similarity,
  score: 0.0164,
  sources: ["dense", "lexical"],
});

/** What the gates of a logged hook call dropped: nothing. */
const NOTHING_DROPPED = {
  min_score: 0.5,
  seen: 0,
  below_min_score: 0,
  below_ratio: 0,
  over_top_k: 0,
  over_budget: 0,
};

/** A log with one of everything the summary counts, oldest first. */
const LOGGED_RECORDS: QueryRecord[] = [
  {
    kind: "search",
    time: "2026-01-01T00:00:00.000Z",
    endpoint: "ragdown_recall",
    scope: "*",
    query: "Rotate keys",
    filters: { folder: "ops", tag: "db" },
    hits: [],
    ms: 3,
  },
  {
    kind: "search",
    time: "2026-01-01T00:01:00.000Z",
    endpoint: "ragdown_context",
    scope: "ops",
    query: "how do I restore postgres?",
    hits: [loggedDocument("ops/backups.md", 0.9), loggedDocument("ops/keys.md", 0.4)],
    ms: 12,
    hook: {
      ...NOTHING_DROPPED,
      below_min_score: 1,
      injected: [loggedDocument("ops/backups.md", 0.9)],
    },
  },
  {
    kind: "search",
    time: "2026-01-01T00:01:30.000Z",
    endpoint: "ragdown_context",
    scope: "ops",
    query: "ok",
    hits: [],
    ms: 0,
    hook: { ...NOTHING_DROPPED, skipped: "short", injected: [] },
  },
  {
    kind: "search",
    time: "2026-01-01T00:02:00.000Z",
    endpoint: "/api/search",
    scope: "ops",
    query: "rotate keys",
    hits: [loggedDocument("ops/keys.md", 0.1)],
    ms: 2,
  },
  { kind: "read", time: "2026-01-01T00:03:00.000Z", scope: "ops", path: "ops/backups.md" },
  { kind: "read", time: "2026-01-01T00:04:00.000Z", scope: "ops", path: "ops/other.md" },
];

/** The real app over the folder `ops`, logging to the database, behind a token. */
async function serve(env: Record<string, string> = {}) {
  const t = await tempSetup({ RAGDOWN_TOKEN: TOKEN, ...env }, "folders");
  closers.push(t.cleanup);
  await t.write("ops/backups.md", "# Backups\n\nRun pg_restore twice.");
  const queryLog = new QueryLog(t.config, new QueryLogTable(database.client));
  closers.push(() => queryLog.close());
  const rag = await Ragdown.start(t.config, undefined, queryLog);
  closers.push(() => rag.close());
  await rag.sync(false);
  const app = await serveApp({ ready: Promise.resolve(rag), config: t.config, database });
  closers.push(app.close);
  return {
    ask: (query: string, variables?: Record<string, unknown>, token = TOKEN) =>
      askGraphQL(app.url, query, { variables, token }),
  };
}

describe("usage", () => {
  it("sums the log up", async () => {
    const t = await serve();
    await insertRecords(database.client, LOGGED_RECORDS);
    expect((await t.ask(USAGE)).data.usage).toEqual({
      enabled: false,
      since: "2026-01-01T00:00:00.000Z",
      searches: 4,
      gaps: [
        {
          query: "rotate keys",
          endpoint: "/api/search",
          scope: "ops",
          best: 0.1,
          count: 2,
          last: "2026-01-01T00:02:00.000Z",
        },
      ],
      hook: { calls: 1, injected: 1, chunksPerCall: 1, skipped: 1 },
      reads: { total: 2, afterSearch: 1 },
      documents: [
        { path: "ops/backups.md", reads: 1, returned: 1 },
        { path: "ops/other.md", reads: 1, returned: 0 },
      ],
    });
  });

  it("is empty for a log with nothing in it", async () => {
    const t = await serve();
    expect((await t.ask(USAGE)).data.usage).toEqual(NOTHING_LOGGED);
  });

  it("has a search made just before, and says the log is on", async () => {
    const t = await serve({ RAGDOWN_QUERY_LOG: "true" });
    await t.ask('{ searchDocuments(folder: "ops", query: "restore") { path } }');
    expect((await t.ask(USAGE)).data.usage).toMatchObject({ enabled: true, searches: 1 });
  });

  it("masks why the database did not answer", async () => {
    const t = await serve();
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    vi.spyOn(database.client, "select").mockImplementation(() => {
      throw new Error("db.internal is down");
    });
    const answer = await t.ask(USAGE);
    expect(codeOf(answer)).toBe(ErrorCode.Internal);
    expect(JSON.stringify(answer)).not.toContain("db.internal");
  });
});

describe("clearQueryLog", () => {
  it("empties the log, on a read-only server too", async () => {
    const t = await serve({ RAGDOWN_READ_ONLY: "true" });
    await insertRecords(database.client, LOGGED_RECORDS);
    expect((await t.ask(CLEAR)).data.clearQueryLog).toEqual(NOTHING_LOGGED);
    expect(await database.client.select().from(queryLogTable)).toEqual([]);
  });
});

describe("the generated log queries", () => {
  it("read the records, filtered and counted", async () => {
    const t = await serve();
    await insertRecords(database.client, LOGGED_RECORDS);
    const { data } = await t.ask(`{
      queryLogs(where: { kind: { eq: "read" } }, orderBy: { at: { direction: asc, priority: 1 } }) {
        at scope path
      }
      queryLogsAggregate { count }
    }`);
    expect(data.queryLogs).toEqual([
      { at: "2026-01-01T00:03:00.000Z", scope: "ops", path: "ops/backups.md" },
      { at: "2026-01-01T00:04:00.000Z", scope: "ops", path: "ops/other.md" },
    ]);
    expect(data.queryLogsAggregate).toEqual({ count: LOGGED_RECORDS.length });
  });

  it.each([
    {
      name: "createQueryLog",
      args: '(values: { kind: "read", at: "2026-01-01T00:00:00Z", scope: "ops", path: "a" })',
    },
    { name: "updateQueryLog", args: '(where: { scope: { eq: "ops" } }, set: { scope: "x" })' },
    { name: "deleteQueryLog", args: '(where: { scope: { eq: "ops" } })' },
  ])("come with no $name, with the token too", async ({ name, args }) => {
    const t = await serve();
    await insertRecords(database.client, LOGGED_RECORDS);
    const before = await database.client.select().from(queryLogTable);
    const answer = await t.ask(`mutation { ${name}${args} { id } }`);
    expect(codeOf(answer)).toBe("GRAPHQL_VALIDATION_FAILED");
    expect(await database.client.select().from(queryLogTable)).toEqual(before);
  });
});

describe("the token", () => {
  it.each([USAGE, LOGGED, "{ queryLogsAggregate { count } }", CLEAR])(
    "is needed for %s",
    async (query) => {
      const t = await serve();
      await insertRecords(database.client, LOGGED_RECORDS);
      expect(codeOf(await t.ask(query, undefined, "wrong"))).toBe(ErrorCode.Unauthenticated);
      expect((await t.ask(LOGGED)).data.queryLogs).toHaveLength(LOGGED_RECORDS.length);
    },
  );
});
