import { type Config, loadConfig } from "./core/config.ts";
import { defaults } from "./core/defaults.ts";
import { errorMessage } from "./core/errors.ts";

/**
 * Boots `serve`: the server's own database, the HTTP server, and the LAN announcement while the
 * setting asks for one.
 *
 * @param config - The environment's config, with the web UI's saved settings laid over it here.
 * @returns Once the server listens, which is before the model has loaded.
 * @throws If neither a token nor `SECURE_LOCAL_NET` is configured, or the database cannot be used.
 *
 * @remarks
 * The process stops on SIGTERM and SIGINT, also during a start.
 */
export async function serve(config: Config): Promise<void> {
  const starting = new AbortController();
  /** What a signal does: gives the start up, and once there is a server, shuts it down. */
  let stop = (): void => starting.abort();
  process.on("SIGTERM", () => stop());
  process.on("SIGINT", () => stop());
  // Loaded here, so a signal is heard while they load.
  const [
    { Ragdown },
    { createApp },
    { assertAuthConfigured },
    { createHttpServer },
    { createMcpDoor },
    { applySettings },
    { startDatabase },
    { QueryLogTable },
    { QueryLog },
    { createLanAnnouncer },
    { Folders },
  ] = await Promise.all([
    import("./serving/engine.ts"),
    import("./serving/app.ts"),
    import("./serving/bearer-auth.ts"),
    import("./serving/http.ts"),
    import("./serving/mcp-door.ts"),
    import("./core/server-settings.ts"),
    import("./db/start-database.ts"),
    import("./db/query-log-table.ts"),
    import("./usage/query-log.ts"),
    import("./serving/discovery.ts"),
    import("./folders/folders.ts"),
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
    const folders = new Folders(config.docsDir, database.client);
    await folders.forgetMissing();
    // A folder deleted outside the server and made again by hand must not find its old settings.
    const forgetting = setInterval(() => {
      // Logged where it fails, and tried again the next time.
      folders.forgetMissing().catch(() => undefined);
    }, defaults.forgetFoldersIntervalMs);
    const queryLog = new QueryLog(config, new QueryLogTable(database.client));
    const ready = Ragdown.start(config, (folder) => folders.hookDefaults(folder), queryLog);
    ready.catch(abandon);
    // Follows `config.lanAdvertise`, which a settings change updates in place; the HTTP server
    // listens on every interface, so an announcement always names an address the LAN can reach.
    const announcer = createLanAnnouncer(config, folders);
    const mcp = createMcpDoor();
    const app = createApp({
      ready,
      config,
      database,
      mcp,
      onEndpointsChange: () => void announcer.sync(),
    });
    const server = createHttpServer(app, config);
    let isStopping = false;
    const shutdown = async () => {
      if (isStopping) {
        return;
      }
      isStopping = true;
      clearInterval(forgetting);
      try {
        // First, so the goodbye goes out while the server can still answer.
        await announcer.close();
        server.close();
        await mcp.close();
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

    // Listening before the model loads: the status says `ready: false` rather than refusing.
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
    // After listen, so a watcher that hears the announcement can already ask the endpoint what it is.
    void announcer.sync();
  } catch (error) {
    await abandon(error);
  }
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
