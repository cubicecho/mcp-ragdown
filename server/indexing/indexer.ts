import { type Dirent, type FSWatcher, watch } from "node:fs";
import { readdir, readFile, stat } from "node:fs/promises";
import { join, relative } from "node:path";
import { contentHash } from "../core/content-hash.ts";
import { defaults } from "../core/defaults.ts";
import { errorMessage } from "../core/errors.ts";
import { isRecord } from "../core/json.ts";
import {
  chunkMarkdown,
  embeddingText,
  readDocumentMeta,
  readSupersedes,
} from "../documents/chunk.ts";
import { isSkippedEntry, MARKDOWN, toPosix } from "../documents/document-paths.ts";
import type { Embedder } from "./embedder.ts";
import type { FileUpdate, Store } from "./store.ts";

/** What one sync did: the documents it added, updated, removed and left alone, and how long. */
export interface SyncReport {
  added: number;
  updated: number;
  removed: number;
  unchanged: number;
  chunks: number;
  ms: number;
}

/** What one sync did to one document, and how many chunks it embedded for it. */
export interface FileChange {
  change: "added" | "updated" | "removed" | "unchanged";
  chunks: number;
}

/**
 * A sync's report with what it did to each document, by path relative to the docs dir, so that
 * whoever asked for one folder can be told about that folder alone (`narrowReport`).
 */
export interface SyncResult extends SyncReport {
  files: Map<string, FileChange>;
}

/**
 * The part of a sync's report about the documents under any of `prefixes` (each ending in `/`), or
 * all of it without them. Every scope shares the one sync, so it is narrowed after the fact.
 */
export function narrowReport(result: SyncResult, prefixes?: string[]): SyncReport {
  const { files, ...whole } = result;
  if (!prefixes) {
    return whole;
  }
  const report: SyncReport = {
    added: 0,
    updated: 0,
    removed: 0,
    unchanged: 0,
    chunks: 0,
    ms: whole.ms,
  };
  for (const [path, { change, chunks }] of files) {
    if (prefixes.some((prefix) => path.startsWith(prefix))) {
      report[change]++;
      report.chunks += chunks;
    }
  }
  return report;
}

/** Whether a value that crossed a process boundary is a whole `SyncReport`. */
export function isSyncReport(value: unknown): value is SyncReport {
  return (
    isRecord(value) &&
    ["added", "updated", "removed", "unchanged", "chunks", "ms"].every(
      (key) => typeof value[key] === "number",
    )
  );
}

/**
 * Keeps the index equal to the folder. Only the primary process holds one.
 *
 * A sync is a diff, not a rebuild: size and mtime decide which files to read, the content hash
 * decides which to re-embed, and files gone from disk are dropped. Syncs never overlap; a change
 * that arrives mid-sync schedules one more.
 */
export class Indexer {
  readonly docsDir: string;
  /** Folders mode: files directly in `docsDir` belong to no folder and are not indexed. */
  readonly skipRootFiles: boolean;
  lastSync: (SyncResult & { at: string }) | undefined;
  private readonly store: Store;
  private readonly embedder: Embedder;
  private running: Promise<SyncResult> | undefined;
  private queued: Promise<SyncResult> | undefined;
  private watcher: FSWatcher | undefined;
  private timer: NodeJS.Timeout | undefined;
  /** The loose files last warned about, so an unchanged list is not logged on every sync. */
  private warnedLoose = "";
  private stopped = false;

  constructor(docsDir: string, store: Store, embedder: Embedder, skipRootFiles = false) {
    this.docsDir = docsDir;
    this.skipRootFiles = skipRootFiles;
    this.store = store;
    this.embedder = embedder;
  }

  /** True while a sync is running; searches meanwhile see the files indexed so far. */
  get syncing(): boolean {
    return this.running !== undefined;
  }

  /**
   * Sync now, or, when a sync is already running, run exactly one more after it — the caller asked
   * because something changed, and the running sync may have listed the folder before it did.
   * Any number of callers during one sync share that one follow-up.
   */
  sync(): Promise<SyncResult> {
    if (this.stopped) {
      return Promise.reject(new Error("the indexer was replaced; sync again"));
    }
    if (this.queued !== undefined) {
      return this.queued;
    }
    if (this.running !== undefined) {
      this.queued = this.running
        .catch(() => undefined)
        .then(() => {
          this.queued = undefined;
          return this.sync();
        });
      return this.queued;
    }
    this.running = this.run().finally(() => {
      this.running = undefined;
    });
    return this.running;
  }

  /**
   * Drop the chunks and index them from scratch: every document's, or with `prefixes` only those
   * under one of them (each ending in `/`), so one folder's rebuild leaves the others searchable.
   */
  async rebuild(prefixes?: string[]): Promise<SyncResult> {
    await this.running?.catch(() => undefined);
    const paths = [...(await this.store.files()).keys()].filter(
      (path) => !prefixes || prefixes.some((prefix) => path.startsWith(prefix)),
    );
    await this.store.apply([], paths);
    return this.sync();
  }

  /** Watch the folder recursively and sync after each burst of changes. */
  watch(): void {
    const schedule = () => {
      clearTimeout(this.timer);
      this.timer = setTimeout(() => void this.sync().catch(logFailure), defaults.watchDebounceMs);
    };
    try {
      this.watcher = watch(this.docsDir, { recursive: true, persistent: false }, (_event, name) => {
        // `.git/index` and editor swap files change on every save and are never indexed.
        if (name?.split(/[/\\]/).some((part) => part.startsWith("."))) {
          return;
        }
        // A directory rename reports the directory, which has no extension; sync for those too.
        if (!name || MARKDOWN.test(name) || !/\.[^/\\]+$/.test(name)) {
          schedule();
        }
      });
      this.watcher.on("error", (error) => {
        console.error(`[indexer] watch failed, polling every 60 s: ${errorMessage(error)}`);
        this.watcher?.close();
        this.poll();
      });
    } catch (error) {
      console.error(
        `[indexer] cannot watch ${this.docsDir}, polling every 60 s: ${errorMessage(error)}`,
      );
      this.poll();
    }
  }

