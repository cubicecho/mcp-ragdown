import type { SettingKey } from "../core/server-settings.ts";

/** The GraphQL field that carries each setting, by the key it is stored under. */
const SETTING_FIELDS = {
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
  top_k: "topK",
  min_score: "minScore",
  min_ratio: "minRatio",
  max_chars: "maxChars",
} as const satisfies Record<SettingKey, string>;

/**
 * Names a setting as a GraphQL client sends it.
 *
 * @param key - The key it is stored under.
 * @returns The GraphQL field.
 */
export const settingField = (key: SettingKey): string => SETTING_FIELDS[key];
