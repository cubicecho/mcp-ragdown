import type { Config } from "../core/config.ts";
import { errorMessage } from "../core/errors.ts";
import { Refusal } from "../core/refusal.ts";
import { applyChanges, applySettings, type SettingsChanges } from "../core/server-settings.ts";
import type { DatabaseClient } from "../db/client.ts";
import { saveSettings } from "../db/settings-store.ts";
import { createEmbedder, UnknownEmbedderError } from "../indexing/embedder.ts";
import type { Ragdown } from "./engine.ts";

/**
 * Saves a change to the server settings and puts it into effect.
 *
 * @param rag - The engine.
 * @param changes - The change.
 * @returns Once it is in effect. A rebuild of the index carries on behind it.
 * @throws {@link Refusal} If the embedder cannot be loaded, or this process does not own the index.
 */
export type ChangeSettings = (rag: Ragdown, changes: SettingsChanges) => Promise<void>;

/**
 * Builds the function that changes the server settings, one change at a time.
 *
 * @param config - The running config, updated in place.
 * @param client - Where the settings are saved.
 * @param onChange - Told once a change is applied.
 * @returns The function.
 *
 * @remarks
 * Two embedder changes at once would each rebuild the index. `onChange` is for state outside the
 * server, such as the LAN announcements.
 */
export function createSettingsChanger(
  config: Config,
  client: DatabaseClient,
  onChange: () => void,
): ChangeSettings {
  let last: Promise<unknown> = Promise.resolve();
  return async (rag, changes) => {
    const change = last.then(() => changeSettings(rag, config, client, changes));
    last = change.catch(() => undefined);
    await change;
    onChange();
  };
}

/**
 * Saves one change and applies it.
 *
 * @param rag - The engine.
 * @param config - The running config, updated in place.
 * @param client - Where the settings are saved.
 * @param changes - The change.
 * @throws {@link Refusal} If the embedder cannot be loaded, or this process does not own the index.
 *
 * @remarks
 * The new embedder is loaded before anything is saved, so a name that cannot be loaded changes
 * nothing, and neither does a database that does not take the change.
 */
async function changeSettings(
  rag: Ragdown,
  config: Config,
  client: DatabaseClient,
  changes: SettingsChanges,
): Promise<void> {
  const saved = applyChanges(config.saved, changes);
  const embedder = saved.embedder ?? config.env.embedder;
  if (embedder !== config.embedder) {
    if (rag.role !== "primary") {
      throw new Refusal(
        409,
        "this process only reads the index: change the embedder where it is built",
      );
    }
    const loaded = await createEmbedder({ ...config, embedder }).catch((error: unknown) => {
      const isUnknown = error instanceof UnknownEmbedderError;
      throw new Refusal(400, isUnknown ? `embedder ${error.expected}` : errorMessage(error));
    });
    await saveSettings(client, saved);
    applySettings(config, saved);
    await rag.switchEmbedder(loaded);
  } else {
    await saveSettings(client, saved);
    applySettings(config, saved);
  }
  rag.setWatch();
}
