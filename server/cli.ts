#!/usr/bin/env node
import { hostname } from "node:os";
import { basename } from "node:path";
import { parseArgs } from "node:util";
import { type Config, loadConfig } from "./core/config.ts";
import { errorMessage } from "./core/errors.ts";

/*
 * Both commands log to stderr only: for `stdio` stdout is the JSON-RPC channel, and a stray
 * console.log corrupts it. Everything else — searching, indexing, hook context — is an MCP tool.
 */

const USAGE = `ragdown <command> [--docs <dir>] [--data <dir>]

  stdio              MCP server over stdio for one folder (default): the docs dir is the folder
  serve              MCP over Streamable HTTP on $PORT (default 3000), one endpoint per folder
                     of the docs dir at /mcp/<folder>, plus the web UI

Environment: RAGDOWN_DOCS_DIR (required unless --docs), see README.md for the rest.`;

async function main(): Promise<void> {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      docs: { type: "string" },
      data: { type: "string" },
      help: { type: "boolean", short: "h", default: false },
    },
  });
  const [command = "stdio"] = positionals;
  if (values.help || command === "help") {
    console.error(USAGE);
    return;
  }

  const config = loadConfig(
    {
      ...process.env,
      ...(values.docs ? { RAGDOWN_DOCS_DIR: values.docs } : {}),
      ...(values.data ? { RAGDOWN_DATA_DIR: values.data } : {}),
    },
    command === "serve" ? "folders" : "single",
  );

  switch (command) {
    case "stdio":
      return stdio(config);
    case "serve":
      return serve(config);
    default:
      throw new Error(`unknown command "${command}"\n\n${USAGE}`);
  }
}

async function stdio(config: Config): Promise<void> {
  const [{ serveStdio }, { Ragdown }, { Scope }, { mcpServerFactory }, { readSettings }] =
    await Promise.all([
      import("@cubicecho/mcp-host/stdio"),
      import("./serving/engine.ts"),
      import("./documents/scope.ts"),
      import("./serving/mcp-tools.ts"),
      import("./folders/folder-settings.ts"),
    ]);
  const ready = Ragdown.start(config);
  // Logged here; each tool call awaits the same promise and reports the failure as its result.
  ready.catch((error: unknown) =>
    console.error(`[ragdown] startup failed: ${errorMessage(error)}`),
  );
  const scope = ready.then((rag) => new Scope(rag));
  scope.catch(() => undefined);
  // Served whatever its `.ragdown.json` says: running this on a folder is the opt-in.
  const name = basename(config.docsDir);
  const { title } = await readSettings(config.docsDir, name);
  const handle = serveStdio(mcpServerFactory(scope, config, { name, title }), {
    // stderr: stdout is the protocol.
    onerror: (error) => console.error(`[ragdown] stdio: ${errorMessage(error)}`),
  });
  console.error(`[ragdown] stdio ready (docs: ${config.docsDir})`);

  const shutdown = async () => {
    await handle.close();
    // Release the socket so another window can become primary without waiting for takeover.
    await (await ready.catch(() => undefined))?.close();
    process.exit(0);
  };
  process.stdin.on("close", () => void shutdown());
  process.on("SIGTERM", () => void shutdown());
  process.on("SIGINT", () => void shutdown());
}

/**
 * `serve`: the server's own database, the HTTP server, and the LAN announcement while the setting
 * asks for one.
 *
 * @param config - The environment's config, with the web UI's saved settings laid over it here.
 */
async function serve(config: Config): Promise<void> {
  const starting = new AbortController();
  /** What a signal does: gives the start up, and once there is a server, shuts it down. */
  let stop = (): void => starting.abort();
  process.on("SIGTERM", () => stop());
  process.on("SIGINT", () => stop());
  const [
    { Ragdown },
    { assertAuthConfigured, createHttpServer },
    { applySettings },
    { startDatabase },
    { QueryLogTable },
    { QueryLog },
    { createAdvertiser },
  ] = await Promise.all([
    import("./serving/engine.ts"),
    import("./serving/http.ts"),
    import("./core/server-settings.ts"),
    import("./db/start-database.ts"),
    import("./db/query-log-table.ts"),
    import("./usage/query-log.ts"),
    import("@cubicecho/mcp-discovery/mdns"),
  ]);
  assertAuthConfigured(config);
  const onLost = (error: Error) => {
    console.error(`[db] ${errorMessage(error)}`);
    process.exit(1);
  };
  const { database, saved } = await startDatabase(config, onLost, starting.signal).catch(
    (error: unknown) => {
      if (starting.signal.aborted) {
        console.error("[ragdown] stopped before it had started");
        process.exit(0);
      }
      throw error;
    },
  );
  /** Ends a start that failed, giving the data dir up for the next one. */
  const abandon = async (error: unknown) => {
    console.error(`[ragdown] startup failed: ${errorMessage(error)}`);
    await database.close().catch(() => undefined);
    process.exit(1);
  };
  try {
    // What the web UI saved wins over the environment it was started with.
    applySettings(config, saved);
    const queryLog = new QueryLog(config, new QueryLogTable(database.client));
    const ready = Ragdown.start(config, queryLog);
    ready.catch(abandon);
    // Follows `config.lanAdvertise`, which a settings change updates in place; the HTTP server
    // listens on every interface, so an announcement always names an address the LAN can reach.
    const advertiser = createAdvertiser({
      isWanted: () => config.lanAdvertise,
      options: () => ({ name: `MCP Ragdown on ${hostname()}`, port: config.http.port }),
      log: (message) => console.error(`[ragdown] ${message}`),
    });
    const server = createHttpServer(ready, config, database, {
      onSettingsChange: () => void advertiser.sync(),
    });
    let isStopping = false;
    const shutdown = async () => {
      if (isStopping) {
        return;
      }
      isStopping = true;
      try {
        // First, so the goodbye goes out while the server can still answer.
        await advertiser.close();
        server.close();
        await server.closeMcp();
        await (await ready.catch(() => undefined))?.close();
      } catch (error) {
        console.error(`[ragdown] shutdown: ${errorMessage(error)}`);
      }
      await queryLog.close();
      // Last, so nothing is still writing when the next process may open the data dir.
      await database.close().catch((error: unknown) => {
        console.error(`[db] close: ${errorMessage(error)}`);
      });
      process.exit(0);
    };
    stop = () => void shutdown();

    // Listening before the model loads: /api/status answers `ready: false` rather than refusing.
    await new Promise<void>((done, fail) => {
      server.once("error", fail);
      server.listen(config.http.port, done);
    });
    console.error(
      `[ragdown] http on :${config.http.port}/mcp/<folder>${config.rootMcp ? " and /mcp" : ""} (docs: ${config.docsDir}, auth: ${config.http.secureLocalNet ? "off" : "bearer"})`,
    );
    if (isStopping) {
      return;
    }
    // After listen, so a watcher that hears the announcement can already read the catalog.
    void advertiser.sync();
  } catch (error) {
    await abandon(error);
  }
}

main().catch((error: unknown) => {
  console.error(`ragdown: ${errorMessage(error)}`);
  process.exit(1);
});
