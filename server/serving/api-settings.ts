import type { Config } from "../core/config.ts";
import { errorMessage } from "../core/errors.ts";
import { Refusal } from "../core/refusal.ts";
import {
  applyChanges,
  applySettings,
  parseChanges,
  type SettingsChanges,
} from "../core/server-settings.ts";
import type { Database } from "../db/client.ts";
import { saveSettings } from "../db/settings-store.ts";
import { createEmbedder, LOCAL_EMBEDDERS, scoreScale } from "../indexing/embedder.ts";
import type { Ragdown } from "./engine.ts";
import { type ApiRequest, allow, assertWritable, json, readJsonObject } from "./http-io.ts";

/**
 * The settings the web UI shows, read from the environment at start. Served unauthenticated with
 * the status, so only tuning numbers belong here: never the token, a key, or an endpoint URL. The
 * public URL is the one address that is: it is this server's own, which whoever reads this has
 * already reached.
 */
export function publicSettings(config: Config) {
  return {
    embedder: config.embedder,
    watch: config.watch,
    root_mcp: config.rootMcp,
    text_limit: config.textLimit,
    max_per_document: config.maxPerDocument,
    follow_links: config.followLinks,
    query_log: config.queryLog,
    lan_advertise: config.lanAdvertise,
    public_url: config.publicUrl,
    hook: {
      top_k: config.hook.topK,
      min_score: config.hook.minScore,
      min_ratio: config.hook.minRatio,
      max_chars: config.hook.maxChars,
      // What an unrelated prompt scores on this embedder, so the UI can say a floor is too low.
      unrelated_score: scoreScale(config.embedder)?.unrelated ?? null,
    },
    // The two layers under the values above: what the UI saved, and what applies without it.
    saved: config.saved,
    env: {
      embedder: config.env.embedder,
      watch: config.env.watch,
      root_mcp: config.env.rootMcp,
      text_limit: config.env.textLimit,
      max_per_document: config.env.maxPerDocument,
      follow_links: config.env.followLinks,
      query_log: config.env.queryLog,
      lan_advertise: config.env.lanAdvertise,
      public_url: config.env.publicUrl,
      hook: {
        top_k: config.env.hook.topK,
        min_score: config.env.hook.minScore,
        min_ratio: config.env.hook.minRatio,
        max_chars: config.env.hook.maxChars,
      },
    },
    // The embedders a form can offer, each with the floor that goes with it.
    embedders: Object.fromEntries(
      [...new Set([...LOCAL_EMBEDDERS, config.embedder, config.env.embedder])].map((name) => [
        name,
        {
          min_score: scoreScale(name)?.minScore ?? null,
          unrelated_score: scoreScale(name)?.unrelated ?? null,
        },
      ]),
    ),
  };
}

/** One settings change at a time: two embedder changes at once would each rebuild the index. */
let settingsChange: Promise<unknown> = Promise.resolve();

/**
 * Saves a change to the server settings and puts it into effect.
 *
 * @param rag - The engine.
 * @param config - The running config, updated in place.
 * @param database - Where the settings are saved.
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
  database: Database,
  changes: SettingsChanges,
) {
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
      throw new Refusal(400, errorMessage(error));
    });
    await saveSettings(database.client, saved);
    applySettings(config, saved);
    await rag.switchEmbedder(loaded);
  } else {
    await saveSettings(database.client, saved);
    applySettings(config, saved);
  }
  rag.setWatch();
}

/**
 * `PATCH /api/settings`: save the server settings and answer with what now applies.
 *
 * @param request - The authorized request.
 * @param database - Where the settings are saved.
 * @param onChange - Told once a change is applied, for state outside the server (the LAN advert).
 */
export async function handleSettings(
  request: ApiRequest,
  database: Database,
  onChange: () => void,
): Promise<void> {
  const { rag, config, req, res } = request;
  allow(request, "PATCH");
  assertWritable(config);
  const changes = parseChanges(await readJsonObject(req));
  const change = settingsChange.then(() => changeSettings(rag, config, database, changes));
  settingsChange = change.catch(() => undefined);
  await change;
  onChange();
  json(res, 200, { settings: publicSettings(config) });
}
