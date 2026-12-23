import { createHash, timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { discoveryMiddleware } from "@cubicecho/mcp-discovery";
import {
  createMcpHttpHandler,
  currentNodeRequest,
  isKeylessDiscover,
  type McpServerFactory,
} from "@cubicecho/mcp-host";
import type { Config } from "../core/config.ts";
import { defaults } from "../core/defaults.ts";
import { errorMessage } from "../core/errors.ts";
import { Refusal } from "../core/refusal.ts";
import { type Database, databaseReason } from "../db/client.ts";
import { Root } from "../documents/root.ts";
import { openScope } from "../documents/scope.ts";
import { getFolder } from "../folders/folder-settings.ts";
import { handleDocuments } from "./api-documents.ts";
import { handleFolders } from "./api-folders.ts";
import { handleQueryLog } from "./api-query-log.ts";
import { handleSettings, publicSettings } from "./api-settings.ts";
import { discoveryEndpoints } from "./discovery.ts";
import type { Ragdown } from "./engine.ts";
import { type ApiRequest, json, readJson } from "./http-io.ts";
import { mcpServerFactory, SERVER_NAME, VERSION } from "./mcp-tools.ts";
import { serveWeb, WEB_DIR } from "./web-ui.ts";

/** What `createHttpServer` can be told beyond the engine and the config. */
export interface HttpOptions {
  /**
   * Where the built web UI is.
   *
   * @defaultValue `WEB_DIR`
   */
  webDir?: string;
  /** Called once a settings change is applied, for state outside the server: the LAN advert. */
  onSettingsChange?: () => void;
}

/** The HTTP server, and how to end the MCP exchanges still open on it. */
export type HttpServer = Server & {
  /**
   * Ends in-flight MCP exchanges. Call it on shutdown, before closing the engine the tools use.
   *
   * @returns When they have ended.
   */
  closeMcp(): Promise<void>;
};

/**
 * Serves one authorized MCP request with the server `factory` builds.
 *
 * @param req - The request.
 * @param res - Its response.
 * @param factory - The endpoint's server, as `mcpServerFactory` describes it.
 * @returns When the response has been written.
 */
type ServeMcp = (
  req: IncomingMessage,
  res: ServerResponse,
  factory: McpServerFactory,
) => Promise<void>;

/**
 * The HTTP face of the server, for running it in a container: `/mcp/<folder>` (and `/mcp`, when
 * the root is served) for agents and hooks, `/api` for the web UI and the health check, the
 * discovery documents, and the built UI for every other `GET`. The README's "Commands and HTTP"
 * lists every route and what it answers. Plain `node:http` rather than Express: a handful of
 * routes do not need a framework.
 *
 * @param ready - The engine, once it has started.
 * @param config - The running config; a settings change updates it in place.
 * @param database - The server's own database.
 * @param [options] - Where the web UI is, and who to tell about a settings change.
 * @returns The server, not yet listening.
 */
export function createHttpServer(
  ready: Promise<Ragdown>,
  config: Config,
  database: Database,
  options: HttpOptions = {},
): HttpServer {
  const { webDir = WEB_DIR, onSettingsChange = () => undefined } = options;
  // One MCP door for every endpoint. Which folder a request is for is decided before it gets here
  // (a missing or human-only one is a 404), and handed to the door's factory by the request.
  const endpoints = new WeakMap<object, McpServerFactory>();
  const mcp = createMcpHttpHandler(
    (context) => {
      const request = currentNodeRequest();
      const factory = request ? endpoints.get(request) : undefined;
      if (!factory) {
        throw new Error("no MCP endpoint was chosen for this request");
      }
      return factory(context);
    },
    { maxRequestBodyBytes: defaults.maxBodyBytes },
    (error) => console.error(`[http] mcp: ${errorMessage(error)}`),
  );
  const serveMcp: ServeMcp = (req, res, factory) => {
    endpoints.set(req, factory);
    return mcp(req, res);
  };
  // Public by design, so answered ahead of the auth check: the AI Catalog and each MCP endpoint's
  // Server Card. They say a token is needed, never what it is.
  const discovery = discoveryMiddleware(() => discoveryEndpoints(config));
  const server = createServer({ keepAliveTimeout: config.http.keepAliveTimeoutMs }, (req, res) => {
    const fail = (error: unknown) => {
      const status = error instanceof Refusal ? error.status : 500;
      if (status >= 500) {
        console.error(`[http] ${req.method} ${req.url}: ${errorMessage(error)}`);
      }
      const body =
        error instanceof Refusal && error.code !== undefined
          ? { error: errorMessage(error), code: error.code }
          : { error: errorMessage(error) };
      if (!res.headersSent) {
        json(res, status, body);
      } else {
        res.end();
      }
    };
    // `next` without an error means the request is not a discovery document's.
    discovery(req, res, (error?: unknown) => {
      if (error !== undefined) {
        fail(error);
        return;
      }
      handle(ready, config, database, { webDir, onSettingsChange, serveMcp }, req, res).catch(fail);
    });
  });
  return Object.assign(server, { closeMcp: () => mcp.close() });
}

/**
 * @throws when neither a token nor `SECURE_LOCAL_NET` is configured: an index of someone's
 *   documents must not be served to the network by accident.
 */
export function assertAuthConfigured(config: Config): void {
  if (!config.http.token && !config.http.secureLocalNet) {
    throw new Error(
      "set RAGDOWN_TOKEN (openssl rand -hex 32), or SECURE_LOCAL_NET=true on a trusted network",
    );
  }
}

async function handle(
  ready: Promise<Ragdown>,
  config: Config,
  database: Database,
  { webDir, onSettingsChange, serveMcp }: Required<HttpOptions> & { serveMcp: ServeMcp },
  req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  const path = new URL(req.url ?? "/", "http://localhost").pathname;

  const isHealthCheck = path === "/healthz" && req.method === "GET";
  if (isHealthCheck) {
    await handleHealth(database, res);
    return;
  }
  if (path === "/api/status" && req.method === "GET") {
    // Answers before the model has loaded, so a slow first start is not reported as a dead one.
    const rag = await Promise.race([ready, Promise.resolve(undefined)]);
    json(res, 200, {
      name: SERVER_NAME,
      version: VERSION,
      ready: rag !== undefined,
      auth_required: !config.http.secureLocalNet,
      settings: publicSettings(config),
      ...(rag ? await rag.stats(false) : {}),
    });
    return;
  }

  const mcp = path === "/mcp" || path.startsWith("/mcp/");
  const api = mcp || path.startsWith("/api/");
  if (!api) {
    // The UI's static files need no token: they hold no documents.
    if (req.method === "GET" || req.method === "HEAD") {
      await serveWeb(webDir, path, res);
    } else {
      json(res, 404, { error: "Not found" });
    }
    return;
  }
  if (!mcp && !API_ROUTES.has(path) && !path.startsWith("/api/folders/")) {
    json(res, 404, { error: "Not found" });
    return;
  }
  if (!authorized(config, req.headers.authorization)) {
    // The one request served without the token: a 2026-07-28 `server/discover` at an MCP door,
    // which mDNS sends a client to before it holds one. Everything else, and any other path, is a
    // 401 that does not say whether the path names a folder.
    const door = mcp ? await keylessDiscoverDoor(ready, config, path, req) : undefined;
    if (!door) {
      json(res, 401, { error: "Unauthorized" });
      return;
    }
    await serveMcp(req, res, door);
    return;
  }
  if (mcp) {
    await handleMcp(await ready, config, path, req, res, serveMcp);
    return;
  }
  await handleApi(await ready, config, database, path, req, res, onSettingsChange);
}

/**
 * `GET /healthz`: 200 while the database answers, 503 while it does not.
 *
 * @param database - The server's own database.
 * @param res - The response.
 *
 * @remarks
 * The route is public, so why the database does not answer is only logged.
 */
async function handleHealth(database: Database, res: ServerResponse): Promise<void> {
  try {
    await database.ping();
    json(res, 200, { ok: true, version: VERSION });
  } catch (error) {
    console.error(`[db] health check failed: ${databaseReason(error)}`);
    json(res, 503, { ok: false, version: VERSION });
  }
}

const API_ROUTES = new Set([
  "/api/settings",
  "/api/query-log",
  "/api/folders",
  "/api/loose",
  "/api/docs",
  "/api/doc",
  "/api/search",
  "/api/resolve",
  "/api/backlinks",
  "/api/move",
  "/api/file",
]);

/** The same answer for a missing folder and a human-only one, so neither gives the other away. */
const NO_MCP_FOLDER = "Not found: no folder with MCP turned on at this path";

/** What bare `/mcp` answers until the root is turned on. */
const NO_ROOT = "Pick a folder: /mcp/<folder>";

/**
 * Streamable HTTP MCP for one folder, or a subfolder of one, whose tools treat it as the root.
 * Stateless: mcp-host builds a server per request (2026-07-28 clients) and serves 2025-era clients
 * without sessions, since every piece of state lives in the shared `Ragdown`. Bare `/mcp` spans
 * every folder with MCP on when `root_mcp` is set, and is otherwise a 404 that says to pick a
 * folder.
 *
 * @param rag - The engine.
 * @param config - The running config.
 * @param path - The request's path, `/mcp` or `/mcp/<folder>[/<sub...>]`.
 * @param req - The request.
 * @param res - Its response.
 * @param serveMcp - The MCP door.
 * @returns When the response has been written.
 */
async function handleMcp(
  rag: Ragdown,
  config: Config,
  path: string,
  req: IncomingMessage,
  res: ServerResponse,
  serveMcp: ServeMcp,
): Promise<void> {
  const dir = scopeDir(path);
  const name = dir.split("/").find(Boolean);
  if (!name && !config.rootMcp) {
    json(res, 404, { error: NO_ROOT });
    return;
  }
  // Every method, not only POST: a 2025-era client opens a GET for the SSE stream and sends DELETE
  // to end a session, and the door answers those itself rather than with a 404.
  const factory = name
    ? await folderFactory(rag, config, dir, name)
    : mcpServerFactory(new Root(rag), config);
  if (!factory) {
    json(res, 404, { error: NO_MCP_FOLDER });
    return;
  }
  await serveMcp(req, res, factory);
}

/**
 * The server that answers a request without the token, when it is a `server/discover` at a door:
 * bare `/mcp` while the root is served, or `/mcp/<folder>` for a folder with MCP on (never a
 * subfolder). Reads and parses the body, at most `defaults.maxKeylessBodyBytes` of it, and leaves
 * it on `req.body` for the MCP door, since the stream is spent. A folder's server is built without
 * waiting for the engine: answering discover runs no tool.
 *
 * @param ready - The engine, once it has started.
 * @param config - The running config.
 * @param path - The request's path, `/mcp` or under it.
 * @param req - The request, its body not yet read.
 * @returns The door's server factory, or undefined when the request must be refused.
 */
async function keylessDiscoverDoor(
  ready: Promise<Ragdown>,
  config: Config,
  path: string,
  req: IncomingMessage & { body?: unknown },
): Promise<McpServerFactory | undefined> {
  const segments = scopeDir(path).split("/").filter(Boolean);
  const isRoot = segments.length === 0 && config.rootMcp;
  const folder =
    segments.length === 1 ? await getFolder(config.docsDir, segments[0] ?? "") : undefined;
  const isDoor = isRoot || folder?.mcp === true;
  const declared = Number(req.headers["content-length"] ?? 0);
  const isSmall = declared <= defaults.maxKeylessBodyBytes;
  if (!isDoor || req.method !== "POST" || !isSmall) {
    return undefined;
  }
  req.body = await readJson(req, defaults.maxKeylessBodyBytes).catch(() => undefined);
  if (!(await isKeylessDiscover(req))) {
    return undefined;
  }
  if (folder) {
    const scope = ready.then(async (rag) => {
      const opened = await openScope(rag, folder.name);
      if (!opened) {
        throw new Refusal(404, NO_MCP_FOLDER);
      }
      return opened;
    });
    // Discover never awaits it; a tool call would, and report the failure there.
    scope.catch(() => undefined);
    return mcpServerFactory(scope, config, folder);
  }
  return mcpServerFactory(new Root(await ready), config);
}

/**
 * The MCP server of the folder `name`, with `dir` (the folder, or a subfolder of it) as its root.
 * Nothing for a missing folder, a human-only one, or a subfolder that is not there.
 *
 * @param rag - The engine.
 * @param config - The running config.
 * @param dir - The folder, or a subfolder of it, the endpoint serves.
 * @param name - The folder's name.
 * @returns The endpoint's server factory, or undefined when there is no such endpoint.
 */
async function folderFactory(
  rag: Ragdown,
  config: Config,
  dir: string,
  name: string,
): Promise<McpServerFactory | undefined> {
  const folder = await getFolder(config.docsDir, name);
  const scope = folder?.mcp ? await openScope(rag, dir) : undefined;
  return folder && scope ? mcpServerFactory(Promise.resolve(scope), config, folder) : undefined;
}

/** An authorized `/api` request, handed to the resource its path names. */
async function handleApi(
  rag: Ragdown,
  config: Config,
  database: Database,
  path: string,
  req: IncomingMessage,
  res: ServerResponse,
  onSettingsChange: () => void,
): Promise<void> {
  const request: ApiRequest = {
    rag,
    config,
    path,
    method: req.method ?? "GET",
    params: new URL(req.url ?? "/", "http://localhost").searchParams,
    req,
    res,
  };
  if (path === "/api/folders" || path.startsWith("/api/folders/") || path === "/api/loose") {
    await handleFolders(request);
  } else if (path === "/api/settings") {
    await handleSettings(request, database, onSettingsChange);
  } else if (path === "/api/query-log") {
    await handleQueryLog(request);
  } else {
    await handleDocuments(request);
  }
}

/** The folder in `/mcp/<folder>`, decoded; empty for `/mcp`. A malformed escape names no folder. */
function scopeDir(path: string): string {
  const rest = path.slice("/mcp".length);
  try {
    return decodeURIComponent(rest);
  } catch {
    return "/.";
  }
}

function authorized(config: Config, header: string | undefined): boolean {
  if (config.http.secureLocalNet) {
    return true;
  }
  const provided = header?.match(/^Bearer\s+(.+)$/i)?.[1];
  if (!provided || !config.http.token) {
    return false;
  }
  // Compared as digests so neither the content nor the length leaks through timing.
  const digest = (value: string) => createHash("sha256").update(value).digest();
  return timingSafeEqual(digest(provided), digest(config.http.token));
}
