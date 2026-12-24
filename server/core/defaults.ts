/**
 * Every number the server is tuned with, in one place, each with the reason it has the value it
 * has. Imports nothing, so any module can read it. The ones an environment variable or a saved
 * setting can change are only where that setting starts.
 */
export const defaults = Object.freeze({
  /**
   * 1500 characters is roughly 350–450 tokens of prose: inside the window of every embedder here —
   * 512 tokens for the smallest of them — with room for the heading line, and still one idea's
   * worth of text rather than a whole page.
   */
  maxChunkChars: 1500,

  /** An editor save is a burst of events (temp file, rename, chmod); one sync per burst. */
  watchDebounceMs: 750,
  /** Chunks per embed-and-write round: a crash loses at most this much, and progress is visible. */
  syncBatchChunks: 256,
  /** When the OS will not watch (inotify limits, network mounts), rescan on this interval. */
  pollFallbackMs: 60_000,

  /** How often a reader checks whether the primary has gone and it should take over. */
  takeoverIntervalMs: 30_000,
  /** How often `serve` clears the settings of folders that were deleted outside it. */
  forgetFoldersIntervalMs: 60_000,
  /**
   * 30 minutes. A full rebuild of a large folder takes minutes; the timeout is for a primary that
   * hangs.
   */
  syncRequestTimeoutMs: 1_800_000,
  /**
   * How often a reader that finds no index tries again: about 10 s in all, for a primary that
   * started in the same instant to create one.
   */
  readerOpenAttempts: 20,
  /** How long a reader that finds no index waits between two tries. */
  readerOpenRetryMs: 500,
  /** Files outside every folder that the warning about them names. */
  looseFilesNamed: 5,

  /**
   * Candidates each side of a search brings to the fusion, per hit asked for: a chunk one side
   * ranks low can still win once the two are fused.
   */
  searchPoolPerHit: 4,
  /** The fewest candidates each side brings to the fusion, however few hits are asked for. */
  minSearchPool: 20,
  /** A shorter name or alias in a query is too common to say which document is meant. */
  minNameChars: 3,

  /** Reciprocal-rank-fusion constant; 60 is the original RRF paper's and rarely worth tuning. */
  rrfK: 60,
  /**
   * The dense side's weight when a query names something (`identifiers.ts`), and the two sides are
   * fused by min-max score instead of rank. Measured on three corpora: 4–6 points of top-1 with no
   * question type worse, and an exact identifier's chunk first 80%+ of the time against a third.
   */
  namedQueryDenseWeight: 0.2,
  /**
   * Rank-1 RRF shares added to every candidate of a document the query calls by an alias. Measured
   * on three corpora with one alias a document: the right section first for 83% of questions asked
   * by alias against 30%, in the top 8 for 98% against 58%, and questions asked by title unchanged.
   */
  aliasBoost: 1,
  /**
   * Chunks below which no vector index is built. A folder of documents is nowhere near it, and
   * under it the flat scan wins anyway: measured at 10k chunks the index is twice as fast, at 1k
   * it is noise.
   */
  vectorIndexMinRows: 10_000,
  /** How long an old table version outlives a compaction, for a reader mid-query on it. */
  compactGraceMs: 60_000,

  /** Texts in one forward pass of a local model. */
  localEmbedBatch: 16,
  /** Texts in one request to the embedding endpoint. */
  endpointEmbedBatch: 64,
  /**
   * How long an idle connection to the embedding endpoint is kept, where `fetch` keeps it 4 s. A
   * hook embeds one query a turn and turns are further apart than that, so each one opened a new
   * TLS connection first: about 340 ms against api.openai.com where a kept one took 85.
   */
  embedKeepAliveMs: 30_000,
  /** How long one request to the embedding endpoint may take. */
  embedRequestTimeoutMs: 60_000,

  /** 1 MiB. An MCP message is a few kilobytes; anything near this is not one. */
  maxBodyBytes: 1_048_576,
  /**
   * 64 KiB. The body of a request to `/mcp` with no token, read before the auth check to see
   * whether it is a `server/discover`. That request is a few hundred bytes; a stranger gets no more
   * than this.
   */
  maxKeylessBodyBytes: 65_536,
  /**
   * 4 MiB. A document's text as the web UI saves it. A hand-written one is kilobytes and a long one
   * well under a megabyte. The request waits while every chunk is embedded, so a file much past
   * this would hold it for minutes.
   */
  maxUploadBytes: 4_194_304,
  /**
   * 9 MiB. The JSON body of a GraphQL request with the token: a document of `maxUploadBytes` whose
   * every character is a quote, a backslash or a line break, which JSON doubles, and the operation.
   */
  maxUploadBodyBytes: 9_437_184,
  /** Hits a search from the web UI gets when it does not say. */
  searchTopK: 10,
  /** The most hits one search may ask for, over MCP or GraphQL. */
  maxTopK: 50,
  /** Hits `ragdown_recall` returns when the agent does not say. */
  recallTopK: 8,
  /** Documents `ragdown_list` returns when the agent does not say. */
  listLimit: 100,
  /** The most documents one `ragdown_list` may ask for. */
  maxListLimit: 1000,
  /** A line that links to a document, as its backlinks show it: enough to see what it says. */
  backlinkLineChars: 240,

  /**
   * Hex characters of a document's hash an agent is shown and sends back as `base_hash`. The hash
   * only tells one version of a file from the next, so 48 bits is plenty, and it is a fifth of the
   * tokens of the whole one on every read and write.
   */
  shortHashChars: 12,

  /** Sessions whose returned chunks are remembered; past this the oldest is forgotten. */
  maxSessions: 200,
  /** A prompt shorter than this (a "yes", a "go on") has nothing to retrieve on. */
  minPromptChars: 12,

  /** `RAGDOWN_TEXT_LIMIT`. */
  textLimit: 2000,
  /**
   * `RAGDOWN_MAX_PER_DOCUMENT`: no cap. Measured on three corpora, a cap of 2 cost the right
   * section in the top 8 about 2 points and cut the hook's off-target sections by a fifth; it did
   * not bring in the other documents a question spread over several needed, and neither did MMR.
   */
  maxPerDocument: 0,
  /**
   * `RAGDOWN_FOLLOW_LINKS`: off. Following the best hit's section links, on four corpora, put the
   * right section of a document only a link answered in the top 8 for 93–100% of upstream-service
   * questions (from 0) and for 37–43% of linked-procedure ones, at 3–6 points of top 4 elsewhere
   * and none of the top 8; the hook, gating on each section's own cosine, gained nothing
   * (`scripts/bench/links.ts`).
   */
  followLinks: 0,
  /** How many sections of each document a followed link brings in. */
  linkedSections: 2,
  /**
   * `RAGDOWN_RECENCY_BOOST`: off. Rank-1 RRF shares a just-changed document's sections gain, halved
   * every `recencyHalfLifeDays`. On three synthetic corpora with an older copy of half the
   * documents and no `supersedes`, 0.05 put the current section ahead of the stale one for 75–79%
   * of questions against 38–43%, with recall@1 and @5 unchanged; 0.1 cost one corpus 3 points of
   * recall@1, and 0.25 cost 8–18 (`scripts/bench/recency.ts`).
   */
  recencyBoost: 0,
  /** How many days of age halve `RAGDOWN_RECENCY_BOOST`. 30 gained no more than 180 at any strength. */
  recencyHalfLifeDays: 180,
  /** `RAGDOWN_QUERY_LOG`: off, since what it records are the user's prompts. */
  queryLog: false,
  /** `RAGDOWN_LAN_ADVERTISE`: off, since announcing the server to the network is the user's call. */
  lanAdvertise: false,
  /**
   * The newest records of the query log that `serve` keeps. Around 17 MB of searches with 8 hits
   * each.
   */
  queryLogRows: 10_000,
  /**
   * Records saved between two removals of the ones past `queryLogRows`: the table may be over it by
   * this many. One removal holds every request up for about 3 ms.
   */
  queryLogPruneRows: 100,
  /** How long a record waits in memory for others to be saved with: a crash loses at most these. */
  queryLogFlushMs: 250,
  /**
   * Records per insert. PGlite runs in the server's own thread: 50 hold every request up for about
   * 7 ms.
   */
  queryLogBatchRows: 50,
  /** Records kept waiting for a database that does not answer; past this, new ones are dropped. */
  queryLogPendingRows: 1000,
  /** Records per query when the log is read. 10,000 at once hold every request up for 400 ms. */
  queryLogPageRows: 250,
  /** How long a shutdown waits for the last records. Docker kills the container after 10 s. */
  queryLogCloseMs: 2000,
  /**
   * 10 MiB, `stdio` only. The log file's size before it is rotated; one rotated file is kept beside
   * it.
   */
  queryLogMaxBytes: 10_485_760,
  /** 10 minutes. How soon after a search a read of one of its hits counts as that hit being used. */
  queryLogFeedbackMs: 600_000,
  /** The most rows of each list the usage summary returns. */
  usageRows: 25,
  /** `RAGDOWN_HOOK_TOP_K`. */
  hookTopK: 4,
  /**
   * `RAGDOWN_HOOK_MIN_RATIO`. Measured on the benchmark corpus: 0.96 matched an ungated hook's
   * recall exactly while injecting a third fewer chunks, and 0.95 sits on the flat part of that
   * curve.
   */
  hookMinRatio: 0.95,
  /** `RAGDOWN_HOOK_MAX_CHARS`. */
  hookMaxChars: 6000,
  /** The floor for an embedder nobody measured: the default model's, which is a guess. */
  unmeasuredMinScore: 0.8,

  /** How often the holder of the PGlite dir touches its lockfile. */
  dataDirLockBeatMs: 3000,
  /**
   * How long a lockfile must go untouched before its holder counts as gone: five missed beats. A
   * container killed and started again waits this long, since its new process has the old pid.
   */
  dataDirLockStaleMs: 15_000,
  /** How often a process waiting on another's lockfile looks at it. */
  dataDirLockPollMs: 500,

  /** How long a start waits for Postgres, which may be starting too. */
  databaseWaitMs: 60_000,
  /** The wait after the first failed attempt; each later one doubles it, up to the next number. */
  databaseRetryMs: 250,
  databaseRetryMaxMs: 5000,
  /** How long one connection to Postgres may take to open. */
  databaseConnectSeconds: 10,
  /** How long one query may take, a wait for another server's migrations included. */
  databaseQuerySeconds: 60,
  /** How long a shutdown lets queries finish. Docker kills the container after 10 s. */
  databaseCloseSeconds: 5,
  /** How long `/healthz` waits for the database. Under the image's own 5 s health check limit. */
  databasePingTimeoutMs: 2000,

  /** `PORT`. */
  port: 3000,
  /**
   * `HTTP_KEEP_ALIVE_TIMEOUT_MS`. Node's 5 s is shorter than the gap between two tool calls, and
   * shorter than the 60 s nginx and ALB hold their side, which is how a proxy reuses a connection
   * being closed.
   */
  httpKeepAliveTimeoutMs: 75_000,
});
