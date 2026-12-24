import type { ServerSettingsChanges, Settings } from "@/lib/server-api";

/** The settings a form shows as a switch, or a choice: each always has a value. */
const CHOICE_KEYS = ["embedder", "watch", "rootMcp", "queryLog", "lanAdvertise"] as const;

/** The settings a form shows as a number, which is left empty when none is saved. */
const NUMBER_KEYS = ["textLimit", "maxPerDocument", "followLinks"] as const;

/** The same, of the hook's defaults. */
const HOOK_KEYS = ["topK", "minScore", "minRatio", "maxChars"] as const;

/**
 * The server settings as their form holds them. A number left empty is `null`, and the address left
 * empty is `""`, each of which is whatever the environment says.
 */
export type SettingsForm = Pick<Settings, (typeof CHOICE_KEYS)[number]> & {
  [K in (typeof NUMBER_KEYS)[number] | (typeof HOOK_KEYS)[number]]: number | null;
} & { publicUrl: string };

/**
 * Fills the form from the server's settings.
 *
 * @param settings - The server's settings.
 * @returns The form's values.
 */
export const settingsForm = ({ saved, ...settings }: Settings): SettingsForm => ({
  embedder: settings.embedder,
  watch: settings.watch,
  rootMcp: settings.rootMcp,
  queryLog: settings.queryLog,
  lanAdvertise: settings.lanAdvertise,
  textLimit: saved.textLimit,
  maxPerDocument: saved.maxPerDocument,
  followLinks: saved.followLinks,
  publicUrl: saved.publicUrl ?? "",
  ...saved.hook,
});

/**
 * What a save sends: only what differs from what is saved.
 *
 * @param settings - The server's settings.
 * @param values - The form's values.
 * @returns The changes; empty when there are none.
 *
 * @remarks
 * An embedder or a switch put back to what the environment says is sent as `null`, so nothing is
 * saved for it.
 */
export function settingsChanges(settings: Settings, values: SettingsForm): ServerSettingsChanges {
  const { saved, env } = settings;
  const publicUrl = values.publicUrl.trim();
  const hook = HOOK_KEYS.filter((key) => values[key] !== saved.hook[key]);
  return {
    ...Object.fromEntries(
      CHOICE_KEYS.filter((key) => values[key] !== settings[key]).map((key) => [
        key,
        values[key] === env[key] ? null : values[key],
      ]),
    ),
    ...Object.fromEntries(
      NUMBER_KEYS.filter((key) => values[key] !== saved[key]).map((key) => [key, values[key]]),
    ),
    ...(publicUrl !== (saved.publicUrl ?? "") ? { publicUrl: publicUrl || null } : {}),
    ...(hook.length > 0 ? { hook: Object.fromEntries(hook.map((key) => [key, values[key]])) } : {}),
  };
}

/**
 * Finds an embedder among those the server offers.
 *
 * @param settings - The server's settings.
 * @param name - The embedder's name.
 * @returns The embedder, or undefined when the server does not offer it.
 */
export const embedderOption = ({ embedders }: Settings, name: string) =>
  embedders.find((embedder) => embedder.name === name);

/**
 * The floor a prompt must reach when none is saved.
 *
 * @param settings - The server's settings.
 * @param embedder - The embedder the form has chosen.
 * @returns The similarity, from 0 to 1.
 */
export const defaultMinScore = (settings: Settings, embedder: string) =>
  settings.env.hook.minScore ??
  embedderOption(settings, embedder)?.minScore ??
  settings.hook.minScore;
