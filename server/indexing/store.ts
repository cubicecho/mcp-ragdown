import { mkdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import * as lancedb from "@lancedb/lancedb";
import { Field, FixedSizeList, Float32, Float64, Int32, Schema, Utf8 } from "apache-arrow";
import { defaults } from "../core/defaults.ts";
import { errorMessage } from "../core/errors.ts";
import { isRecord } from "../core/json.ts";
import { writeAtomic } from "../core/write-atomic.ts";
import { CHUNKER_VERSION, type Chunk, embeddingText } from "../documents/chunk.ts";
import { findLinks, type LinkDocument, resolveRef } from "../documents/links.ts";
import type { Embedder } from "./embedder.ts";
import { holdsName, namesSomething } from "./identifiers.ts";

const TABLE = "chunks";
/** Characters of a file's hash in the ids of its chunks. */
const ID_HASH_CHARS = 12;
/** What is left of a recency boost after one half-life. */
const HALF = 0.5;
/** Milliseconds in a day, for a document's age. */
const DAY_MS = 86_400_000;
/** The meta file's permission bits: readable and writable by its owner only. */
const META_FILE_MODE = 0o600;
/**
 * Bumped whenever the table's columns or indexes change, so an index built by the old layout is
 * rebuilt rather than queried with columns it does not have. Separate from `CHUNKER_VERSION`: the
 * chunks may be unchanged and still be stored differently.
 */
const INDEX_VERSION = 6;

/** What the index remembers about a file, to decide on the next sync whether it changed. */
export interface FileState {
  hash: string;
  mtimeMs: number;
  size: number;
  chunks: number;
}

/** A document as the index lists it: one entry for all its chunks. */
export interface DocumentInfo {
  path: string;
  title: string;
  mtimeMs: number;
  size: number;
  chunks: number;
  tags: string[];
  aliases: string[];
  /** Root-relative paths this document's frontmatter says it replaces. */
  supersedes: string[];
  /** The frontmatter's `description`: what the document is, in a line. Empty when it has none. */
  description: string;
  /** The frontmatter's `created_by`: the tool that wrote it. Empty for a document the user wrote. */
  createdBy: string;
  /** The frontmatter's `session`: the conversation it was written in. Empty when not recorded. */
  session: string;
  /** Every top-level frontmatter key and its values, lowercased (`readDocumentMeta`). */
  fields: Record<string, string[]>;
}

/** How `Store.search` shapes its result, past what it searches for. */
export interface SearchOptions {
  /**
   * The most chunks of one document in the result, the places it frees taken by the next-best
   * chunks of other documents (or of the same ones, when the pool has no more); 0 is no cap.
   */
  perDocument?: number;
  /**
   * How many of the best hits have the links in their own section followed: the
   * `defaults.linkedSections` sections of each linked document closest to the query are placed
   * right after the hit. 0 follows none.
   */
  followLinks?: number;
  /**
   * Whether a path's first segment is the folder its links resolve within (`serve`), rather than
   * the whole index being one folder (`stdio`).
   */
  folders?: boolean;
  /** Ranks recently changed documents up (`recencyShare`), in a query that names nothing. */
  recency?: Recency;
}

/** How much a recently changed document ranks up, and the time its age is counted to. */
export interface Recency {
  /** Rank-1 RRF shares for a document changed at `nowMs`, halved every `defaults.recencyHalfLifeDays`. */
  boost: number;
  /** Now, in epoch milliseconds. */
  nowMs: number;
}

/** Who a document says wrote it: an `agent` when its frontmatter has `created_by`, else the `user`. */
export type WrittenBy = "agent" | "user";

/** What a search is narrowed to. A document must pass every filter set; none set is no filter. */
export interface SearchFilters {
  /**
   * Only files under any of these paths, relative to the docs root; an empty list is nowhere to
   * search, so it finds nothing.
   */
  pathPrefixes?: string[];
  /** Only documents with this tag or one nested under it (`project` takes in `project/alpha`). */
  tag?: string;
  /** Only documents an agent wrote, or only the ones the user did. */
  writtenBy?: WrittenBy;
  /** Only documents whose file changed at or after this time, in epoch milliseconds. */
  since?: number;
  /** Only documents whose file changed before this time, in epoch milliseconds. */
  before?: number;
  /**
   * Only documents whose frontmatter gives each key this value, or a list holding it; keys and
   * values compare case-insensitively. Keys are as `FIELD_KEY` allows. Empty is no filter.
   */
  frontmatter?: Record<string, string>;
}

/** A document read, chunked and embedded, ready to replace what the index holds for its path. */
export interface FileUpdate {
  path: string;
  hash: string;
  mtimeMs: number;
  size: number;
  chunks: Chunk[];
  vectors: Float32Array[];
  /** Paths, relative to the docs root, this file's frontmatter says it replaces. */
  supersedes: string[];
  /** Frontmatter and inline tags, lowercased without `#` (`readDocumentMeta`); none when omitted. */
  tags?: string[];
  /** Frontmatter aliases: other names the document answers to in a wikilink; none when omitted. */
  aliases?: string[];
  /** Frontmatter `description` (`readDocumentMeta`); empty when omitted. Never embedded. */
  description?: string;
  /** Frontmatter `created_by` and `session` (`readDocumentMeta`); empty when omitted. */
  createdBy?: string;
  session?: string;
  /** Every top-level frontmatter key and its values (`readDocumentMeta`); none when omitted. */
  fields?: Record<string, string[]>;
}

/** One chunk a search returned. */
export interface Hit {
  id: string;
  path: string;
  title: string;
  heading: string;
  text: string;
  lineStart: number;
  lineEnd: number;
  /**
   * Fused score; only meaningful for ordering within one search. Reciprocal rank, or 0–1 for a
   * query that names something, which is fused by score.
   */
  score: number;
  /** Cosine similarity of the query and the chunk, 0–1 for related text; comparable across queries. */
  similarity: number;
  /** Which retrievers nominated the chunk; `link` when a better hit's section links its document. */
  sources: ("dense" | "lexical" | "link")[];
  /** The document's tags. */
  tags: string[];
  /** The document's frontmatter aliases: other names it answers to. */
  aliases: string[];
  /** The document's frontmatter `created_by`; empty for a document the user wrote. */
  createdBy: string;
  /** When the document's file last changed, as the index saw it. */
  mtimeMs: number;
  /**
   * The folder `path` is relative to, on a hit the root endpoint returns: there the caller names
   * the folder again to read the document. Unset where the endpoint itself is the folder.
   */
  folder?: string;
}

interface Meta {
  embedder: string;
  dim: number;
  chunker_version: number;
  index_version: number;
}

/** The columns a `Hit` is built from: everything a search reads except the vector. */
const HIT_COLUMNS = [
  "id",
  "path",
  "title",
  "heading",
  "text",
  "tags",
  "aliases",
  "created_by",
  "mtime_ms",
  "line_start",
  "line_end",
] as const;
type HitRow = Pick<Row, (typeof HIT_COLUMNS)[number]>;
/**
 * A row from either retriever, carrying the cosine of the query and the chunk. Each side works it
 * out from what it has — the dense one from `_distance`, the lexical one from the stored vector —
 * so fusion never has to ask where a row came from.
 */
type ScoredRow = HitRow & { similarity: number };

interface Row {
  id: string;
  path: string;
  file_hash: string;
  mtime_ms: number;
  size: number;
  chunk_index: number;
  title: string;
  heading: string;
  text: string;
  /** What the full-text index sees: the breadcrumb and the text, as `embeddingText` builds it. */
  search_text: string;
  /** The file's `supersedes` frontmatter, newline-separated; the same on every row of a file. */
  supersedes: string;
  /**
   * The document's tags, space-separated with a space at each end (` a b/c `), so a tag filter is a
   * substring test for ` a ` or ` a/`. Empty for none. Tags never contain spaces.
   */
  tags: string;
  /** The document's aliases, newline-separated. */
  aliases: string;
  /** The file's `description` frontmatter; the same on every row of a file. */
  description: string;
  /** The file's `created_by` and `session` frontmatter; the same on every row of a file. */
  created_by: string;
  session: string;
  /**
   * The document's frontmatter as lowercased `key=value` lines, one per value of a list, with a
   * newline at each end (`\nstatus=draft\n`), so a field filter is a substring test. Empty for none.
   */
  fields: string;
  line_start: number;
  line_end: number;
  /** Written as a number array; read back as an Arrow vector. */
  vector: unknown;
}

/**
 * The LanceDB table of chunks and the one meta file that says how it was built.
 *
 * The index is derived data: the Markdown files are the truth. So any disagreement between the
 * meta file and the running configuration is settled by dropping the table, never by migrating it.
 */
export class Store {
  readonly dataDir: string;
  /** Why the table was dropped at open, or undefined when it was reused. */
  readonly rebuiltBecause: string | undefined;
  private readonly table: lancedb.Table;
  private readonly embedder: Embedder;
  /** `supersededPaths`, until the next `apply` makes it stale. */
  private superseded: Set<string> | undefined;
  /** `linkDocuments`, until the next `apply` makes it stale. */
  private linkable: LinkDocument[] | undefined;
  /** Whether the table has a vector index, so `compact` asks the table only until it does. */
  private vectorIndexed = false;

  private constructor(
    dataDir: string,
    table: lancedb.Table,
    embedder: Embedder,
    rebuiltBecause: string | undefined,
  ) {
    this.dataDir = dataDir;
    this.table = table;
    this.embedder = embedder;
    this.rebuiltBecause = rebuiltBecause;
  }

  /**
   * Open the index under `dataDir`, creating it on first use.
   *
   * @param writable - a reader never drops a table it disagrees with — that is the writer's call —
   *   and instead fails, since its query vectors would be meaningless against the stored ones.
   */
  static async open(dataDir: string, embedder: Embedder, writable: boolean): Promise<Store> {
    await mkdir(dataDir, { recursive: true });
    // An interval of 0 re-checks the table version on every read, so a process that is not the
    // writer sees the writer's commits immediately.
    const db = await lancedb.connect(join(dataDir, "lance"), { readConsistencyInterval: 0 });
    const wanted: Meta = {
      embedder: embedder.name,
      dim: embedder.dim,
      chunker_version: CHUNKER_VERSION,
      index_version: INDEX_VERSION,
    };
    const metaPath = join(dataDir, "meta.json");
    const existing = await readMeta(metaPath);
    // Only ever one table, so the first page is all of them.
    const names = (await db.listTables({ limit: 100 })).tables;

    let rebuiltBecause: string | undefined;
    if (names.includes(TABLE)) {
      if (!existing) {
        rebuiltBecause = "the index has no meta file";
      } else if (existing.embedder !== wanted.embedder) {
        rebuiltBecause = `the embedder changed from ${existing.embedder} to ${wanted.embedder}`;
      } else if (existing.chunker_version !== wanted.chunker_version) {
        rebuiltBecause = `the chunker changed from v${existing.chunker_version} to v${wanted.chunker_version}`;
      } else if (existing.index_version !== wanted.index_version) {
        rebuiltBecause = `the index layout changed from v${existing.index_version ?? 0} to v${wanted.index_version}`;
      }
    }
    if (rebuiltBecause && !writable) {
      throw new Error(
        `the index needs a rebuild (${rebuiltBecause}); start the primary server first`,
      );
    }

    if (rebuiltBecause || !names.includes(TABLE)) {
      if (!writable) {
        throw new Error("the index does not exist yet; start the primary server first");
      }
      if (names.includes(TABLE)) {
        await db.dropTable(TABLE);
      }
      const table = await db.createEmptyTable(TABLE, schema(embedder.dim));
      await table.createIndex("search_text", { config: lancedb.Index.fts() });
      await writeAtomic(metaPath, `${JSON.stringify(wanted, null, 2)}\n`, META_FILE_MODE);
      return new Store(dataDir, table, embedder, rebuiltBecause);
    }
    return new Store(dataDir, await db.openTable(TABLE), embedder, undefined);
  }

  /** Every indexed file and what it looked like when it was indexed. Scans only four columns. */
  async files(): Promise<Map<string, FileState>> {
    const rows: Pick<Row, "path" | "file_hash" | "mtime_ms" | "size">[] = await this.table
      .query()
      .select(["path", "file_hash", "mtime_ms", "size"])
      .toArray();
    const files = new Map<string, FileState>();
    for (const row of rows) {
      const state = files.get(row.path);
      if (state) {
        state.chunks++;
      } else {
        files.set(row.path, {
          hash: row.file_hash,
          mtimeMs: row.mtime_ms,
          size: row.size,
          chunks: 1,
        });
      }
    }
    return files;
  }

  /** Every indexed file with its title, for listing rather than diffing. */
  async documents(): Promise<DocumentInfo[]> {
    const rows: Pick<
      Row,
      | "path"
      | "title"
      | "mtime_ms"
      | "size"
      | "tags"
      | "aliases"
      | "supersedes"
      | "description"
      | "created_by"
      | "session"
      | "fields"
    >[] = await this.table
      .query()
      .select([
        "path",
        "title",
        "mtime_ms",
        "size",
        "tags",
        "aliases",
        "supersedes",
        "description",
        "created_by",
        "session",
        "fields",
      ])
      .toArray();
    const docs = new Map<string, DocumentInfo>();
    for (const row of rows) {
      const doc = docs.get(row.path);
      if (doc) {
        doc.chunks++;
      } else {
        docs.set(row.path, {
          path: row.path,
          title: row.title,
          mtimeMs: row.mtime_ms,
          size: row.size,
          chunks: 1,
          tags: splitTags(row.tags),
          aliases: splitAliases(row.aliases),
          supersedes: row.supersedes ? row.supersedes.split("\n") : [],
          description: row.description,
          createdBy: row.created_by,
          session: row.session,
          fields: splitFields(row.fields),
        });
      }
    }
    return [...docs.values()].sort((a, b) => a.path.localeCompare(b.path));
  }

  /**
   * Replace the chunks of `updates` and drop every chunk of `removed`, in one delete and one add.
   * A reader between the two briefly sees those files as absent, never as half-updated.
   */
  async apply(updates: FileUpdate[], removed: string[]): Promise<void> {
    const paths = [...updates.map((u) => u.path), ...removed];
    if (paths.length === 0) {
      return;
    }
    await this.table.delete(`path IN (${paths.map(sqlString).join(", ")})`);
    const rows: Row[] = updates.flatMap((u) =>
      u.chunks.map((chunk, i) => ({
        id: `${u.path}#${chunk.index}@${u.hash.slice(0, ID_HASH_CHARS)}`,
        path: u.path,
        file_hash: u.hash,
        mtime_ms: u.mtimeMs,
        size: u.size,
        chunk_index: chunk.index,
        title: chunk.title,
        heading: chunk.heading,
        text: chunk.text,
        // Lexical search sees the breadcrumb the embedder sees: a table of settings says
        // "Replicas | 2 | 12" and never names the service its heading names. The first chunk also
        // carries the aliases, so a search for a document's other name finds it; once, not on every
        // chunk, where it would lift a whole long document over the section that answers.
        search_text:
          chunk.index === 0 && u.aliases?.length
            ? `${embeddingText(chunk)}\n\n${u.aliases.join("\n")}`
            : embeddingText(chunk),
        supersedes: u.supersedes.join("\n"),
        tags: u.tags?.length ? ` ${u.tags.join(" ")} ` : "",
        aliases: u.aliases?.join("\n") ?? "",
        description: u.description ?? "",
        created_by: u.createdBy ?? "",
        session: u.session ?? "",
        fields: joinFields(u.fields ?? {}),
        line_start: chunk.lineStart,
        line_end: chunk.lineEnd,
        vector: Array.from(u.vectors[i] ?? []),
      })),
    );
    if (rows.length > 0) {
      await this.table.add(rows as unknown as Record<string, unknown>[]);
    }
    this.superseded = undefined;
    this.linkable = undefined;
  }

  /**
   * Every document's path and aliases, which is all a wikilink resolves against. Cached as
   * `supersededPaths` is, and read from each document's first chunk only.
   */
  private async linkDocuments(): Promise<LinkDocument[]> {
    if (this.linkable) {
      return this.linkable;
    }
    const rows: Pick<Row, "path" | "aliases">[] = await this.table
      .query()
      .where("chunk_index = 0")
      .select(["path", "aliases"])
      .toArray();
    this.linkable = rows.map((row) => ({ path: row.path, aliases: splitAliases(row.aliases) }));
    return this.linkable;
  }

  /**
   * Every path some other document's frontmatter replaces, so search can leave the old one out.
   * Cached because it is read on every search and changes only when the index does; the scan reads
   * one column of the few rows that name anything, not the table.
   */
  async supersededPaths(): Promise<Set<string>> {
    if (this.superseded) {
      return this.superseded;
    }
    const rows: Pick<Row, "supersedes">[] = await this.table
      .query()
      .where("supersedes <> ''")
      .select(["supersedes"])
      .toArray();
    const paths = new Set<string>();
    for (const row of rows) {
      for (const path of row.supersedes.split("\n")) {
        paths.add(path);
      }
    }
    this.superseded = paths;
    return paths;
  }

  /**
   * Fold the small files the adds and deletes left behind, bring the full-text index up to date and
   * delete old table versions. The one-minute grace keeps a reader mid-query on its version.
   *
   * `optimize` also folds new chunks into the vector index, if there is one; rows it has not
   * reached yet are still scanned, so a search never misses a chunk that is in the table.
   */
  async compact(): Promise<void> {
    await this.table.optimize({ cleanupOlderThan: new Date(Date.now() - defaults.compactGraceMs) });
    await this.ensureVectorIndex();
  }

  /**
   * Build the vector index once the table is big enough to want one, and never before: under
   * `defaults.vectorIndexMinRows` a flat scan is the faster answer and an exact one.
   *
   * IVF-flat, because it stores the vectors themselves rather than a quantisation of them: measured
   * over 10k and 100k chunks it returns exactly what the flat scan returns, two to five times
   * faster, and builds in about a second. The quantised indexes are faster again at 100k and lose
   * 5-20% of the true neighbours, which is a bad trade for a hook that injects four chunks.
   */
  private async ensureVectorIndex(): Promise<void> {
    if (this.vectorIndexed) {
      return;
    }
    try {
      const indices = await this.table.listIndices();
      if (indices.some((index) => index.columns.includes("vector"))) {
        this.vectorIndexed = true;
        return;
      }
      const rows = await this.table.countRows();
      if (rows < defaults.vectorIndexMinRows) {
        return;
      }
      console.error(`[store] building the vector index over ${rows} chunks`);
      await this.table.createIndex("vector", {
        config: lancedb.Index.ivfFlat({ distanceType: "cosine" }),
      });
      this.vectorIndexed = true;
    } catch (error) {
      // The index is an optimisation; a flat scan still answers every query. Trying again on the
      // next sync costs a `listIndices` call.
      console.error(`[store] could not build the vector index: ${errorMessage(error)}`);
    }
  }

  async count(): Promise<number> {
    return this.table.countRows();
  }

  /**
   * Hybrid search: nearest chunks by cosine similarity and best chunks by BM25, fused by reciprocal
   * rank. Lexical search is what finds an exact error string or flag name that an embedding blurs;
   * dense search is what finds the paragraph that answers a question in other words. A query that
   * names something (`identifiers.ts`) is fused by score and weighted to BM25 instead: by rank, a
   * chunk both sides half-agree on beats the one chunk that holds the name. Under rank fusion, a
   * chunk of a document the query calls by one of its aliases gets one more rank-1 share: the
   * embedder has never seen an alias, and BM25 sees it on the document's first chunk only; with
   * `options.recency`, every chunk gets a share that shrinks with its document's age. A
   * document another document's frontmatter supersedes is left out, though `readDocument` still
   * opens it.
   *
   * With `options.followLinks`, a best hit whose section links other documents brings their
   * closest sections in right after it, under the same filters, each with its own similarity: a
   * note that says "see [[Restore procedure]]" brings the procedure with it.
   *
   * @param filters - limit both retrievers, and the linked sections, to the documents they pass.
   */
  async search(
    query: string,
    limit: number,
    filters: SearchFilters = {},
    options: SearchOptions = {},
  ): Promise<Hit[]> {
    const { perDocument = 0, followLinks = 0, folders = false, recency } = options;
    if (filters.pathPrefixes?.length === 0) {
      return [];
    }
    const [queryVector] = await this.embedder.embed([query], "query");
    if (!queryVector) {
      return [];
    }
    const pool = Math.max(limit * defaults.searchPoolPerHit, defaults.minSearchPool);
    // A replaced fact that still reads as confident prose is worse than no hit at all. Filtered
    // here rather than after fusion, so a replaced document cannot take up the pool a current one
    // would have filled.
    const where = filterClause(filters, await this.supersededPaths());

    // The dense side asks for `_distance` and leaves the vector column behind: for a cosine search
    // the distance is 1 - similarity, so a vector per row would be copied out only to recompute a
    // number the search already knows. The lexical side still reads it, since a chunk only BM25
    // found has no distance and its similarity is what the hook gates on.
    let dense = this.table
      .vectorSearch(queryVector)
      .distanceType("cosine")
      .select([...HIT_COLUMNS, "_distance"]);
    if (where) {
      dense = dense.where(where);
    }
    const denseRows = (await dense.limit(pool).toArray()) as (HitRow & { _distance: number })[];
    const denseScored: ScoredRow[] = denseRows.map(({ _distance, ...row }) => ({
      ...row,
      similarity: 1 - _distance,
    }));

    let lexicalScored: ScoredRow[] = [];
    const bm25 = new Map<string, number>();
    if (/[\p{L}\p{N}]/u.test(query)) {
      try {
        // On the chunk with its breadcrumb, as the dense side is. BM25 on the body alone loses
        // every chunk that never repeats its own subject — a table of settings, a list of steps —
        // and a lexical ranking that bad drags the fused one below dense search on its own.
        let lexical = this.table.search(query, "fts", "search_text");
        if (where) {
          lexical = lexical.where(where);
        }
        const rows = (await lexical.limit(pool).toArray()) as (HitRow & {
          vector: unknown;
          _score: number;
        })[];
        lexicalScored = rows.map(({ vector, _score, ...row }) => {
          bm25.set(row.id, _score);
          return { ...row, similarity: cosine(queryVector, vector) };
        });
      } catch (error) {
        // A query the full-text parser rejects still has a dense answer; losing half the ranking
        // is better than failing the call.
        console.error(`[store] full-text search failed, using dense only: ${errorMessage(error)}`);
      }
    }

    // Each row already carries its own similarity, so which retriever reaches an id first decides
    // nothing: the two agree to floating-point noise, both being the cosine of the query and that
    // chunk.
    const fused = new Map<string, Fused>();
    const add = (
      rows: ScoredRow[],
      source: "dense" | "lexical",
      score: (row: ScoredRow, rank: number) => number,
    ) => {
      rows.forEach((row, rank) => {
        const entry = fused.get(row.id) ?? { row, score: 0, sources: [] };
        entry.score += score(row, rank);
        entry.sources.push(source);
        fused.set(row.id, entry);
      });
    };
    if (namesSomething(query)) {
      // Each side min-max normalised over its own list, a chunk it did not return counting as 0.
      const weight = defaults.namedQueryDenseWeight;
      const dense = normalise(denseScored.map((row) => row.similarity));
      const lexical = normalise(lexicalScored.map((row) => bm25.get(row.id) ?? 0));
      add(denseScored, "dense", (_, rank) => weight * (dense[rank] ?? 0));
      add(lexicalScored, "lexical", (_, rank) => (1 - weight) * (lexical[rank] ?? 0));
    } else {
      const reciprocal = (_: ScoredRow, rank: number) => 1 / (defaults.rrfK + rank + 1);
      add(denseScored, "dense", reciprocal);
      add(lexicalScored, "lexical", reciprocal);
      for (const entry of fused.values()) {
        if (callsByAlias(query, splitAliases(entry.row.aliases))) {
          entry.score += defaults.aliasBoost / (defaults.rrfK + 1);
        }
        if (recency) {
          entry.score += recencyShare(entry.row.mtime_ms, recency);
        }
      }
    }

    const ranked = capPerDocument(
      [...fused.values()].sort((a, b) => b.score - a.score),
      perDocument,
      (entry) => entry.row.path,
    );
    const result =
      followLinks > 0
        ? await this.withLinked(ranked, followLinks, queryVector, where, folders)
        : ranked;
    return result.slice(0, limit).map(({ row, score, sources }) => toHit(row, score, sources));
  }

  /**
   * `ranked` with the closest sections of the documents each of its first `from` entries' sections
   * link placed right after that entry, by their own cosine, under the search's own `where`. A
   * section already ranked above that place stays there; one ranked below moves up.
   */
  private async withLinked(
    ranked: Fused[],
    from: number,
    queryVector: Float32Array,
    where: string | undefined,
    folders: boolean,
  ): Promise<Fused[]> {
    const out = [...ranked];
    for (const source of ranked.slice(0, from)) {
      const refs = findLinks(source.row.text);
      if (refs.length === 0) {
        continue;
      }
      // Wikilinks resolve within one folder, with paths relative to it.
      const slash = source.row.path.indexOf("/");
      const prefix = folders && slash !== -1 ? source.row.path.slice(0, slash + 1) : "";
      const documents = (await this.linkDocuments())
        .filter((doc) => doc.path.startsWith(prefix))
        .map((doc) => ({ ...doc, path: doc.path.slice(prefix.length) }));
      const self = source.row.path.slice(prefix.length);
      const targets = new Set<string>();
      for (const ref of refs) {
        const target = resolveRef(ref, self, documents);
        if (target && target !== self) {
          targets.add(`${prefix}${target}`);
        }
      }
      const linked = (
        await Promise.all(
          [...targets].map(async (target) => {
            const rows = (await this.table
              .vectorSearch(queryVector)
              .distanceType("cosine")
              .select([...HIT_COLUMNS, "_distance"])
              .where([`path = ${sqlString(target)}`, ...(where ? [where] : [])].join(" AND "))
              .limit(defaults.linkedSections)
              .toArray()) as (HitRow & { _distance: number })[];
            return rows.map(({ _distance, ...row }) => ({ ...row, similarity: 1 - _distance }));
          }),
        )
      )
        .flat()
        .sort((a, b) => b.similarity - a.similarity);
      let at = out.indexOf(source);
      for (const row of linked) {
        const existing = out.findIndex((entry) => entry.row.id === row.id);
        if (existing !== -1 && existing <= at) {
          continue;
        }
        const sources: Hit["sources"] = [
          ...(existing === -1 ? [] : (out[existing]?.sources ?? [])),
          "link",
        ];
        if (existing !== -1) {
          out.splice(existing, 1);
        }
        at++;
        // Its fused score would sort it back down; it ranks with the hit that brought it.
        out.splice(at, 0, { row, score: source.score, sources });
      }
    }
    return out;
  }
}

/**
 * The SQL `where` both retrievers share: `filters`, and no chunk of a `superseded` path. Undefined
 * when nothing is left out.
 */
export function filterClause(filters: SearchFilters, superseded: Set<string>): string | undefined {
  const tag = normalizeTag(filters.tag);
  const clauses = [
    ...(filters.pathPrefixes
      ? [
          `(${filters.pathPrefixes.map((prefix) => `starts_with(path, ${sqlString(prefix)})`).join(" OR ")})`,
        ]
      : []),
    ...(tag
      ? [
          `(strpos(tags, ${sqlString(` ${tag} `)}) > 0 OR strpos(tags, ${sqlString(` ${tag}/`)}) > 0)`,
        ]
      : []),
    ...(filters.writtenBy ? [`created_by ${filters.writtenBy === "agent" ? "<>" : "="} ''`] : []),
    ...(filters.since !== undefined ? [`mtime_ms >= ${filters.since}`] : []),
    ...(filters.before !== undefined ? [`mtime_ms < ${filters.before}`] : []),
    ...wantedFields(filters.frontmatter).map(([key, value]) =>
      ONE_LINE.test(value) ? `strpos(fields, ${sqlString(`\n${key}=${value}\n`)}) > 0` : "false",
    ),
    ...(superseded.size > 0 ? [`path NOT IN (${[...superseded].map(sqlString).join(", ")})`] : []),
  ];
  return clauses.length > 0 ? clauses.join(" AND ") : undefined;
}

/** Whether a listed document passes `filters`, as `filterClause` decides it for a search. */
export function matchesFilters(doc: DocumentInfo, filters: SearchFilters): boolean {
  const { pathPrefixes, writtenBy, since, before } = filters;
  const tag = normalizeTag(filters.tag);
  return (
    (!pathPrefixes || pathPrefixes.some((prefix) => doc.path.startsWith(prefix))) &&
    (!tag || doc.tags.some((t) => t === tag || t.startsWith(`${tag}/`))) &&
    (!writtenBy || (writtenBy === "agent") === (doc.createdBy !== "")) &&
    (since === undefined || doc.mtimeMs >= since) &&
    (before === undefined || doc.mtimeMs < before) &&
    wantedFields(filters.frontmatter).every(
      ([key, value]) => Object.hasOwn(doc.fields, key) && !!doc.fields[key]?.includes(value),
    )
  );
}

/** A stored field value: one line, so a wanted value with a line break matches nothing. */
const ONE_LINE = /^[^\r\n]*$/;

/** A frontmatter filter's key and value pairs as the index stores fields: trimmed, lowercased. */
function wantedFields(frontmatter: Record<string, string> = {}): [string, string][] {
  return Object.entries(frontmatter).map(([key, value]) => [
    key.trim().toLowerCase(),
    value.trim().toLowerCase(),
  ]);
}

/** Frontmatter fields as the `fields` column stores them. */
function joinFields(fields: Record<string, string[]>): string {
  const lines = Object.entries(fields).flatMap(([key, values]) =>
    values.map((value) => `${key}=${value}`),
  );
  return lines.length > 0 ? `\n${lines.join("\n")}\n` : "";
}

/** The `fields` column as the fields it was written from. */
function splitFields(column: string): Record<string, string[]> {
  const fields: Record<string, string[]> = Object.create(null);
  for (const line of column.split("\n").filter(Boolean)) {
    const at = line.indexOf("=");
    const key = line.slice(0, at);
    fields[key] = [...(fields[key] ?? []), line.slice(at + 1)];
  }
  return fields;
}

/** A tag filter as the index stores tags: no leading `#`, no trailing `/`, lowercase. */
export function normalizeTag(tag: string | undefined): string | undefined {
  return tag?.trim().replace(/^#+/, "").replace(/\/+$/, "").toLowerCase();
}

/** The RRF score a section of a document changed at `mtimeMs` gains from `recency`. */
export function recencyShare(mtimeMs: number, recency: Recency): number {
  const ageDays = Math.max(0, recency.nowMs - mtimeMs) / DAY_MS;
  return (recency.boost * HALF ** (ageDays / defaults.recencyHalfLifeDays)) / (defaults.rrfK + 1);
}

/** A chunk in the fused ranking. */
interface Fused {
  row: ScoredRow;
  score: number;
  sources: Hit["sources"];
}

/**
 * A ranking with each document's chunks past the first `perDocument` moved behind every other
 * chunk, in their own order: kept rather than dropped, so a pool with too few documents still
 * fills the result. 0 leaves it as it is.
 */
export function capPerDocument<T>(
  ranked: T[],
  perDocument: number,
  pathOf: (entry: T) => string,
): T[] {
  if (perDocument <= 0) {
    return ranked;
  }
  const taken = new Map<string, number>();
  const kept: T[] = [];
  const over: T[] = [];
  for (const entry of ranked) {
    const path = pathOf(entry);
    const count = taken.get(path) ?? 0;
    taken.set(path, count + 1);
    (count < perDocument ? kept : over).push(entry);
  }
  return [...kept, ...over];
}

/** Scores scaled to 0–1 by their own minimum and maximum; all of them 1 when they are equal. */
function normalise(scores: number[]): number[] {
  const low = Math.min(...scores);
  const high = Math.max(...scores);
  return scores.map((score) => (high > low ? (score - low) / (high - low) : 1));
}

function toHit(row: ScoredRow, score: number, sources: Hit["sources"]): Hit {
  return {
    id: row.id,
    path: row.path,
    title: row.title,
    heading: row.heading,
    text: row.text,
    lineStart: row.line_start,
    lineEnd: row.line_end,
    score,
    similarity: row.similarity,
    sources,
    tags: splitTags(row.tags),
    aliases: splitAliases(row.aliases),
    createdBy: row.created_by,
    mtimeMs: row.mtime_ms,
  };
}

/** The aliases column, newline-separated, as a list. */
function splitAliases(aliases: string): string[] {
  return aliases ? aliases.split("\n") : [];
}

/**
 * Whether a query calls a document by one of its aliases: whole, case-insensitively, and only an
 * alias long enough to mean something (`identifiers.ts` drops the same short names).
 */
export function callsByAlias(query: string, aliases: string[]): boolean {
  return holdsName(
    query,
    aliases
      .map((alias) => alias.toLowerCase())
      .filter((alias) => alias.length >= defaults.minNameChars),
  );
}

/** Which documents replace each superseded one, root-relative, from `documents()`. */
export function supersededBy(docs: DocumentInfo[]): Map<string, string[]> {
  const by = new Map<string, string[]>();
  for (const doc of docs) {
    for (const old of doc.supersedes) {
      by.set(old, [...(by.get(old) ?? []), doc.path]);
    }
  }
  return by;
}

function splitTags(tags: string): string[] {
  return tags.split(" ").filter(Boolean);
}

/**
 * Both sides are unit length, so the dot product is the cosine. LanceDB hands the stored vector
 * back as an Arrow `Vector`, which does not support `[i]`; `toArray()` gives the Float32Array.
 */
function cosine(a: Float32Array, stored: unknown): number {
  const b = (stored as { toArray?: () => ArrayLike<number> } | undefined)?.toArray?.() ?? stored;
  if (!b || typeof (b as ArrayLike<number>).length !== "number") {
    return 0;
  }
  const values = b as ArrayLike<number>;
  let dot = 0;
  for (let i = 0; i < a.length; i++) {
    dot += (a[i] ?? 0) * (values[i] ?? 0);
  }
  return dot;
}

function schema(dim: number): Schema {
  return new Schema([
    new Field("id", new Utf8(), false),
    new Field("path", new Utf8(), false),
    new Field("file_hash", new Utf8(), false),
    new Field("mtime_ms", new Float64(), false),
    new Field("size", new Float64(), false),
    new Field("chunk_index", new Int32(), false),
    new Field("title", new Utf8(), false),
    new Field("heading", new Utf8(), false),
    new Field("text", new Utf8(), false),
    new Field("search_text", new Utf8(), false),
    new Field("supersedes", new Utf8(), false),
    new Field("tags", new Utf8(), false),
    new Field("aliases", new Utf8(), false),
    new Field("description", new Utf8(), false),
    new Field("created_by", new Utf8(), false),
    new Field("session", new Utf8(), false),
    new Field("fields", new Utf8(), false),
    new Field("line_start", new Int32(), false),
    new Field("line_end", new Int32(), false),
    new Field("vector", new FixedSizeList(dim, new Field("item", new Float32(), true)), false),
  ]);
}

/** A SQL string literal for a LanceDB filter; a file name may contain a quote. */
function sqlString(value: string): string {
  return `'${value.replaceAll("'", "''")}'`;
}

function isMeta(value: unknown): value is Meta {
  return (
    isRecord(value) &&
    typeof value.embedder === "string" &&
    typeof value.dim === "number" &&
    typeof value.chunker_version === "number" &&
    typeof value.index_version === "number"
  );
}

async function readMeta(path: string): Promise<Meta | undefined> {
  try {
    const meta: unknown = JSON.parse(await readFile(path, "utf8"));
    return isMeta(meta) ? meta : undefined;
  } catch {
    // Missing, unreadable and misshapen are the same answer: this index cannot be trusted as it is.
    return undefined;
  }
}
