import { and, asc, gt, gte, or, sql } from "drizzle-orm";
import { isRecord } from "../core/json.ts";
import type { QueryRecord } from "../usage/query-log.ts";
import type { DatabaseClient } from "./client.ts";
import { queryLog } from "./schema.ts";

type Row = typeof queryLog.$inferSelect;
type NewRow = typeof queryLog.$inferInsert;
/** The last row of a page: the next page starts after it. */
type Cursor = Pick<Row, "at" | "id">;

/** What a character Postgres cannot store is replaced with. */
const REPLACEMENT_CHARACTER = "\uFFFD";

/**
 * Saves records, in one statement.
 *
 * @param client - The database.
 * @param records - The records, oldest first; at least one.
 */
export async function insertRecords(
  client: DatabaseClient,
  records: readonly QueryRecord[],
): Promise<void> {
  await client.insert(queryLog).values(records.map(toRow));
}

/**
 * Reads one page of the log, oldest first.
 *
 * @param client - The database.
 * @param pageRows - The most rows to read.
 * @param [after] - The `next` of the page before; the oldest rows when left out.
 * @returns The page's records, and where the next one starts: undefined after the last.
 */
export async function recordsPage(
  client: DatabaseClient,
  pageRows: number,
  after?: Cursor,
): Promise<{ records: QueryRecord[]; next: Cursor | undefined }> {
  const rows = await client
    .select()
    .from(queryLog)
    .where(
      after &&
        and(gte(queryLog.at, after.at), or(gt(queryLog.at, after.at), gt(queryLog.id, after.id))),
    )
    .orderBy(asc(queryLog.at), asc(queryLog.id))
    .limit(pageRows);
  const isLastPage = rows.length < pageRows;
  return { records: rows.map(toRecord), next: isLastPage ? undefined : rows.at(-1) };
}

/**
 * Deletes every record, giving the disk space back at once.
 *
 * @param client - The database.
 */
export async function deleteRecords(client: DatabaseClient): Promise<void> {
  await client.execute(sql`truncate ${queryLog}`);
}

/**
 * A record as a row.
 *
 * @param record - The record.
 * @returns The columns of the record's kind.
 */
function toRow(record: QueryRecord): NewRow {
  const { time, ...columns } = storable(record);
  return { ...columns, at: new Date(time) };
}

/**
 * A row as the record it was made of.
 *
 * @param row - The row.
 * @returns The record, with no key for a search's empty column.
 * @throws If the row has not the columns of its kind, which the table's check rules out.
 */
function toRecord(row: Row): QueryRecord {
  const { at, scope, endpoint, query, filters, hits, ms, hook, path } = row;
  const time = at.toISOString();
  if (path !== null) {
    return { kind: "read", time, scope, path };
  }
  const isIncomplete = endpoint === null || query === null || hits === null || ms === null;
  if (isIncomplete) {
    throw new Error(`row ${row.id} of query_log is neither a search nor a read`);
  }
  return {
    kind: "search",
    time,
    endpoint,
    scope,
    query,
    ...(filters ? { filters } : {}),
    hits,
    ms,
    ...(hook ? { hook } : {}),
  };
}

/**
 * Copies a value with every string in it fit for Postgres.
 *
 * @typeParam T - The value's type.
 * @param value - A string, or anything `JSON.parse` could have made.
 * @returns The copy, with U+FFFD for each NUL and each lone surrogate, which Postgres refuses.
 */
function storable<T>(value: T): T;
function storable(value: unknown): unknown {
  if (typeof value === "string") {
    return value.toWellFormed().replaceAll("\0", REPLACEMENT_CHARACTER);
  }
  if (Array.isArray(value)) {
    return value.map((item) => storable(item));
  }
  if (isRecord(value)) {
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [storable(key), storable(item)]),
    );
  }
  return value;
}
