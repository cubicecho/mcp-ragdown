import {
  embedderMinScore,
  type HookChanges,
  type HookOverrides,
  mergeHookChanges,
  parseHookChanges,
  resolveHook,
  type SettingName,
  storedKey,
} from "../hook/hook-settings.ts";
import { type Config, parsePublicUrl } from "./config.ts";
import { errorMessage } from "./errors.ts";
import { isRecord } from "./json.ts";
import { Refusal } from "./refusal.ts";

/**
 * Where versions before the database kept the settings saved from the web UI, in the docs dir. Read
 * once, by `importSettingsFile`.
 */
export const SERVER_SETTINGS_FILE = ".ragdown-server.json";

/** The settings saved from the web UI: only the values set there. Each wins over its variable. */
export interface ServerSettings {
  embedder?: string;
  watch?: boolean;
  root_mcp?: boolean;
  text_limit?: number;
  max_per_document?: number;
  follow_links?: number;
  query_log?: boolean;
  lan_advertise?: boolean;
  public_url?: string;
  hook?: HookOverrides;
}

/** The stored key of any setting, those of `hook` included. */
export type SettingKey = keyof ServerSettings | keyof HookOverrides;

/** A change to the saved settings: a `null` takes the value away, so the variable applies again. */
export interface SettingsChanges {
  embedder?: string | null;
  watch?: boolean | null;
  root_mcp?: boolean | null;
  text_limit?: number | null;
  max_per_document?: number | null;
  follow_links?: number | null;
  query_log?: boolean | null;
  lan_advertise?: boolean | null;
  public_url?: string | null;
  hook?: HookChanges;
}

const invalid = (message: string) => new Refusal(400, message);

const isCount = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0;

/**
 * The settings a file of them holds, checked value by value.
 *
 * @param raw - The file's JSON.
 * @param onInvalid - Told why a value is skipped, once for each.
 * @returns The valid ones.
 */
export function parseSavedSettings(
  raw: Record<string, unknown>,
  onInvalid: (reason: string) => void,
): ServerSettings {
  let settings: ServerSettings = {};
  for (const change of singleChanges(raw)) {
    try {
      settings = applyChanges(settings, parseChanges(change));
    } catch (error) {
      onInvalid(errorMessage(error));
    }
  }
  return settings;
}

/**
 * Splits a file of settings into changes of one value each.
 *
 * @param raw - The file's JSON.
 * @returns One change for each value, those of `hook` included.
 */
function singleChanges(raw: Record<string, unknown>): Record<string, unknown>[] {
  return Object.entries(raw).flatMap(([key, value]) => {
    const isHook = key === "hook" && isRecord(value);
    return isHook
      ? Object.entries(value).map(([hookKey, hookValue]) => ({ hook: { [hookKey]: hookValue } }))
      : [{ [key]: value }];
  });
}

/**
 * Counts the saved values.
 *
 * @param settings - The saved settings.
 * @returns How many there are, those of `hook` included.
 */
export function countSettings({ hook = {}, ...others }: ServerSettings): number {
  return Object.keys(others).length + Object.keys(hook).length;
}

/**
 * Check a request body value by value.
 *
 * @param body - The change, under the settings' stored keys.
 * @param [nameOf] - What a refusal calls a setting.
 * @returns The change.
 * @throws with `status: 400` naming the first value that cannot be what its key holds.
 */
