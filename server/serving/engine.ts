import type { Server } from "node:net";
import type { Config } from "../core/config.ts";
import { defaults } from "../core/defaults.ts";
import { errorMessage } from "../core/errors.ts";
import { isTrue } from "../core/json.ts";
import { Refusal } from "../core/refusal.ts";
import { HttpStatus } from "../core/vocabulary.ts";
import type { HookOverrides } from "../hook/hook-settings.ts";
import { SessionMemory } from "../hook/session-memory.ts";
import { createEmbedder, type Embedder, scoreScale } from "../indexing/embedder.ts";
import { Indexer, isSyncReport, narrowReport, type SyncReport } from "../indexing/indexer.ts";
import {
  type DocumentInfo,
  type FileState,
  type Hit,
  type SearchFilters,
  Store,
} from "../indexing/store.ts";
import { QueryLog } from "../usage/query-log.ts";
import { QueryLogFile } from "../usage/query-log-file.ts";
import { claimSocket, request } from "./primary.ts";

/**
 * Reads a folder's own `ragdown_context` defaults, on every call: only the ones it sets. The folder
 * is empty in single mode, where the docs dir is the folder.
 */
export type HookDefaultsReader = (folder: string) => Promise<HookOverrides>;

/**
 * The running server's state: the embedder, the index, and — when this process is the primary —
 * the indexer and the socket. The tools and routes reach it through a `Scope` (`scope.ts`), which
 * narrows it to one folder.
 */
export class Ragdown {
  readonly config: Config;
  readonly hookDefaults: HookDefaultsReader;
  embedder: Embedder;
  private store: Store;
  private indexer: Indexer | undefined;
  private socket: Server | undefined;
  private takeover: NodeJS.Timeout | undefined;
  /** Chunk ids already returned by `ragdown_context` for each session, so a hook does not repeat itself. */
  readonly sessions = new SessionMemory();
  /** What search was asked and returned, when `config.queryLog` is on. */
  readonly queryLog: QueryLog;

  private constructor(
    config: Config,
    embedder: Embedder,
    store: Store,
    hookDefaults: HookDefaultsReader,
    queryLog: QueryLog,
  ) {
    this.config = config;
    this.hookDefaults = hookDefaults;
    this.queryLog = queryLog;
    this.embedder = embedder;
    this.store = store;
  }

  get role(): "primary" | "reader" {
    return this.indexer ? "primary" : "reader";
  }

  /**
   * Load the embedder, claim the primary role if it is free, open the index and — as primary —
   * start the first sync and the watcher.
   *
   * @param config - The running config; a settings change updates it in place.
   * @param [hookDefaults] - Reads a folder's own hook defaults. Without it no folder has any.
   * @param [queryLog] - Where searches are recorded: a file in the data dir when left out.
   * @returns The engine.
   *
   * @remarks
   * Resolves before that first sync finishes. The caller closes a log it passes.
   */
  static async start(
    config: Config,
    hookDefaults: HookDefaultsReader = async () => ({}),
    queryLog: QueryLog = new QueryLog(config, new QueryLogFile(config.dataDir)),
  ): Promise<Ragdown> {
    const embedder = await createEmbedder(config);
    const unrelated = scoreScale(config.embedder)?.unrelated;
    if (unrelated !== undefined && config.hook.minScore <= unrelated) {
      console.error(
        `[ragdown] the hook's minimum score, ${config.hook.minScore}, is too low for ${config.embedder}, which scores an unrelated prompt up to ${unrelated}: ragdown_context will inject documents into prompts they have nothing to do with. Unset it (RAGDOWN_HOOK_MIN_SCORE, or the server settings in the web UI) to use ${scoreScale(config.embedder)?.minScore}.`,
      );
    }
    let pending: Ragdown | undefined;
    const handler = (req: Record<string, unknown>) => {
      if (!pending) {
        throw new Error("the primary is still starting");
      }
      return pending.handle(req);
    };
    const socket = await claimSocket(config.socketPath, handler);

    const store = socket
      ? await Store.open(config.dataDir, embedder, true)
      : await openAsReader(config.dataDir, embedder);
    const ragdown = new Ragdown(config, embedder, store, hookDefaults, queryLog);
    pending = ragdown;
    if (store.rebuiltBecause) {
      console.error(`[ragdown] rebuilding the index: ${store.rebuiltBecause}`);
    }
    if (socket) {
      ragdown.becomePrimary(socket);
    } else {
      ragdown.watchForTakeover(handler);
    }
    return ragdown;
  }

  /**
   * Search the documents. Never waits for a sync: the first index of a large folder takes minutes,
   * and a partial answer (what is indexed so far) beats a hook that times out.
   *
   * @param filters - the documents to search, with paths relative to the docs folder.
   *
   * At most `config.maxPerDocument` sections of one document come back, when it is set, and the
   * first `config.followLinks` hits bring in the documents their sections link. With
   * `config.recencyBoost`, recently changed documents rank up, their age counted to now.
   */
  async recall(query: string, topK: number, filters: SearchFilters = {}): Promise<Hit[]> {
    return this.store.search(query, topK, filters, {
      perDocument: this.config.maxPerDocument,
      followLinks: this.config.followLinks,
      folders: this.config.mode === "folders",
      ...(this.config.recencyBoost > 0
        ? { recency: { boost: this.config.recencyBoost, nowMs: Date.now() } }
        : {}),
    });
  }

  /** The files the index knows about, with their titles, sorted by path. */
  async documents(): Promise<DocumentInfo[]> {
    return this.store.documents();
  }

