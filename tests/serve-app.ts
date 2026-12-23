import { once } from "node:events";
import type { AddressInfo } from "node:net";
import { type AppDeps, createApp } from "../server/serving/app.ts";
import { createHttpServer } from "../server/serving/http.ts";
import { createMcpDoor } from "../server/serving/mcp-door.ts";

/** Serves the real app on a free loopback port. `close` ends its MCP exchanges, then the server. */
export async function serveApp(deps: Omit<AppDeps, "mcp">) {
  const mcp = createMcpDoor();
  const server = createHttpServer(createApp({ ...deps, mcp }), deps.config);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    close: async () => {
      await mcp.close();
      await new Promise((done) => server.close(done));
    },
  };
}
