import { createServer, type RequestListener, type Server } from "node:http";
import type { Config } from "../core/config.ts";

/**
 * The Node server an app runs in, with the configured keep-alive.
 *
 * @param app - What `createApp` built.
 * @param config - The running config.
 * @returns The server, not yet listening.
 */
export function createHttpServer(app: RequestListener, config: Config): Server {
  return createServer({ keepAliveTimeout: config.http.keepAliveTimeoutMs }, app);
}
