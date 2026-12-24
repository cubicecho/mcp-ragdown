import { setImmediate as yieldToRequests } from "node:timers/promises";
import { defaults } from "../core/defaults.ts";
import type { QueryLogStore, QueryRecord } from "../usage/query-log.ts";
import { type DatabaseClient, databaseReason, withTimeLimit } from "./client.ts";
import { deleteRecords, insertRecords, pruneRecords, recordsPage } from "./query-log-rows.ts";

/** How the log's records are saved and read. */
export interface QueryLogTableSettings {
  /** How many records the table keeps: the newest. */
  keepRows: number;
  /** How many records are saved between two removals of the ones past `keepRows`. */
  pruneRows: number;
  /** How long a record waits for others to be saved with, in milliseconds. */
  flushMs: number;
  /** The most records of one insert. */
  batchRows: number;
  /** The most records waiting to be saved; past this, new ones are dropped. */
  pendingRows: number;
  /** The most records of one query when the log is read. */
  pageRows: number;
  /** How long `close` waits for the last records, in milliseconds. */
  closeMs: number;
}

/**
 * The query log in the database, which is where `serve` keeps it.
 *
 * @remarks
 * `append` only adds to a list in memory, and one writer at a time saves the list in batches: PGlite
 * runs in this thread, so a query holds requests up whether or not anyone awaits it. A batch that
 * cannot be saved is lost.
 */
export class QueryLogTable implements QueryLogStore {
  private readonly client: DatabaseClient;
  private readonly settings: QueryLogTableSettings;
  /** Records not saved yet, oldest first. */
  private readonly pending: QueryRecord[] = [];
  private timer: NodeJS.Timeout | undefined;
  /** The writer, while it runs. */
  private writing: Promise<void> | undefined;
  /** Records saved since the ones past `keepRows` were last removed. */
  private savedSincePrune = 0;
  /** Whether the last write failed, which was logged then. */
  private hasFailed = false;
  /** Whether the last removal of old records failed, which was logged then. */
  private hasPruneFailed = false;
  private isClosed = false;

  /**
   * @param client - The database, migrated.
   * @param [overrides] - Settings to change.
   */
  constructor(client: DatabaseClient, overrides: Partial<QueryLogTableSettings> = {}) {
    this.client = client;
    this.settings = {
      keepRows: defaults.queryLogRows,
      pruneRows: defaults.queryLogPruneRows,
      flushMs: defaults.queryLogFlushMs,
      batchRows: defaults.queryLogBatchRows,
      pendingRows: defaults.queryLogPendingRows,
      pageRows: defaults.queryLogPageRows,
      closeMs: defaults.queryLogCloseMs,
      ...overrides,
    };
  }

  /**
   * Puts a record on the list, to be saved within `flushMs`.
   *
   * @param record - The record.
   */
  append(record: QueryRecord): void {
    if (this.isClosed) {
      return;
    }
    const isFull = this.pending.length >= this.settings.pendingRows;
    if (isFull) {
      this.reportOnce("the database is not keeping up");
      return;
    }
    this.pending.push(record);
    this.timer ??= setTimeout(() => {
      this.timer = undefined;
      void this.flush();
    }, this.settings.flushMs);
  }

  /**
   * Reads the log, a page at a time.
   *
   * @returns Every record, oldest first.
   * @throws If the database fails, without its reason, which is logged.
   */
  async records(): Promise<QueryRecord[]> {
    await this.flush();
    return this.orRefuse("read", async () => {
      const all: QueryRecord[] = [];
      let page = await recordsPage(this.client, this.settings.pageRows);
      all.push(...page.records);
      while (page.next) {
        await yieldToRequests();
        page = await recordsPage(this.client, this.settings.pageRows, page.next);
        all.push(...page.records);
      }
      return all;
    });
  }

  /**
   * Deletes every record, the ones not saved yet included.
   *
   * @throws If the database fails, without its reason, which is logged.
   */
  async clear(): Promise<void> {
    this.pending.length = 0;
    // A batch on its way to the table would otherwise land in it after the delete.
    await this.writing;
    await this.orRefuse("cleared", () => deleteRecords(this.client));
  }

  /** Saves what is on the list, for at most `closeMs`, and takes no more records. Never throws. */
  async close(): Promise<void> {
    this.isClosed = true;
    try {
      await withTimeLimit(this.flush(), this.settings.closeMs);
    } catch (error) {
      console.error(`[db] the last of the query log was not saved: ${databaseReason(error)}`);
    }
  }

  /**
   * Saves the list now.
   *
   * @returns Once the list is empty. Never rejects.
   */
  private flush(): Promise<void> {
    if (!this.writing) {
      clearTimeout(this.timer);
      this.timer = undefined;
      this.writing = this.writePending().finally(() => {
        this.writing = undefined;
      });
    }
    return this.writing;
  }

  /** Saves the list batch by batch until it is empty, letting requests in between two batches. */
  private async writePending(): Promise<void> {
    while (this.pending.length > 0) {
      const batch = this.pending.splice(0, this.settings.batchRows);
      try {
        await insertRecords(this.client, batch);
        this.savedSincePrune += batch.length;
        this.hasFailed = false;
        await this.pruneWhenDue();
      } catch (error) {
        this.reportOnce(databaseReason(error));
      }
      await yieldToRequests();
    }
  }

  /**
   * Removes the records past `keepRows`, once `pruneRows` were saved since the last time.
   *
   * @remarks
   * Never throws. A failure is logged once until a removal succeeds, and the next batch tries again.
   */
  private async pruneWhenDue(): Promise<void> {
    const isPruneDue = this.savedSincePrune >= this.settings.pruneRows;
    if (!isPruneDue) {
      return;
    }
    try {
      await pruneRecords(this.client, this.settings.keepRows);
      this.savedSincePrune = 0;
      this.hasPruneFailed = false;
    } catch (error) {
      if (!this.hasPruneFailed) {
        console.error(`[db] cannot remove old query log records: ${databaseReason(error)}`);
      }
      this.hasPruneFailed = true;
    }
  }

  /**
   * Logs that records are being lost, unless that was already said since the last one was saved.
   *
   * @param reason - Why.
   */
  private reportOnce(reason: string): void {
    if (!this.hasFailed) {
      console.error(`[db] cannot write the query log, so records are lost: ${reason}`);
    }
    this.hasFailed = true;
  }

  /**
   * Runs a query a request waits for.
   *
   * @typeParam T - What the query answers with.
   * @param done - What the query does to the log, as in "could not be read".
   * @param query - The query.
   * @returns What `query` returned.
   * @throws If it fails. Drizzle's own message, the SQL and its values, is not in the error's.
   */
  private async orRefuse<T>(done: string, query: () => Promise<T>): Promise<T> {
    try {
      return await query();
    } catch (error) {
      console.error(`[db] the query log could not be ${done}: ${databaseReason(error)}`);
      throw new Error(`the query log could not be ${done}: the database failed`, { cause: error });
    }
  }
}
