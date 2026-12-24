import type { ServerSettings, SettingKey } from "../core/server-settings.ts";
import type { HookOverrides } from "../hook/hook-settings.ts";

/** The hook's part of a `saveServerSettings` argument. */
interface HookInput {
  topK?: number | null;
  minScore?: number | null;
  minRatio?: number | null;
  maxChars?: number | null;
}

/** The argument of `saveServerSettings`. */
export interface SettingsInput {
  embedder?: string | null;
  watch?: boolean | null;
  rootMcp?: boolean | null;
  textLimit?: number | null;
  maxPerDocument?: number | null;
  followLinks?: number | null;
  queryLog?: boolean | null;
  lanAdvertise?: boolean | null;
  publicUrl?: string | null;
  hook?: HookInput | null;
}

/** The GraphQL field that carries each server setting, by the key it is stored under. */
const SERVER_FIELDS = {
  embedder: "embedder",
  watch: "watch",
  root_mcp: "rootMcp",
  text_limit: "textLimit",
  max_per_document: "maxPerDocument",
  follow_links: "followLinks",
  query_log: "queryLog",
  lan_advertise: "lanAdvertise",
  public_url: "publicUrl",
  hook: "hook",
} as const satisfies Record<keyof ServerSettings, keyof SettingsInput>;

/** The GraphQL field that carries each hook default, by the key it is stored under. */
const HOOK_FIELDS = {
  top_k: "topK",
  min_score: "minScore",
  min_ratio: "minRatio",
  max_chars: "maxChars",
} as const satisfies Record<keyof HookOverrides, keyof HookInput>;

const SETTING_FIELDS: Readonly<Record<SettingKey, string>> = { ...SERVER_FIELDS, ...HOOK_FIELDS };

/**
 * Names a setting as a GraphQL client sends it.
 *
 * @param key - The key it is stored under.
 * @returns The GraphQL field.
 */
export const settingField = (key: SettingKey): string => SETTING_FIELDS[key];

/**
 * A change under the keys the settings are stored by.
 *
 * @param changes - The mutation's argument.
 * @returns The change, for `parseChanges` to check. What was left out is undefined.
 */
export function savedKeys(changes: SettingsInput): Record<string, unknown> {
  const { hook } = changes;
  return {
    ...byStoredKey(SERVER_FIELDS, changes),
    hook: hook && byStoredKey(HOOK_FIELDS, hook),
  };
}

/**
 * Reads each stored key's value from the field that carries it.
 *
 * @typeParam F - The names of the fields.
 * @param fields - The field of each stored key.
 * @param input - The values, by field.
 * @returns The values, by stored key.
 */
function byStoredKey<F extends string>(
  fields: Readonly<Record<string, F>>,
  input: Readonly<Partial<Record<F, unknown>>>,
): Record<string, unknown> {
  return Object.fromEntries(Object.entries(fields).map(([key, field]) => [key, input[field]]));
}