  /** Every indexed file's path, relative to the docs folder, and its state. */
  async files(): Promise<Map<string, FileState>> {
    return this.store.files();
  }

  /**
   * Sync (or with `full`, rebuild) the index — here when primary, on the primary otherwise.
   *
   * @param prefixes - the documents the caller is about, relative to the docs folder and each
   *   ending in `/`: a rebuild drops only theirs, and the report counts only them. The sync itself
   *   always covers everything, since it is one diff shared by every caller.
   */
  async sync(full: boolean, prefixes?: string[]): Promise<SyncReport> {
    if (this.indexer) {
      const result = full ? await this.indexer.rebuild(prefixes) : await this.indexer.sync();
      return narrowReport(result, prefixes);
    }
    const report = await request(
      this.config.socketPath,
      { op: "sync", full, ...(prefixes ? { prefixes } : {}) },
      defaults.syncRequestTimeoutMs,
    );
    if (!isSyncReport(report)) {
      throw new Error("the primary answered a sync with something that is not a sync report");
    }
    return report;
  }

  /**
   * The index's status.
   *
   * @param prefixes - as `sync`'s: the last sync counts only the documents under them.
   */
  async stats(includeFiles: boolean, prefixes?: string[]) {
    const files = await this.store.files();
    const lastSync = this.indexer?.lastSync;
    return {
      docs_dir: this.config.docsDir,
      data_dir: this.config.dataDir,
      role: this.role,
      embedder: this.embedder.name,
      read_only: this.config.readOnly,
      files: files.size,
      chunks: await this.store.count(),
      syncing: this.indexer?.syncing ?? null,
      last_sync: lastSync ? { ...narrowReport(lastSync, prefixes), at: lastSync.at } : null,
      ...(includeFiles
        ? {
            file_list: [...files]
              .sort(([a], [b]) => a.localeCompare(b))
              .map(([path, state]) => ({ path, chunks: state.chunks })),
          }
        : {}),
    };
  }

  /**
   * Index with another embedder from now on. The index is dropped and rebuilt from the files, as
   * it is when a start finds a different embedder; searches meanwhile see what is indexed so far.
   *
   * @throws with `status: 409` in a reader: the index is the primary's to rebuild.
   */
  async switchEmbedder(embedder: Embedder): Promise<void> {
    if (!this.indexer) {
      throw new Refusal(
        HttpStatus.Conflict,
        "this process only reads the index: change the embedder where it is built",
      );
    }
    await this.indexer.stop();
    this.embedder = embedder;
    this.store = await Store.open(this.config.dataDir, embedder, true);
    if (this.store.rebuiltBecause) {
      console.error(`[ragdown] rebuilding the index: ${this.store.rebuiltBecause}`);
    }
    this.startIndexer();
  }

  /** Start or stop watching the docs dir, to match `config.watch`. A reader has nothing to watch. */
  setWatch(): void {
    if (!this.indexer) {
      return;
    }
    this.indexer.close();
    if (this.config.watch) {
      this.indexer.watch();
    }
  }

  async close(): Promise<void> {
    clearInterval(this.takeover);
    this.indexer?.close();
    await new Promise<void>((done) => (this.socket ? this.socket.close(() => done()) : done()));
  }

  private async handle(req: Record<string, unknown>): Promise<unknown> {
    switch (req.op) {
      case "sync":
        return this.sync(isTrue(req.full), stringList(req.prefixes));
      default:
        throw new Error(`unknown op: ${String(req.op)}`);
    }
  }

  private becomePrimary(socket: Server): void {
    this.socket = socket;
    this.startIndexer();
    console.error(`[ragdown] primary for ${this.config.docsDir} (index: ${this.config.dataDir})`);
  }

  private startIndexer(): void {
    this.indexer = new Indexer(
      this.config.docsDir,
      this.store,
      this.embedder,
      this.config.mode === "folders",
    );
    void this.indexer.sync().catch((error: unknown) => {
      console.error(`[ragdown] first sync failed: ${errorMessage(error)}`);
    });
    if (this.config.watch) {
      this.indexer.watch();
    }
  }

  private watchForTakeover(handler: (req: Record<string, unknown>) => Promise<unknown>): void {
    this.takeover = setInterval(() => {
      void (async () => {
        const socket = await claimSocket(this.config.socketPath, handler);
        if (!socket) {
          return;
        }
        clearInterval(this.takeover);
        // Reopened writable, so a meta mismatch the old primary left behind is repaired here.
        this.store = await Store.open(this.config.dataDir, this.embedder, true);
        this.becomePrimary(socket);
      })().catch((error: unknown) => {
        console.error(`[ragdown] takeover failed: ${errorMessage(error)}`);
      });
    }, defaults.takeoverIntervalMs);
    this.takeover.unref();
  }
}

/** A list of strings that crossed the socket, or undefined for anything else. */
function stringList(value: unknown): string[] | undefined {
  return Array.isArray(value) && value.every((item) => typeof item === "string")
    ? value
    : undefined;
}

/**
 * A reader that starts in the same instant as a new primary can find no index yet; give the
 * primary a few seconds to create it before calling the index missing.
 */
async function openAsReader(dataDir: string, embedder: Embedder): Promise<Store> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await Store.open(dataDir, embedder, false);
    } catch (error) {
      if (attempt >= defaults.readerOpenAttempts) {
        throw error;
      }
      await new Promise((done) => setTimeout(done, defaults.readerOpenRetryMs));
    }
  }
}
