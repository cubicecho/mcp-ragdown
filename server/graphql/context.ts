import type { Config } from "../core/config.ts";
import type { Folders } from "../folders/folders.ts";
import { isAuthorized } from "../serving/bearer-auth.ts";
import type { ChangeSettings } from "../serving/change-settings.ts";
import type { Ragdown } from "../serving/engine.ts";

/** What every request's context is made of. */
export interface ContextDeps {
  /** The engine, once it has started. */
  ready: Promise<Ragdown>;
  /** The running config; a settings change updates it in place. */
  config: Config;
  /** Saves and applies a change to the server settings. */
  changeSettings: ChangeSettings;
  /** The folders the server serves. */
  folders: Folders;
  /** Called once a folder is made, changed or deleted. */
  onEndpointsChange: () => void;
}

/** What a resolver is given beside its arguments. */
export interface Context extends ContextDeps {
  /** Whether the request has the token, or the server asks for none. */
  isAuthorized: boolean;
}

/**
 * Builds the function that makes a request's context.
 *
 * @param deps - What every context holds.
 * @returns The function, given the request's headers. It never refuses: the permissions do.
 */
export function createContextFactory(deps: ContextDeps): (headers: Headers) => Context {
  return (headers) => ({
    ...deps,
    isAuthorized: isAuthorized(deps.config, headers.get("authorization") ?? undefined),
  });
}
