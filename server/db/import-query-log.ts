import { existsSync } from "node:fs";
import { z } from "zod";
import { defaults } from "../core/defaults.ts";
import type { LoggedHit, QueryRecord } from "../usage/query-log.ts";
import { jsonLines, queryLogFiles } from "../usage/query-log-file.ts";
import { type DatabaseClient, databaseReason } from "./client.ts";
import { insertRecords } from "./query-log-rows.ts";
import { dataImports } from "./schema.ts";
import { setAside } from "./set-aside.ts";

/** What `data_imports` calls the import of the query log's files. */
const QUERY_LOG_IMPORT = "query-log";

const time = z.iso.datetime();
const loggedHit: z.ZodType<LoggedHit> = z.object({
  path: z.string(),
  lines: z.tuple([z.number(), z.number()]),
  similarity: z.number(),
  score: z.number(),
  sources: z.array(z.enum(["dense", "lexical", "link"])),
});
/** A line of the file, checked in full: one row the table refuses would undo the whole import. */
const queryRecord: z.ZodType<QueryRecord> = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("search"),
    time,
    endpoint: z.enum(["ragdown_recall", "ragdown_context", "/api/search"]),
    scope: z.string(),
    query: z.string(),
    filters: z.record(z.string(), z.string()).optional(),
    hits: z.array(loggedHit),
    ms: z.number(),
    hook: z
      .object({
        skipped: z.enum(["short", "command"]).optional(),
        min_score: z.number(),
        seen: z.number(),
        below_min_score: z.number(),
        below_ratio: z.number(),
        over_top_k: z.number(),
        over_budget: z.number(),
        injected: z.array(loggedHit),
      })
      .optional(),
  }),
  z.object({ kind: z.literal("read"), time, scope: z.string(), path: z.string() }),
]);

/**
 * Moves the query log an older version kept in files into the database, once.
 *
 * @param client - The database.
 * @param dataDir - `RAGDOWN_DATA_DIR`, where the files are.
 * @param [keepRows] - The most records to import: the newest.
 *
 * @remarks
 * The files are renamed afterwards. A database that has had this import never has it again, files
 * or not, since `stdio` goes on writing one there. An import that fails is logged, and the next
 * start tries again.
 */
export async function importQueryLog(
  client: DatabaseClient,
  dataDir: string,
  keepRows: number = defaults.queryLogRows,
): Promise<void> {
  const { rotated, current } = queryLogFiles(dataDir);
  const files = [rotated, current].filter((path) => existsSync(path));
  try {
    const importedRows = await client.transaction(async (tx) => {
      const isFirst = await recordImport(tx);
      return isFirst ? importFiles(tx, files, keepRows) : undefined;
    });
    const hasNothingToSay = importedRows === undefined || files.length === 0;
    if (hasNothingToSay) {
      return;
    }
    const outcomes = await Promise.all(files.map(setAside));
    console.error(`[db] imported ${importedRows} query log records: ${outcomes.join("; ")}`);
  } catch (error) {
    console.error(
      `[db] the query log's files in ${dataDir} were not imported, and the next start tries again: ${databaseReason(error)}`,
    );
  }
}

/**
 * Records that the query log's import has run.
 *
 * @param client - The transaction the import runs in.
 * @returns False when it had run before.
 */
async function recordImport(client: DatabaseClient): Promise<boolean> {
  const recorded = await client
    .insert(dataImports)
    .values({ name: QUERY_LOG_IMPORT })
    .onConflictDoNothing({ target: dataImports.name })
    .returning({ id: dataImports.id });
  return recorded.length > 0;
}

/**
 * Saves the newest records of the files.
 *
 * @param client - The transaction the import runs in.
 * @param files - The files, oldest first.
 * @param keepRows - The most records to save.
 * @returns How many were saved. A line that is not a whole record is skipped.
 */
async function importFiles(
  client: DatabaseClient,
  files: readonly string[],
  keepRows: number,
): Promise<number> {
  const lines = (await Promise.all(files.map(jsonLines))).flat();
  const records = lines.flatMap((line) => queryRecord.safeParse(line).data ?? []).slice(-keepRows);
  // One after the other: a row's place among those of the same millisecond is its order of insertion.
  for (let start = 0; start < records.length; start += defaults.queryLogBatchRows) {
    await insertRecords(client, records.slice(start, start + defaults.queryLogBatchRows));
  }
  return records.length;
}
