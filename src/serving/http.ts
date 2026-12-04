import { AsyncLocalStorage } from "node:async_hooks";
import { createHash, timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { discoveryMiddleware } from "@cubicecho/mcp-discovery";
import {
  NodeStreamableHTTPServerTransport,
  toNodeHandler,
  toWebRequest,
} from "@modelcontextprotocol/node";
import { createMcpHandler, isLegacyRequest, type McpServer } from "@modelcontextprotocol/server";
import { Root } from "../documents/root.ts";
import { openScope } from "../documents/scope.ts";
import { getFolder } from "../folders/folder-settings.ts";
import type { Config } from "../shared/config.ts";
import { defaults } from "../shared/defaults.ts";
import { errorMessage } from "../shared/errors.ts";
import { isRecord } from "../shared/json.ts";
import { Refusal } from "../shared/refusal.ts";
import { handleDocuments } from "./api-documents.ts";
import { handleFolders } from "./api-folders.ts";
import { handleQueryLog } from "./api-query-log.ts";
import { handleSettings, publicSettings } from "./api-settings.ts";
import { discoveryEndpoints } from "./discovery.ts";
import type { Ragdown } from "./engine.ts";
import { type ApiRequest, json, readJson } from "./http-io.ts";
import { createMcpServer, SERVER_NAME, VERSION } from "./mcp-tools.ts";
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

/**
 * The HTTP face of the server, for running it in a container: `/mcp/<folder>` (and `/mcp`, when
 * the root is served) for agents and hooks, `/api` for the web UI and the health check, the
 * discovery documents, and the built UI for every other `GET`. The README's "Commands and HTTP"
 * lists every route and what it answers. Plain `node:http` rather than Express: a handful of
 * routes do not need a framework.
 *
 * @param ready - The engine, once it has started.
 * @param config - The running config; a settings change updates it in place.
 * @param [options] - Where the web UI is, and who to tell about a settings change.
 * @returns The server, not yet listening.
 */
export function createHttpServer(
  ready: Promise<Ragdown>,
  config: Config,
  options: HttpOptions = {},
): Server {
  const { webDir = WEB_DIR, onSettingsChange = () => undefined } = options;
  // Public by design, so answered ahead of the auth check: the AI Catalog and each MCP endpoint's
  // Server Card. They say a token is needed, never what it is.
  const discovery = discoveryMiddleware(() => discoveryEndpoints(config));
  return createServer({ keepAliveTimeout: config.http.keepAliveTimeoutMs }, (req, res) => {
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
      handle(ready, config, { webDir, onSettingsChange }, req, res).catch(fail);
    });
  });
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
  { webDir, onSettingsChange }: Required<HttpOptions>,
  req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  const path = new URL(req.url ?? "/", "http://localhost").pathname;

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
  if (mcp) {
    // Authorized inside, once the body says whether this is the one call that needs no token.
    await handleMcp(ready, config, path, req, res);
    return;
  }
  if (!authorized(config, req.headers.authorization)) {
    json(res, 401, { error: "Unauthorized" });
    return;
  }
  await handleApi(await ready, config, path, req, res, onSettingsChange);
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

/** The 2026-07-28 method that says what a server is, as its Server Card does: no token needed. */
const DISCOVER_METHOD = "server/discover";

/** The `McpServer` built for the request being served, for `modernMcp`'s factory. */
const requestServers = new AsyncLocalStorage<McpServer>();

/**
 * 2026-07-28 MCP, one request at a time, from the server `handleMcp` built for it. 2025-era traffic
 * never reaches it: `handleMcp` serves that itself, as it always has.
 */
const modernMcp = toNodeHandler(
  createMcpHandler(
    () => {
      const server = requestServers.getStore();
      if (!server) {
        throw new Error("no MCP server was built for this request");
      }
      return server;
    },
    { legacy: "reject", onerror: logMcpError },
  ),
  { onerror: logMcpError, maxRequestBodySize: defaults.maxBodyBytes },
);

/** A failure the MCP client only sees as a 500. */
function logMcpError(error: Error): void {
  console.error(`[ragdown] mcp: ${errorMessage(error)}`);
}

/**
 * Streamable HTTP MCP for one folder, or a subfolder of one, whose tools treat it as the root.
 * Stateless: a fresh `McpServer` per request, since every piece of state lives in the shared
 * `Ragdown`. Bare `/mcp` spans every folder with MCP on when `root_mcp` is set, and is otherwise a
 * 404 that says to pick a folder.
 *
 * Every call needs the token but `server/discover`, which says only what the endpoint's Server
 * Card already says in public. A 2026-07-28 request is served by `modernMcp`; a 2025-era one by a
 * stateless transport answering in JSON, as before the SDK knew the newer revision.
 */
async function handleMcp(
  ready: Promise<Ragdown>,
  config: Config,
  path: string,
  req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  const isAuthorized = authorized(config, req.headers.authorization);
  // A body that cannot be read is the caller's to hear about only once it has shown the token.
  const body =
    req.method === "POST"
      ? await readJson(req).catch((error: unknown) => {
          if (isAuthorized) {
            throw error;
          }
          return undefined;
        })
      : undefined;
  if (!isAuthorized && !isDiscover(body)) {
    json(res, 401, { error: "Unauthorized" });
    return;
  }
  const rag = await ready;
  const dir = scopeDir(path);
  const name = dir.split("/").find(Boolean);
  if (!name && !config.rootMcp) {
    json(res, 404, { error: NO_ROOT });
    return;
  }
  // Every method, not only POST: clients open a GET for the SSE stream and send DELETE to end a
  // session, and a 404 for those looks like a broken server.
  const server = name
    ? await folderServer(rag, config, dir, name)
    : createMcpServer(new Root(rag), config);
  if (!server) {
    json(res, 404, { error: NO_MCP_FOLDER });
    return;
  }
  if (!(await isLegacyRequest(await toWebRequest(req, body), body))) {
    await requestServers.run(server, () => modernMcp(req, res, body));
    return;
  }
  const transport = new NodeStreamableHTTPServerTransport({
    sessionIdGenerator: undefined,
    enableJsonResponse: true,
  });
  res.on("close", () => {
    void transport.close().catch(() => undefined);
    void server.close().catch(() => undefined);
  });
  await server.connect(transport);
  await transport.handleRequest(req, res, body);
}

/** Whether a request body is a `server/discover` call. */
function isDiscover(body: unknown): boolean {
  return isRecord(body) && body.method === DISCOVER_METHOD;
}

/**
 * The MCP server of the folder `name`, with `dir` (the folder, or a subfolder of it) as its root.
 * Nothing for a missing folder, a human-only one, or a subfolder that is not there.
 */
async function folderServer(
  rag: Ragdown,
  config: Config,
  dir: string,
  name: string,
): Promise<McpServer | undefined> {
  const folder = await getFolder(config.docsDir, name);
  const scope = folder?.mcp ? await openScope(rag, dir) : undefined;
  return folder && scope ? createMcpServer(Promise.resolve(scope), config, folder) : undefined;
}

/** An authorized `/api` request, handed to the resource its path names. */
async function handleApi(
  rag: Ragdown,
  config: Config,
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
    await handleSettings(request, onSettingsChange);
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
