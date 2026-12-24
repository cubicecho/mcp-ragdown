import { hostname } from "node:os";
import {
  type AdvertiseOptions,
  type Advertiser,
  type AdvertiserDeps,
  createAdvertiser,
  fitInstanceName,
} from "@cubicecho/mcp-discovery/mdns";
import type { Config } from "../core/config.ts";
import { errorMessage } from "../core/errors.ts";
import type { Folders } from "../folders/folders.ts";

/** Bare `/mcp`, the endpoint over every folder with MCP on. */
const ROOT_PATH = "/mcp";

/** The header a client must send when bearer auth is on. Its value is never announced. */
const AUTH_HEADER = "Authorization";

/**
 * Lists the MCP endpoints `serve` announces: bare `/mcp` while the root is served, and each folder
 * with MCP on.
 *
 * @param config - The running config.
 * @param folders - The folders.
 * @param [host] - The machine's hostname, which keeps two servers on one network apart.
 * @returns One announcement for each endpoint, under a name of its own.
 *
 * @remarks
 * A subfolder is reachable at `/mcp/<folder>/<sub>` but is not listed: it is a narrower view of a
 * folder already listed.
 */
export async function announcedEndpoints(
  config: Config,
  folders: Folders,
  host: string = hostname(),
): Promise<AdvertiseOptions[]> {
  const requiredHeaders = config.http.secureLocalNet ? [] : [AUTH_HEADER];
  const nameOnce = uniqueNames();
  const serverName = `MCP Ragdown on ${host}`;
  const endpoint = (name: string, path: string): AdvertiseOptions => ({
    name: nameOnce(name),
    port: config.http.port,
    path,
    requiredHeaders,
  });

  const root = config.rootMcp ? [endpoint(serverName, ROOT_PATH)] : [];
  const all = await folders.list();
  return [
    ...root,
    ...all
      .filter((folder) => folder.mcp)
      .map(({ name }) =>
        endpoint(`${serverName}: ${name}`, `${ROOT_PATH}/${encodeURIComponent(name)}`),
      ),
  ];
}

/**
 * Makes a function that turns names into instance names, no two alike.
 *
 * @returns The function. A name already given out gets ` 2`, ` 3` after it.
 *
 * @remarks
 * mDNS compares names without regard to case, and a dot goes out as a `-`, so two folders can have
 * names that are the same there.
 */
function uniqueNames(): (name: string) => string {
  const taken = new Set<string>();
  return (name) => {
    let unique = fitInstanceName(name);
    for (let suffix = 2; taken.has(unique.toLowerCase()); suffix += 1) {
      unique = fitInstanceName(`${name} ${suffix}`);
    }
    taken.add(unique.toLowerCase());
    return unique;
  };
}

/**
 * Announces the server's MCP endpoints on the local network, while `config.lanAdvertise` is on.
 *
 * @param config - The running config, read on every `sync`.
 * @param folders - The folders, read on every `sync`.
 * @param [start] - Announces one endpoint, in place of mDNS.
 * @returns The advertiser, which announces nothing until its first `sync`.
 *
 * @remarks
 * Each `sync` reads the folders again, after the one before it has finished. One after `close`
 * announces nothing.
 */
export function createLanAnnouncer(
  config: Config,
  folders: Folders,
  start?: AdvertiserDeps["start"],
): Advertiser {
  let endpoints: AdvertiseOptions[] = [];
  let isClosed = false;
  const advertiser = createAdvertiser({
    isWanted: () => config.lanAdvertise && !isClosed,
    endpoints: () => endpoints,
    log: (message) => console.error(`[ragdown] ${message}`),
    ...(start ? { start } : {}),
  });

  const announce = async () => {
    endpoints = config.lanAdvertise ? await announcedEndpoints(config, folders) : [];
    await advertiser.sync();
  };
  let last: Promise<void> = Promise.resolve();
  return {
    sync: () => {
      last = last.then(announce).catch((error: unknown) => {
        console.error(`[ragdown] LAN discovery: ${errorMessage(error)}`);
      });
      return last;
    },
    close: async () => {
      isClosed = true;
      await last;
      await advertiser.close();
    },
  };
}
