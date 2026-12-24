import { createHash, timingSafeEqual } from "node:crypto";
import type { Config } from "../core/config.ts";

/**
 * Refuses a configuration that would serve an index of someone's documents to the network with no
 * token by accident.
 *
 * @param config - The running config.
 * @throws If neither a token nor `SECURE_LOCAL_NET` is configured.
 */
export function assertAuthConfigured(config: Config): void {
  if (!config.http.token && !config.http.secureLocalNet) {
    throw new Error(
      "set RAGDOWN_TOKEN (openssl rand -hex 32), or SECURE_LOCAL_NET=true on a trusted network",
    );
  }
}

/**
 * Whether a request may reach the documents.
 *
 * @param config - The running config.
 * @param header - The request's `Authorization` header.
 * @returns true for the configured bearer token, and for anything under `SECURE_LOCAL_NET`.
 */
export function isAuthorized(config: Config, header: string | undefined): boolean {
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
