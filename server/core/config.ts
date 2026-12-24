import { createHash } from "node:crypto";
import { statSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, posix, resolve } from "node:path";
import { isIndexedName } from "../documents/document-paths.ts";
import { embedderMinScore, type HookSettings } from "../hook/hook-settings.ts";
import { defaults } from "./defaults.ts";
import type { ServerSettings } from "./server-settings.ts";

/** Hex characters of a path's hash that name what belongs to it: a data dir, a socket. */
const KEY_CHARS = 16;
/** A unix socket path is capped near 104 bytes, by the system that caps it lowest. */
const MAX_SOCKET_PATH_BYTES = 100;

/**
 * How the docs dir is laid out. `folders` (`serve`): each top-level directory is a folder with its
 * own MCP endpoint and settings, and loose files at the top are not indexed. `single` (`stdio`):
 * the docs dir is itself one folder, served whatever its settings say.
 */
export type Mode = "folders" | "single";

/** Everything the server is configured with, read from the environment once at start. */
export interface Config {
  /** Absolute path of the Markdown folder; the files there are the source of truth. */
  docsDir: string;
  mode: Mode;
  /**
   * Where the LanceDB index and its meta file live, which are derived data. Under `serve` with no
   * `DATABASE_URL` it also holds the database (`pg/`), which is not.
   */
  dataDir: string;
  /** `DATABASE_URL`: the Postgres that holds the server's own state; null is PGlite. `serve` only. */
  databaseUrl: string | null;
  /** Model cache shared by every docs folder, so a second folder does not download the model again. */
  modelsDir: string;
  /** Unix socket the primary process listens on; see `primary.ts`. */
  socketPath: string;
  embedder: string;
  /** ONNX Runtime threads for the local model; 0 lets the embedder choose. */
  threads: number;
  embeddingUrl: string;
  embeddingApiKey: string | undefined;
  readOnly: boolean;
  /** `RAGDOWN_DISABLED_TOOLS`: MCP tools this server leaves out, by name. */
  disabledTools: string[];
  watch: boolean;
  /** Whether bare `/mcp` serves every folder with MCP on, each tool taking a `folder`. `serve` only. */
  rootMcp: boolean;
  /** Where `ragdown_remember` writes, relative to the folder, `/`-separated; never climbs out of it. */
  notesDir: string;
  textLimit: number;
  /** The most sections of one document a search returns, the rest refilled from others; 0 is no cap. */
  maxPerDocument: number;
  /** How many of a search's best hits have their section's links followed; 0 is none. */
  followLinks: number;
  /** `RAGDOWN_RECENCY_BOOST`: how much a recently changed document's sections rank up; 0 is off. */
  recencyBoost: number;
  /**
   * Whether searches, hook calls and reads are recorded (`server/usage/`): under `serve` in its
   * database, under `stdio` in a file in the data dir.
   */
  queryLog: boolean;
  /** Whether `serve` announces its MCP endpoints on the LAN over mDNS (`_mcp._tcp`). `serve` only. */
  lanAdvertise: boolean;
  /**
   * `RAGDOWN_PUBLIC_URL`: where a person's browser reaches the web UI, which need not be the
   * address an MCP client dialled. Only the web link on a write tool's `resource_link` uses it, so
   * null — nothing is guessed from `http.port` — is a link without one.
   */
  publicUrl: string | null;
  http: {
    port: number;
    /** Bearer token for `/mcp` and the web UI's `/api` and `/graphql`; null when unset. */
    token: string | null;
    /** `SECURE_LOCAL_NET=true`: no auth at all, for a trusted network. */
    secureLocalNet: boolean;
    /** How long an idle client connection is kept open, in ms; 0 never closes one. */
    keepAliveTimeoutMs: number;
  };
  /** Defaults for `ragdown_context`, which a hook calls before each turn. */
  hook: HookSettings;
  /**
   * What the environment said for the settings the web UI can change. `embedder`, `watch`,
   * `rootMcp`, `textLimit`, `maxPerDocument`, `followLinks`, `queryLog`, `lanAdvertise`,
   * `publicUrl` and `hook` above are these with `saved` laid over them (`server-settings.ts`).
   */
  env: {
    embedder: string;
    watch: boolean;
    rootMcp: boolean;
    textLimit: number;
    maxPerDocument: number;
    followLinks: number;
    queryLog: boolean;
    lanAdvertise: boolean;
    publicUrl: string | null;
    /** `minScore` is null when `RAGDOWN_HOOK_MIN_SCORE` is unset and the embedder's own applies. */
    hook: { topK: number; minScore: number | null; minRatio: number; maxChars: number };
  };
  /** The settings saved from the web UI, each winning over its variable; empty until one is. */
  saved: ServerSettings;
}

type Env = Record<string, string | undefined>;

/**
 * Read and validate every `RAGDOWN_*` variable. The only place in the repo that reads
 * `process.env`.
 *
 * @throws when `RAGDOWN_DOCS_DIR` is missing or not a directory, or a number is malformed.
 */
