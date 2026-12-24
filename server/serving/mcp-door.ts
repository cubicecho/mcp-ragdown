import type { IncomingMessage, ServerResponse } from "node:http";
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
import { HttpStatus } from "../core/vocabulary.ts";
import { Root } from "../documents/root.ts";
import { openScope } from "../documents/scope.ts";
import type { Folders } from "../folders/folders.ts";
import { isAuthorized } from "./bearer-auth.ts";
import type { Ragdown } from "./engine.ts";
import { json, readJson, urlOf } from "./http-io.ts";
import { mcpServerFactory } from "./mcp-tools.ts";

/** The one MCP handler every endpoint is served through. */
export interface McpDoor {
  /**
   * Serves one MCP request.
   *
   * @param req - The request.
   * @param res - Its response.
   * @param factory - The endpoint's server, as `mcpServerFactory` describes it.
   * @returns When the response has been written.
   */
  serve(req: IncomingMessage, res: ServerResponse, factory: McpServerFactory): Promise<void>;
  /**
   * Ends in-flight MCP exchanges.
   *
   * @returns When they have ended.
   *
   * @remarks
   * Must run before the engine the tools use is closed.
   */
  close(): Promise<void>;
}

/**
 * Builds the MCP door.
 *
 * @returns The door, for `createApp` to serve through and for shutdown to close.
 *
 * @remarks
 * Which endpoint a request is for is decided before it gets here (a missing folder or a human-only
 * one is a 404), and given to `serve` with the request.
 */
export function createMcpDoor(): McpDoor {
  const endpoints = new WeakMap<object, McpServerFactory>();
  const handler = createMcpHttpHandler(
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
  return {
    serve: (req, res, factory) => {
      endpoints.set(req, factory);
      return handler(req, res);
    },
    close: () => handler.close(),
  };
}

/** The same answer for a missing folder and a human-only one, so neither gives the other away. */
const NO_MCP_FOLDER = "Not found: no folder with MCP turned on at this path";

/** What bare `/mcp` answers until the root is turned on. */
const NO_ROOT = "Pick a folder: /mcp/<folder>";

/** What the MCP endpoints are served from. */
export interface McpEndpointDeps {
  /** The engine, once it has started. */
  ready: Promise<Ragdown>;
  /** The running config. */
  config: Config;
  /** The folders, which say whether MCP is on. */
  folders: Folders;
  /** The MCP door. */
  door: McpDoor;
  /** Told when a tool makes a folder. */
  onFolderMade: () => void;
}

/**
 * Streamable HTTP MCP for one folder, or a subfolder of one, whose tools treat it as the root.
 *
 * @param deps - What they are served from.
 * @returns The handler of every method at `/mcp` and under it, its token check included.
 *
 * @remarks
 * Stateless: mcp-host builds a server per request (2026-07-28 clients) and serves 2025-era clients
 * without sessions, since every piece of state lives in the shared `Ragdown`. Bare `/mcp` spans
 * every folder with MCP on when `root_mcp` is set, and is otherwise a 404 that says to pick a
 * folder.
 */
export function mcpEndpoints(
  deps: McpEndpointDeps,
): (req: IncomingMessage, res: ServerResponse) => Promise<void> {
  const { ready, config, folders, door, onFolderMade } = deps;
  return async (req, res) => {
    const path = urlOf(req).pathname;
    if (!isAuthorized(config, req.headers.authorization)) {
      // The one request served without the token: a 2026-07-28 `server/discover` at an MCP door,
      // which mDNS sends a client to before it holds one. Everything else, and any other path, is
      // a 401 that does not say whether the path names a folder.
      const discovered = await keylessDiscoverFactory(deps, path, req);
      if (!discovered) {
        json(res, HttpStatus.Unauthorized, { error: "Unauthorized" });
        return;
      }
      await door.serve(req, res, discovered);
      return;
    }
    const rag = await ready;
    const dir = scopeDir(path);
    const name = dir.split("/").find(Boolean);
    if (!name && !config.rootMcp) {
      json(res, HttpStatus.NotFound, { error: NO_ROOT });
      return;
    }
    // Every method, not only POST: a 2025-era client opens a GET for the SSE stream and sends
    // DELETE to end a session, and the door answers those itself rather than with a 404.
    const factory = name
      ? await folderFactory(rag, folders, dir, name)
      : mcpServerFactory(new Root(rag, folders, onFolderMade), config);
    if (!factory) {
      json(res, HttpStatus.NotFound, { error: NO_MCP_FOLDER });
      return;
    }
    await door.serve(req, res, factory);
  };
}

/**
 * The server that answers a request without the token, when it is a `server/discover` at a door:
 * bare `/mcp` while the root is served, or `/mcp/<folder>` for a folder with MCP on (never a
 * subfolder). Reads and parses the body, at most `defaults.maxKeylessBodyBytes` of it, and leaves
 * it on `req.body` for the MCP door, since the stream is spent. A folder's server is built without
 * waiting for the engine: answering discover runs no tool.
 *
 * @param deps - What the endpoints are served from.
 * @param path - The request's path, `/mcp` or under it.
 * @param req - The request, its body not yet read.
 * @returns The door's server factory, or undefined when the request must be refused.
 */
async function keylessDiscoverFactory(
  { ready, config, folders }: McpEndpointDeps,
  path: string,
  req: IncomingMessage & { body?: unknown },
): Promise<McpServerFactory | undefined> {
  const segments = scopeDir(path).split("/").filter(Boolean);
  const isRoot = segments.length === 0 && config.rootMcp;
  const [name = ""] = segments;
  // A stranger is told nothing of a database that does not answer: it is the same 401.
  const folder =
    segments.length === 1 ? await folders.find(name).catch(() => undefined) : undefined;
  const isDoor = isRoot || (folder?.mcp ?? false);
  const declared = Number(req.headers["content-length"] ?? 0);
  const isSmall = declared <= defaults.maxKeylessBodyBytes;
  if (!isDoor || req.method !== "POST" || !isSmall) {
    return undefined;
  }
  req.body = await readJson(req, defaults.maxKeylessBodyBytes).catch(() => undefined);
  const isDiscover = await isKeylessDiscover(req);
  if (!isDiscover) {
    return undefined;
  }
  if (folder) {
    const scope = ready.then(async (rag) => {
      const opened = await openScope(rag, folder.name);
      if (!opened) {
        throw new Refusal(HttpStatus.NotFound, NO_MCP_FOLDER);
      }
      return opened;
    });
    // Discover never awaits it; a tool call would, and report the failure there.
    scope.catch(() => undefined);
    return mcpServerFactory(scope, config, folder);
  }
  return mcpServerFactory(new Root(await ready, folders), config);
}

/**
 * The MCP server of the folder `name`, with `dir` (the folder, or a subfolder of it) as its root.
 * Nothing for a missing folder, a human-only one, or a subfolder that is not there.
 *
 * @param rag - The engine.
 * @param folders - The folders.
 * @param dir - The folder, or a subfolder of it, the endpoint serves.
 * @param name - The folder's name.
 * @returns The endpoint's server factory, or undefined when there is no such endpoint.
 */
async function folderFactory(
  rag: Ragdown,
  folders: Folders,
  dir: string,
  name: string,
): Promise<McpServerFactory | undefined> {
  const folder = await folders.find(name);
  const scope = folder?.mcp ? await openScope(rag, dir) : undefined;
  return folder && scope ? mcpServerFactory(Promise.resolve(scope), rag.config, folder) : undefined;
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
