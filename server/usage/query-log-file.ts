import { appendFileSync, renameSync, statSync } from "node:fs";
import { readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { defaults } from "../core/defaults.ts";
import { errorMessage, hasCode } from "../core/errors.ts";
import { isRecord } from "../core/json.ts";
import type { QueryLogStore, QueryRecord } from "./query-log.ts";

/** In the data dir, beside the index. */
const QUERY_LOG_FILE = "query-log.jsonl";

/**
 * The query log's files in a data dir, whether or not they exist.
 *
 * @param dataDir - `RAGDOWN_DATA_DIR`.
 * @returns The rotated file, then the one being written: oldest records first.
 */
export function queryLogFiles(dataDir: string): { rotated: string; current: string } {
  const current = join(dataDir, QUERY_LOG_FILE);
  return { rotated: `${current}.1`, current };
}

/**
 * The query log as JSON lines in the data dir, which is where `stdio` keeps it.
 *
 * @remarks
 * Each process appends on its own, so a reader and the primary share one file; an append is one
 * `write`, which keeps their lines whole.
 */
export class QueryLogFile implements QueryLogStore {
  private readonly current: string;
  private readonly rotated: string;
  private hasFailed = false;

  /** @param dataDir - `RAGDOWN_DATA_DIR`. */
  constructor(dataDir: string) {
    const { current, rotated } = queryLogFiles(dataDir);
    this.current = current;
    this.rotated = rotated;
  }

  /**
   * Appends a record's line, rotating the file first when it is full.
   *
   * @param record - The record.
   */
  append(record: QueryRecord): void {
    const line = `${JSON.stringify(record)}\n`;
    try {
      const size = statSync(this.current, { throwIfNoEntry: false })?.size ?? 0;
      const isFull = size > 0 && size + line.length > defaults.queryLogMaxBytes;
      if (isFull) {
        renameSync(this.current, this.rotated);
      }
      appendFileSync(this.current, line);
      this.hasFailed = false;
    } catch (error) {
      if (!this.hasFailed) {
        console.error(
          `[ragdown] cannot write the query log ${this.current}: ${errorMessage(error)}`,
        );
      }
      this.hasFailed = true;
    }
  }

  /**
   * Reads both files.
   *
   * @returns Every record, oldest first. A line that is not one is skipped.
   */
  async records(): Promise<QueryRecord[]> {
    const lines = [...(await jsonLines(this.rotated)), ...(await jsonLines(this.current))];
    return lines.filter(isQueryRecord);
  }

  /** Deletes both files. */
  async clear(): Promise<void> {
    await rm(this.current, { force: true });
    await rm(this.rotated, { force: true });
  }

  /** Does nothing: every record is in the file by the time `append` returns. */
  async close(): Promise<void> {}
}

/**
 * Reads a file of JSON lines.
 *
 * @param path - The file.
 * @returns Each line's value, leaving out one cut short by a crash; empty when there is no file.
 */
export async function jsonLines(path: string): Promise<unknown[]> {
  const values: unknown[] = [];
  for (const line of (await readIfThere(path)).split("\n")) {
    try {
      values.push(JSON.parse(line));
    } catch {
      // An empty line, or one cut short by a crash mid-write.
    }
  }
  return values;
}

/**
 * Reads a file that may not exist.
 *
 * @param path - The file.
 * @returns Its text, empty when there is no file.
 */
async function readIfThere(path: string): Promise<string> {
  try {
    return await readFile(path, "utf8");
  } catch (error) {
    if (hasCode(error, "ENOENT")) {
      return "";
    }
    throw error;
  }
}

/**
 * Whether a line of the file is a record.
 *
 * @param value - The parsed line.
 * @returns True for either kind of record. Its other fields are not checked.
 */
function isQueryRecord(value: unknown): value is QueryRecord {
  return isRecord(value) && (value.kind === "search" || value.kind === "read");
}