export function loadConfig(env: Env = process.env, mode: Mode = "single"): Config {
  const rawDocs = env.RAGDOWN_DOCS_DIR;
  if (!rawDocs) {
    throw new Error(
      "RAGDOWN_DOCS_DIR is not set: point it (or --docs) at a folder of Markdown files",
    );
  }
  const embedder = env.RAGDOWN_EMBEDDER ?? "granite-small";
  const docsDir = resolve(expandHome(rawDocs));
  if (!statSync(docsDir, { throwIfNoEntry: false })?.isDirectory()) {
    throw new Error(`RAGDOWN_DOCS_DIR is not a directory: ${docsDir}`);
  }

  const cacheRoot = join(env.XDG_CACHE_HOME ?? join(homedir(), ".cache"), "ragdown");
  // Keyed by the folder's path so pointing at a folder needs no other setting and never writes
  // into the folder itself, where the watcher would see its own index churn. The two modes index
  // different files, so they never share an index (or a primary) for the same docs dir.
  const key = createHash("sha256")
    .update(mode === "folders" ? `folders\0${docsDir}` : docsDir)
    .digest("hex")
    .slice(0, KEY_CHARS);
  const dataDir = resolve(expandHome(env.RAGDOWN_DATA_DIR ?? join(cacheRoot, key)));
  // Beside the index, so every server on the same folder finds the same socket from the docs path
  // alone, whatever else differs between their environments. A long data dir moves it to the temp
  // dir under a name derived from the data dir.
  let socketPath = join(dataDir, "primary.sock");
  if (Buffer.byteLength(socketPath) > MAX_SOCKET_PATH_BYTES) {
    const socketKey = createHash("sha256").update(dataDir).digest("hex").slice(0, KEY_CHARS);
    socketPath = join(tmpdir(), `ragdown-${socketKey}.sock`);
  }

  const notesDir = posix.normalize((env.RAGDOWN_NOTES_DIR ?? "notes").replaceAll("\\", "/"));
  if (posix.isAbsolute(notesDir) || notesDir === ".." || notesDir.startsWith("../")) {
    throw new Error(`RAGDOWN_NOTES_DIR must be a path inside the folder: ${notesDir}`);
  }
  if (notesDir !== "." && notesDir.split("/").some((segment) => !isIndexedName(segment))) {
    // The indexer skips those, so a document written there would never be found.
    throw new Error(`RAGDOWN_NOTES_DIR names a folder the index skips: ${notesDir}`);
  }

  const watch = bool(env, "RAGDOWN_WATCH", true);
  const rootMcp = bool(env, "RAGDOWN_ROOT_MCP", false);
  const textLimit = int(env, "RAGDOWN_TEXT_LIMIT", defaults.textLimit);
  const maxPerDocument = int(env, "RAGDOWN_MAX_PER_DOCUMENT", defaults.maxPerDocument);
  const followLinks = int(env, "RAGDOWN_FOLLOW_LINKS", defaults.followLinks);
  const recencyBoost = nonNegative(env, "RAGDOWN_RECENCY_BOOST", defaults.recencyBoost);
  const queryLog = bool(env, "RAGDOWN_QUERY_LOG", defaults.queryLog);
  const lanAdvertise = bool(env, "RAGDOWN_LAN_ADVERTISE", defaults.lanAdvertise);
  const publicUrl = env.RAGDOWN_PUBLIC_URL ? parsePublicUrl(env.RAGDOWN_PUBLIC_URL) : null;
  if (publicUrl === undefined) {
    throw new Error(
      `RAGDOWN_PUBLIC_URL must be an http or https URL, got "${env.RAGDOWN_PUBLIC_URL}"`,
    );
  }
  const explicitMinScore =
    env.RAGDOWN_HOOK_MIN_SCORE === undefined || env.RAGDOWN_HOOK_MIN_SCORE === ""
      ? null
      : num(env, "RAGDOWN_HOOK_MIN_SCORE", 0);
  const hook = {
    topK: int(env, "RAGDOWN_HOOK_TOP_K", defaults.hookTopK),
    // A relative floor under the absolute one: a hit far below the best is a distractor even
    // when it clears `minScore`. Unlike `minScore` this is a ratio, so it carries across models.
    minRatio: ratio(env, "RAGDOWN_HOOK_MIN_RATIO", defaults.hookMinRatio),
    maxChars: int(env, "RAGDOWN_HOOK_MAX_CHARS", defaults.hookMaxChars),
  };

  return {
    docsDir,
    mode,
    dataDir,
    databaseUrl: mode === "folders" ? parseDatabaseUrl(env.DATABASE_URL) : null,
    modelsDir: resolve(expandHome(env.RAGDOWN_MODELS ?? join(cacheRoot, "models"))),
    socketPath,
    embedder,
    threads: int(env, "RAGDOWN_THREADS", 0),
    embeddingUrl: env.RAGDOWN_EMBEDDING_URL ?? "https://api.openai.com/v1",
    embeddingApiKey: env.RAGDOWN_EMBEDDING_API_KEY,
    readOnly: bool(env, "RAGDOWN_READ_ONLY", false),
    disabledTools: (env.RAGDOWN_DISABLED_TOOLS ?? "")
      .split(",")
      .map((name) => name.trim())
      .filter(Boolean),
    watch,
    rootMcp,
    notesDir: notesDir === "." ? "" : notesDir.replace(/\/+$/, ""),
    textLimit,
    maxPerDocument,
    followLinks,
    recencyBoost,
    queryLog,
    lanAdvertise,
    publicUrl,
    http: {
      port: int(env, "PORT", defaults.port),
      token: env.RAGDOWN_TOKEN ? env.RAGDOWN_TOKEN : null,
      secureLocalNet: bool(env, "SECURE_LOCAL_NET", false),
      keepAliveTimeoutMs: int(env, "HTTP_KEEP_ALIVE_TIMEOUT_MS", defaults.httpKeepAliveTimeoutMs),
    },
    hook: {
      ...hook,
      minScore: explicitMinScore ?? embedderMinScore(embedder),
    },
    env: {
      embedder,
      watch,
      rootMcp,
      textLimit,
      maxPerDocument,
      followLinks,
      queryLog,
      lanAdvertise,
      publicUrl,
      hook: { ...hook, minScore: explicitMinScore },
    },
    saved: {},
  };
}