export function parseChanges(
  body: Record<string, unknown> | undefined,
  nameOf: SettingName<SettingKey> = storedKey,
): SettingsChanges {
  const out: SettingsChanges = {};
  if (body?.embedder !== undefined && body.embedder !== null) {
    if (typeof body.embedder !== "string" || !body.embedder.trim()) {
      throw invalid(`${nameOf("embedder")} must be the name of an embedder`);
    }
    out.embedder = body.embedder.trim();
  } else if (body?.embedder === null) {
    out.embedder = null;
  }
  if (body?.watch !== undefined) {
    if (body.watch !== null && typeof body.watch !== "boolean") {
      throw invalid(`${nameOf("watch")} must be true or false`);
    }
    out.watch = body.watch;
  }
  if (body?.root_mcp !== undefined) {
    if (body.root_mcp !== null && typeof body.root_mcp !== "boolean") {
      throw invalid(`${nameOf("root_mcp")} must be true or false`);
    }
    out.root_mcp = body.root_mcp;
  }
  if (body?.text_limit !== undefined) {
    if (body.text_limit !== null && !isCount(body.text_limit)) {
      throw invalid(`${nameOf("text_limit")} must be a non-negative integer`);
    }
    out.text_limit = body.text_limit;
  }
  if (body?.max_per_document !== undefined) {
    if (body.max_per_document !== null && !isCount(body.max_per_document)) {
      throw invalid(`${nameOf("max_per_document")} must be a non-negative integer`);
    }
    out.max_per_document = body.max_per_document;
  }
  if (body?.follow_links !== undefined) {
    if (body.follow_links !== null && !isCount(body.follow_links)) {
      throw invalid(`${nameOf("follow_links")} must be a non-negative integer`);
    }
    out.follow_links = body.follow_links;
  }
  if (body?.query_log !== undefined) {
    if (body.query_log !== null && typeof body.query_log !== "boolean") {
      throw invalid(`${nameOf("query_log")} must be true or false`);
    }
    out.query_log = body.query_log;
  }
  const lanAdvertise = body?.lan_advertise;
  if (lanAdvertise !== undefined) {
    const isBooleanOrNull = lanAdvertise === null || typeof lanAdvertise === "boolean";
    if (isBooleanOrNull === false) {
      throw invalid(`${nameOf("lan_advertise")} must be true or false`);
    }
    out.lan_advertise = lanAdvertise;
  }
  if (body?.public_url !== undefined) {
    // An empty field in the form is no address, which is the variable's again.
    if (body.public_url === null || body.public_url === "") {
      out.public_url = null;
    } else {
      const url = typeof body.public_url === "string" ? parsePublicUrl(body.public_url) : undefined;
      if (url === undefined) {
        throw invalid(`${nameOf("public_url")} must be an http or https URL`);
      }
      out.public_url = url;
    }
  }
  if (body?.hook !== undefined) {
    out.hook = parseHookChanges(body.hook, nameOf);
  }
  return out;
}

/** The saved settings after `changes`: a key the change does not name is kept, a `null` is dropped. */
export function applyChanges(saved: ServerSettings, changes: SettingsChanges): ServerSettings {
  const out: ServerSettings = { ...saved };
  if (changes.embedder === null) {
    delete out.embedder;
  } else if (changes.embedder !== undefined) {
    out.embedder = changes.embedder;
  }
  if (changes.watch === null) {
    delete out.watch;
  } else if (changes.watch !== undefined) {
    out.watch = changes.watch;
  }
  if (changes.root_mcp === null) {
    delete out.root_mcp;
  } else if (changes.root_mcp !== undefined) {
    out.root_mcp = changes.root_mcp;
  }
  if (changes.text_limit === null) {
    delete out.text_limit;
  } else if (changes.text_limit !== undefined) {
    out.text_limit = changes.text_limit;
  }
  if (changes.max_per_document === null) {
    delete out.max_per_document;
  } else if (changes.max_per_document !== undefined) {
    out.max_per_document = changes.max_per_document;
  }
  if (changes.follow_links === null) {
    delete out.follow_links;
  } else if (changes.follow_links !== undefined) {
    out.follow_links = changes.follow_links;
  }
  if (changes.query_log === null) {
    delete out.query_log;
  } else if (changes.query_log !== undefined) {
    out.query_log = changes.query_log;
  }
  if (changes.lan_advertise === null) {
    delete out.lan_advertise;
  } else if (changes.lan_advertise !== undefined) {
    out.lan_advertise = changes.lan_advertise;
  }
  if (changes.public_url === null) {
    delete out.public_url;
  } else if (changes.public_url !== undefined) {
    out.public_url = changes.public_url;
  }
  if (changes.hook) {
    const hook = mergeHookChanges(saved.hook ?? {}, changes.hook);
    if (Object.keys(hook).length > 0) {
      out.hook = hook;
    } else {
      delete out.hook;
    }
  }
  return out;
}

/**
 * Lay the saved settings over what the environment said, in place: the routes and tools read
 * `config` on each call, so a change is in effect as soon as this returns. The embedder and the
 * watcher also have state of their own, which the engine changes (`switchEmbedder`, `setWatch`),
 * and so does the LAN advertisement, which `serve` syncs after a change.
 */
export function applySettings(config: Config, saved: ServerSettings): void {
  const env = config.env;
  config.saved = saved;
  config.embedder = saved.embedder ?? env.embedder;
  config.watch = saved.watch ?? env.watch;
  config.rootMcp = saved.root_mcp ?? env.rootMcp;
  config.textLimit = saved.text_limit ?? env.textLimit;
  config.maxPerDocument = saved.max_per_document ?? env.maxPerDocument;
  config.followLinks = saved.follow_links ?? env.followLinks;
  config.queryLog = saved.query_log ?? env.queryLog;
  config.lanAdvertise = saved.lan_advertise ?? env.lanAdvertise;
  config.publicUrl = saved.public_url ?? env.publicUrl;
  config.hook = resolveHook({}, saved.hook ?? {}, {
    ...env.hook,
    // Unset everywhere, the floor is the embedder's own, so it moves when the embedder does.
    minScore: env.hook.minScore ?? embedderMinScore(config.embedder),
  });
}
