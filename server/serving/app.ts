import type { IncomingMessage, ServerResponse } from "node:http";
import express, {
  type ErrorRequestHandler,
  type Express,
  type RequestHandler,
  type Response,
} from "express";
import type { Config } from "../core/config.ts";
import { errorMessage } from "../core/errors.ts";
import { Refusal } from "../core/refusal.ts";
import { type Database, databaseReason } from "../db/client.ts";
import { createGraphQLHandler, GRAPHQL_PATH } from "../graphql/handler.ts";
import { handleDocuments } from "./api-documents.ts";
import { handleFolders } from "./api-folders.ts";
import { handleQueryLog } from "./api-query-log.ts";
import { handleSettings, publicSettings } from "./api-settings.ts";
import { isAuthorized } from "./bearer-auth.ts";
import { createSettingsChanger } from "./change-settings.ts";
import type { Ragdown } from "./engine.ts";
import { type ApiRequest, json, urlOf } from "./http-io.ts";
import { createMcpDoor, type McpDoor, mcpEndpoints } from "./mcp-door.ts";
import { SERVER_NAME, VERSION } from "./mcp-tools.ts";
import { serveWeb, WEB_DIR } from "./web-ui.ts";

/** What the app talks to. */
export interface AppDeps {
  /** The engine, once it has started. */
  ready: Promise<Ragdown>;
  /** The running config; a settings change updates it in place. */
  config: Config;
  /** The server's own database. */
  database: Database;
  /**
   * The MCP door. Pass one to close it on shutdown.
   *
   * @defaultValue `createMcpDoor()`
   */
  mcp?: McpDoor;
  /**
   * Where the built web UI is.
   *
   * @defaultValue `WEB_DIR`
   */
  webDir?: string;
  /**
   * Called once a change to the settings or the folders is applied, either of which can change the
   * MCP endpoints announced on the LAN.
   */
  onEndpointsChange?: () => void;
}

/**
 * Routes with a variable or malformed tail are patterns without capture groups: Express decodes
 * what a group captures, and answers a malformed escape itself.
 */
const MCP_PATHS = /^\/mcp(?:\/.*)?$/;
const FOLDER_PATHS = /^\/api\/folders\/.*$/;
const API_PATHS = /^\/api\/.*$/;
const ANY_PATH = /.*/;

/** The routes `handleDocuments` answers. */
const DOCUMENT_PATHS = [
  "/api/docs",
  "/api/doc",
  "/api/search",
  "/api/resolve",
  "/api/backlinks",
  "/api/move",
  "/api/file",
];

/**
 * Builds the HTTP face of the server: `/mcp/<folder>` (and `/mcp`, when the root is served) for
 * agents and hooks, `/api` for the web UI, `/healthz`, and the built UI for every other `GET`.
 *
 * @param deps - What the app talks to.
 * @returns The app, not listening.
 *
 * @remarks
 * The README's "Commands and HTTP" lists every route and what it answers. No body parser is
 * mounted: each route reads its own body, up to its own cap.
 */
export function createApp({
  ready,
  config,
  database,
  mcp = createMcpDoor(),
  webDir = WEB_DIR,
  onEndpointsChange = () => undefined,
}: AppDeps): Express {
  const app = express();
  app.disable("x-powered-by");
  app.enable("case sensitive routing");
  app.enable("strict routing");

  app.use(resolveDotSegments);

  app.get("/healthz", healthCheck(database));

  // Express answers a HEAD with the GET route unless one is mounted before it.
  app.head("/api/status", notFound);
  app.get("/api/status", async (_req, res) => {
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
  });

  const changeSettings = createSettingsChanger(config, database.client, onEndpointsChange);
  app.all(
    GRAPHQL_PATH,
    createGraphQLHandler({ ready, config, changeSettings, client: database.client }),
  );

  app.all(MCP_PATHS, mcpEndpoints(ready, config, mcp, onEndpointsChange));

  const api = (handler: (request: ApiRequest) => Promise<void>): RequestHandler[] => [
    requireToken(config),
    async (req, res) => handler(apiRequest(await ready, config, req, res)),
  ];
  app.all(
    ["/api/folders", FOLDER_PATHS, "/api/loose"],
    api((request) => handleFolders(request, onEndpointsChange)),
  );
  app.all(
    "/api/settings",
    api((request) => handleSettings(request, changeSettings)),
  );
  app.all("/api/query-log", api(handleQueryLog));
  app.all(DOCUMENT_PATHS, api(handleDocuments));
  app.all(API_PATHS, notFound);

  // The UI's static files need no token: they hold no documents.
  app.get(ANY_PATH, (req, res) => serveWeb(webDir, req.path, res));
  app.use(notFound);
  app.use(sendError);
  return app;
}

/** Resolves `.` and `..` in the path, so a route is matched on the path its handler reads. */
const resolveDotSegments: RequestHandler = (req, _res, next) => {
  const { pathname, search } = urlOf(req);
  req.url = `${pathname}${search}`;
  next();
};

/**
 * `GET /healthz`: 200 while the database answers, 503 while it does not.
 *
 * @param database - The server's own database.
 * @returns The handler.
 *
 * @remarks
 * The route is public, so why the database does not answer is only logged. It says nothing about
 * the engine, so it never waits for the model.
 */
function healthCheck(database: Database): RequestHandler {
  return async (_req, res) => {
    try {
      await database.ping();
      json(res, 200, { ok: true, version: VERSION });
    } catch (error) {
      console.error(`[db] health check failed: ${databaseReason(error)}`);
      json(res, 503, { ok: false, version: VERSION });
    }
  };
}

/** Answers what no route does. */
const notFound: RequestHandler = (_req, res) => {
  json(res, 404, { error: "Not found" });
};

/** Answers a failure as JSON: a `Refusal` with its status and code, anything else as a 500. */
const sendError: ErrorRequestHandler = (error: unknown, req, res: Response, _next) => {
  const status = error instanceof Refusal ? error.status : 500;
  if (status >= 500) {
    console.error(`[http] ${req.method} ${req.url}: ${errorMessage(error)}`);
  }
  if (res.headersSent) {
    res.end();
    return;
  }
  const hasErrorCode = error instanceof Refusal && error.code !== undefined;
  json(res, status, {
    error: errorMessage(error),
    ...(hasErrorCode ? { code: error.code } : {}),
  });
};

/**
 * Lets a request on only with the token, or under `SECURE_LOCAL_NET`.
 *
 * @param config - The running config.
 * @returns The middleware. It answers a 401 otherwise.
 */
function requireToken(config: Config): RequestHandler {
  return (req, res, next) => {
    if (isAuthorized(config, req.headers.authorization)) {
      next();
      return;
    }
    json(res, 401, { error: "Unauthorized" });
  };
}

/**
 * An authorized `/api` request, as each resource's handler is given it.
 *
 * @param rag - The engine.
 * @param config - The running config.
 * @param req - The request.
 * @param res - Its response.
 * @returns The request, its path undecoded.
 */
function apiRequest(
  rag: Ragdown,
  config: Config,
  req: IncomingMessage,
  res: ServerResponse,
): ApiRequest {
  const { pathname, searchParams } = urlOf(req);
  return {
    rag,
    config,
    path: pathname,
    method: req.method ?? "GET",
    params: searchParams,
    req,
    res,
  };
}