/**
 * A public base URL as the web link is built from it: http or https, with no query or fragment to
 * put a route after, and no trailing slash, so `/f/<folder>` can be appended as it is.
 *
 * @returns undefined for anything else.
 */
export function parsePublicUrl(raw: string): string | undefined {
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    return undefined;
  }
  if ((url.protocol !== "http:" && url.protocol !== "https:") || url.search || url.hash) {
    return undefined;
  }
  return url.href.replace(/\/+$/, "");
}

/**
 * `DATABASE_URL`, checked.
 *
 * @param raw - The variable's value.
 * @returns The URL, or null when the variable is unset or empty.
 * @throws If it is not a Postgres URL.
 * @throws If an `@` comes after the host, the sign of a password that is not percent-encoded.
 *
 * @remarks
 * No message repeats the value, which may hold a password. The driver ends the host at the first `/`
 * or `?`, so it would take the start of such a password for the host, and log it.
 */
function parseDatabaseUrl(raw: string | undefined): string | null {
  const url = raw?.trim() ?? "";
  if (url === "") {
    return null;
  }
  const isPostgresUrl = /^postgres(ql)?:\/\//i.test(url);
  if (!isPostgresUrl) {
    throw new Error(
      "DATABASE_URL must be a Postgres URL, such as postgres://user:password@host:5432/ragdown. Unset it to keep the database in RAGDOWN_DATA_DIR",
    );
  }
  const hasAtSignAfterHost = /^[^:]+:\/\/[^/?#]*[/?#].*@/s.test(url);
  if (hasAtSignAfterHost) {
    throw new Error(
      "DATABASE_URL has an @ after its host. In a user name, a password or an option, the characters /, #, ? and @ must be percent-encoded: %2F, %23, %3F and %40",
    );
  }
  return url;
}

function expandHome(path: string): string {
  return path === "~" || path.startsWith("~/") ? join(homedir(), path.slice(1)) : path;
}

function bool(env: Env, name: string, fallback: boolean): boolean {
  const raw = env[name];
  if (raw === undefined || raw === "") {
    return fallback;
  }
  if (/^(1|true|yes|on)$/i.test(raw)) {
    return true;
  }
  if (/^(0|false|no|off)$/i.test(raw)) {
    return false;
  }
  throw new Error(`${name} must be true or false, got "${raw}"`);
}

function num(env: Env, name: string, fallback: number): number {
  const raw = env[name];
  if (raw === undefined || raw === "") {
    return fallback;
  }
  const value = Number(raw);
  if (!Number.isFinite(value)) {
    throw new Error(`${name} must be a number, got "${raw}"`);
  }
  return value;
}

function ratio(env: Env, name: string, fallback: number): number {
  const value = num(env, name, fallback);
  if (value < 0 || value > 1) {
    throw new Error(`${name} must be between 0 and 1, got "${value}"`);
  }
  return value;
}

function nonNegative(env: Env, name: string, fallback: number): number {
  const value = num(env, name, fallback);
  if (value < 0) {
    throw new Error(`${name} must be 0 or more, got "${value}"`);
  }
  return value;
}

function int(env: Env, name: string, fallback: number): number {
  const value = num(env, name, fallback);
  if (!Number.isInteger(value) || value < 0) {
    throw new Error(`${name} must be a non-negative integer, got "${value}"`);
  }
  return value;
}
