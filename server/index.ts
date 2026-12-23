import { hostname } from "node:os";
import { createAdvertiser } from "@cubicecho/mcp-discovery/mdns";
import { type Config, loadConfig } from "./core/config.ts";
import { errorMessage } from "./core/errors.ts";
import { applySettings, readServerSettings } from "./core/server-settings.ts";
import { createApp } from "./serving/app.ts";
import { assertAuthConfigured } from "./serving/bearer-auth.ts";
import { Ragdown } from "./serving/engine.ts";
import { createHttpServer } from "./serving/http.ts";
import { createMcpDoor } from "./serving/mcp-door.ts";

/**
 * Boots `serve`: the HTTP server, and the LAN announcement while the setting asks for one.
 *
 * @param config - The environment's config, with the web UI's saved settings laid over it here.
 * @returns Once the server listens, which is before the model has loaded.
 * @throws If neither a token nor `SECURE_LOCAL_NET` is configured.
 *
 * @remarks
 * The process stops on SIGTERM and SIGINT.
 */
export async function serve(config: Config): Promise<void> {
  assertAuthConfigured(config);
  // What the web UI saved wins over the environment it was started with.
  applySettings(config, await readServerSettings(config.docsDir));
  const ready = Ragdown.start(config);
  ready.catch((error: unknown) => {
    console.error(`[ragdown] startup failed: ${errorMessage(error)}`);
    process.exit(1);
  });
  // Follows `config.lanAdvertise`, which a settings change updates in place; the HTTP server
  // listens on every interface, so an announcement always names an address the LAN can reach.
  const advertiser = createAdvertiser({
    isWanted: () => config.lanAdvertise,
    options: () => ({ name: `MCP Ragdown on ${hostname()}`, port: config.http.port }),
    log: (message) => console.error(`[ragdown] ${message}`),
  });
  const mcp = createMcpDoor();
  const app = createApp({ ready, config, mcp, onSettingsChange: () => void advertiser.sync() });
  const server = createHttpServer(app, config);
  await new Promise<void>((done) => server.listen(config.http.port, done));
  console.error(
    `[ragdown] http on :${config.http.port}/mcp/<folder>${config.rootMcp ? " and /mcp" : ""} (docs: ${config.docsDir}, auth: ${config.http.secureLocalNet ? "off" : "bearer"})`,
  );
  // After listen, so a watcher that hears the announcement can already read the catalog.
  void advertiser.sync();

  const shutdown = async () => {
    // First, so the goodbye goes out while the server can still answer.
    await advertiser.close();
    server.close();
    await mcp.close();
    await (await ready.catch(() => undefined))?.close();
    process.exit(0);
  };
  process.on("SIGTERM", () => void shutdown());
  process.on("SIGINT", () => void shutdown());
}

// `cli.ts serve` imports this module and calls `serve` with its own flags read.
if (import.meta.main) {
  try {
    await serve(loadConfig(process.env, "folders"));
  } catch (error) {
    console.error(`ragdown: ${errorMessage(error)}`);
    process.exit(1);
  }
}