  close(): void {
    this.watcher?.close();
    this.watcher = undefined;
    clearTimeout(this.timer);
    clearInterval(this.timer);
  }

  /**
   * Stop for good and wait out a sync in flight, so nothing this indexer embedded is written
   * after the store is handed to another one.
   */
  async stop(): Promise<void> {
    this.close();
    this.stopped = true;
    await this.running?.catch(() => undefined);
    await this.queued?.catch(() => undefined);
  }

  private poll(): void {
    this.timer = setInterval(() => void this.sync().catch(logFailure), defaults.pollFallbackMs);
    this.timer.unref();
  }

  private async run(): Promise<SyncResult> {
    const started = performance.now();
    const loose: string[] = [];
    const onDisk = await listMarkdown(this.docsDir, this.skipRootFiles ? loose : undefined);
    const looseKey = loose.join("\n");
    if (looseKey !== this.warnedLoose) {
      this.warnedLoose = looseKey;
      if (loose.length > 0) {
        console.error(
          `[indexer] not indexing ${loose.length} file(s) outside every folder (${loose.slice(0, defaults.looseFilesNamed).join(", ")}${loose.length > defaults.looseFilesNamed ? ", …" : ""}): move them into a folder`,
        );
      }
    }
    const indexed = await this.store.files();
    const files = new Map<string, FileChange>();
    const report: SyncResult = {
      added: 0,
      updated: 0,
      removed: 0,
      unchanged: 0,
      chunks: 0,
      ms: 0,
      files,
    };

    const removed = [...indexed.keys()].filter((path) => !onDisk.has(path));
    report.removed = removed.length;
    for (const path of removed) {
      files.set(path, { change: "removed", chunks: 0 });
    }

    let batch: FileUpdate[] = [];
    let batchChunks = 0;
    const flush = async () => {
      const texts = batch.flatMap((u) => u.chunks.map(embeddingText));
      const vectors = await this.embedder.embed(texts, "document");
      let offset = 0;
      for (const update of batch) {
        update.vectors = vectors.slice(offset, offset + update.chunks.length);
        offset += update.chunks.length;
      }
      await this.store.apply(batch, removed.splice(0));
      batch = [];
      batchChunks = 0;
    };

    for (const [path, { mtimeMs, size }] of onDisk) {
      const known = indexed.get(path);
      if (known && known.mtimeMs === mtimeMs && known.size === size) {
        report.unchanged++;
        files.set(path, { change: "unchanged", chunks: 0 });
        continue;
      }
      let source: string;
      try {
        source = await readFile(join(this.docsDir, path), "utf8");
      } catch (error) {
        // Deleted between the listing and the read; the next sync will see it gone.
        console.error(`[indexer] skipped ${path}: ${errorMessage(error)}`);
        continue;
      }
      const hash = contentHash(source);
      if (known?.hash === hash) {
        report.unchanged++;
        files.set(path, { change: "unchanged", chunks: 0 });
        continue;
      }
      const chunks = chunkMarkdown(source, path);
      const change = known ? "updated" : "added";
      report[change]++;
      report.chunks += chunks.length;
      files.set(path, { change, chunks: chunks.length });
      batch.push({
        path,
        hash,
        mtimeMs,
        size,
        chunks,
        vectors: [],
        supersedes: readSupersedes(source, path),
        ...readDocumentMeta(source),
      });
      batchChunks += chunks.length;
      if (batchChunks >= defaults.syncBatchChunks) {
        await flush();
      }
    }
    if (batch.length > 0 || removed.length > 0) {
      await flush();
    }

    if (report.added + report.updated + report.removed > 0) {
      await this.store.compact();
    }
    report.ms = Math.round(performance.now() - started);
    this.lastSync = { ...report, at: new Date().toISOString() };
    if (report.added + report.updated + report.removed > 0) {
      console.error(
        `[indexer] +${report.added} ~${report.updated} -${report.removed} files, ${report.chunks} chunks embedded in ${report.ms} ms`,
      );
    }
    return report;
  }
}

/**
 * Every Markdown file under `root`, keyed by its `/`-separated relative path. Dot-directories and
 * `node_modules` are skipped, and symlinks are not followed, so a link cycle cannot hang a sync.
 *
 * @param loose - when given, files directly in `root` are left out and their names pushed here.
 */
export async function listMarkdown(
  root: string,
  loose?: string[],
): Promise<Map<string, { mtimeMs: number; size: number }>> {
  const files = new Map<string, { mtimeMs: number; size: number }>();
  const walk = async (dir: string): Promise<void> => {
    let entries: Dirent[];
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch (error) {
      console.error(`[indexer] skipped ${dir}: ${errorMessage(error)}`);
      return;
    }
    for (const entry of entries) {
      if (isSkippedEntry(entry.name)) {
        continue;
      }
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        await walk(full);
      } else if (entry.isFile() && MARKDOWN.test(entry.name)) {
        if (loose && dir === root) {
          loose.push(entry.name);
          continue;
        }
        try {
          const info = await stat(full);
          const path = toPosix(relative(root, full));
          files.set(path, { mtimeMs: info.mtimeMs, size: info.size });
        } catch (error) {
          console.error(`[indexer] skipped ${full}: ${errorMessage(error)}`);
        }
      }
    }
  };
  await walk(root);
  return files;
}

function logFailure(error: unknown): void {
  console.error(`[indexer] sync failed: ${errorMessage(error)}`);
}
