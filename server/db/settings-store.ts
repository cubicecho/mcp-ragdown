import { sql } from "drizzle-orm";
import type { ServerSettings } from "../core/server-settings.ts";
import type { HookOverrides } from "../hook/hook-settings.ts";
import { type DatabaseClient, databaseReason } from "./client.ts";
import { serverSettings } from "./schema.ts";

type Row = typeof serverSettings.$inferSelect;
/** The columns that hold a setting: all but the row's own. */
type SettingColumns = Omit<Row, "id" | "singleton" | "createdAt" | "updatedAt">;

/**
 * The settings saved from the web UI.
 *
 * @param client - The database.
 * @returns The settings, or undefined when there is no row: nothing was ever saved or imported.
 */
export async function findSavedSettings(
  client: DatabaseClient,
): Promise<ServerSettings | undefined> {
  const [row] = await client.select().from(serverSettings);
  return row && toSettings(row);
}

/**
 * Saves the settings over what was saved before.
 *
 * @param client - The database.
 * @param settings - Every saved setting. One that is left out is cleared.
 * @throws If the database does not take them.
 *
 * @remarks
 * The row stays when no setting is left in it. Why a save failed is logged, and is not in the
 * error's message.
 */
export async function saveSettings(
  client: DatabaseClient,
  settings: ServerSettings,
): Promise<void> {
  const columns = toColumns(settings);
  try {
    await client
      .insert(serverSettings)
      .values(columns)
      .onConflictDoUpdate({
        target: serverSettings.singleton,
        set: { ...columns, updatedAt: sql`now()` },
      });
  } catch (error) {
    console.error(`[db] saving the settings failed: ${databaseReason(error)}`);
    throw new Error("the settings were not saved: the database did not take them", {
      cause: error,
    });
  }
}

/**
 * Saves the settings only when there is no row yet.
 *
 * @param client - The database.
 * @param settings - Every saved setting.
 * @returns Whether they were saved.
 */
export async function insertSettings(
  client: DatabaseClient,
  settings: ServerSettings,
): Promise<boolean> {
  const inserted = await client
    .insert(serverSettings)
    .values(toColumns(settings))
    .onConflictDoNothing({ target: serverSettings.singleton })
    .returning({ id: serverSettings.id });
  return inserted.length > 0;
}

/**
 * The settings as a row's columns.
 *
 * @param settings - The saved settings.
 * @returns Every setting's column, null for one that is not saved.
 */
function toColumns(settings: ServerSettings): SettingColumns {
  return {
    embedder: settings.embedder ?? null,
    watch: settings.watch ?? null,
    rootMcp: settings.root_mcp ?? null,
    textLimit: settings.text_limit ?? null,
    maxPerDocument: settings.max_per_document ?? null,
    followLinks: settings.follow_links ?? null,
    queryLog: settings.query_log ?? null,
    lanAdvertise: settings.lan_advertise ?? null,
    publicUrl: settings.public_url ?? null,
    hookTopK: settings.hook?.top_k ?? null,
    hookMinScore: settings.hook?.min_score ?? null,
    hookMinRatio: settings.hook?.min_ratio ?? null,
    hookMaxChars: settings.hook?.max_chars ?? null,
  };
}

/**
 * The settings a row holds.
 *
 * @param row - The row.
 * @returns The settings, with no key for a null column.
 */
function toSettings(row: SettingColumns): ServerSettings {
  const hook: HookOverrides = withoutNulls({
    top_k: row.hookTopK,
    min_score: row.hookMinScore,
    min_ratio: row.hookMinRatio,
    max_chars: row.hookMaxChars,
  });
  const hasHook = Object.keys(hook).length > 0;
  return {
    ...withoutNulls({
      embedder: row.embedder,
      watch: row.watch,
      root_mcp: row.rootMcp,
      text_limit: row.textLimit,
      max_per_document: row.maxPerDocument,
      follow_links: row.followLinks,
      query_log: row.queryLog,
      lan_advertise: row.lanAdvertise,
      public_url: row.publicUrl,
    }),
    ...(hasHook ? { hook } : {}),
  };
}

/**
 * Copies an object without its empty keys.
 *
 * @typeParam T - The object's type, whose keys may hold null.
 * @param values - The object.
 * @returns The copy, with only the keys that hold something.
 */
function withoutNulls<T extends Record<string, unknown>>(
  values: T,
): { [K in keyof T]?: NonNullable<T[K]> } {
  const kept: { [K in keyof T]?: NonNullable<T[K]> } = {};
  for (const key in values) {
    const value = values[key];
    const hasValue = value !== null && value !== undefined;
    if (hasValue) {
      kept[key] = value;
    }
  }
  return kept;
}
