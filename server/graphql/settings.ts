import { extendSchema, type GraphQLSchema, parse } from "graphql";
import type { Config } from "../core/config.ts";
import { parseChanges } from "../core/server-settings.ts";
import { LOCAL_EMBEDDERS, scoreScale } from "../indexing/embedder.ts";
import { assertWritable } from "../serving/http-io.ts";
import type { Context } from "./context.ts";
import { withRefusals } from "./errors.ts";
import { fieldOf } from "./field-of.ts";
import { settingField } from "./setting-fields.ts";

const SETTINGS_SDL = parse(`
  "What ragdown_context injects before a prompt, when neither the call nor the folder says."
  type EffectiveHookSettings {
    "Sections per prompt."
    topK: Float!
    "The least similarity a section must have, a cosine on the embedder's own scale."
    minScore: Float!
    "The least share of the best hit's similarity, 0 to 1. 0 turns it off."
    minRatio: Float!
    "Characters per prompt."
    maxChars: Float!
    "The most an unrelated prompt scores on this embedder. Null for one nobody measured."
    unrelatedScore: Float
  }

  "The hook defaults that are saved. A null one is not."
  type SavedHookSettings {
    topK: Float
    minScore: Float
    minRatio: Float
    maxChars: Float
  }

  "The hook defaults the environment gives."
  type EnvironmentHookSettings {
    topK: Float!
    "Null when the embedder's own floor applies."
    minScore: Float
    minRatio: Float!
    maxChars: Float!
  }

  "The settings saved in the web UI, each winning over its environment variable. A null one is not saved."
  type SavedServerSettings {
    embedder: String
    watch: Boolean
    rootMcp: Boolean
    textLimit: Float
    maxPerDocument: Float
    followLinks: Float
    queryLog: Boolean
    lanAdvertise: Boolean
    publicUrl: String
    hook: SavedHookSettings!
  }

  "What applies to a setting nothing is saved for."
  type EnvironmentServerSettings {
    embedder: String!
    watch: Boolean!
    rootMcp: Boolean!
    textLimit: Float!
    maxPerDocument: Float!
    followLinks: Float!
    queryLog: Boolean!
    lanAdvertise: Boolean!
    publicUrl: String
    hook: EnvironmentHookSettings!
  }

  "An embedder the server can be set to."
  type EmbedderOption {
    "Its name, as the setting takes it."
    name: String!
    "The minimum score that goes with it. Null for one nobody measured."
    minScore: Float
    "The most an unrelated prompt scores on it. Null for one nobody measured."
    unrelatedScore: Float
  }

  "The server settings in effect, and the two layers under them."
  type EffectiveServerSettings {
    "The embedder's name, as the setting takes it."
    embedder: String!
    "Whether a change to a document is indexed as it happens."
    watch: Boolean!
    "Whether /mcp serves every folder with MCP on."
    rootMcp: Boolean!
    "Characters per hit."
    textLimit: Float!
    "The most sections of one document a search returns. 0 is no cap."
    maxPerDocument: Float!
    "How many of a search's best hits bring in the documents their sections link. 0 is none."
    followLinks: Float!
    "Whether searches and reads are logged in the server's database."
    queryLog: Boolean!
    "Whether the MCP endpoints are announced on the local network over mDNS."
    lanAdvertise: Boolean!
    "Where a browser reaches the web UI."
    publicUrl: String
    hook: EffectiveHookSettings!
    saved: SavedServerSettings!
    env: EnvironmentServerSettings!
    "The embedders to choose from: the built-in ones, and those in use."
    embedders: [EmbedderOption!]!
  }

  "A change to the saved hook defaults. One left out is kept, and a null one goes back to its environment variable."
  input HookSettingsChanges {
    topK: Float
    minScore: Float
    minRatio: Float
    maxChars: Float
  }

  "A change to the saved settings. One left out is kept, and a null one, hook aside, goes back to its environment variable."
  input ServerSettingsChanges {
    embedder: String
    watch: Boolean
    rootMcp: Boolean
    textLimit: Float
    maxPerDocument: Float
    followLinks: Float
    queryLog: Boolean
    lanAdvertise: Boolean
    publicUrl: String
    "The hook defaults to change. It cannot be null itself: a null value inside it goes back to its variable."
    hook: HookSettingsChanges
  }

  extend type Query {
    "The server settings in effect. serverSettings lists the saved row they come from."
    effectiveServerSettings: EffectiveServerSettings!
  }

  extend type Mutation {
    "Saves server settings and applies them at once. A new embedder is loaded first, then the index is rebuilt with it."
    saveServerSettings(changes: ServerSettingsChanges!): EffectiveServerSettings!
  }
`);

/** The hook's part of a `saveServerSettings` argument. */
interface HookInput {
  topK?: number | null;
  minScore?: number | null;
  minRatio?: number | null;
  maxChars?: number | null;
}

/** The argument of `saveServerSettings`. */
interface SettingsInput {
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

/**
 * Adds the `effectiveServerSettings` query and the `saveServerSettings` mutation.
 *
 * @param schema - The schema so far.
 * @returns The schema with them.
 */
export function applySettingsExtension(schema: GraphQLSchema): GraphQLSchema {
  const extended = extendSchema(schema, SETTINGS_SDL);
  fieldOf(extended, "Query", "effectiveServerSettings").resolve = (_parent, _args, context) =>
    effectiveSettings((context as Context).config);
  fieldOf(extended, "Mutation", "saveServerSettings").resolve = withRefusals(
    async (_parent, args, context) => {
      const { changes } = args as { changes: SettingsInput };
      const { ready, config, changeSettings } = context as Context;
      assertWritable(config);
      const parsed = parseChanges(savedKeys(changes), settingField);
      await changeSettings(await ready, parsed);
      return effectiveSettings(config);
    },
  );
  return extended;
}

/**
 * The settings in effect, with what is saved and what the environment says.
 *
 * @param config - The running config.
 * @returns The settings. The token, the embedding key and the database's address are not among them.
 */
function effectiveSettings(config: Config) {
  const { saved, env } = config;
  const embedders = new Set([...LOCAL_EMBEDDERS, config.embedder, env.embedder]);
  return {
    embedder: config.embedder,
    watch: config.watch,
    rootMcp: config.rootMcp,
    textLimit: config.textLimit,
    maxPerDocument: config.maxPerDocument,
    followLinks: config.followLinks,
    queryLog: config.queryLog,
    lanAdvertise: config.lanAdvertise,
    publicUrl: config.publicUrl,
    hook: { ...config.hook, unrelatedScore: scoreScale(config.embedder)?.unrelated },
    saved: {
      embedder: saved.embedder,
      watch: saved.watch,
      rootMcp: saved.root_mcp,
      textLimit: saved.text_limit,
      maxPerDocument: saved.max_per_document,
      followLinks: saved.follow_links,
      queryLog: saved.query_log,
      lanAdvertise: saved.lan_advertise,
      publicUrl: saved.public_url,
      hook: {
        topK: saved.hook?.top_k,
        minScore: saved.hook?.min_score,
        minRatio: saved.hook?.min_ratio,
        maxChars: saved.hook?.max_chars,
      },
    },
    env,
    embedders: [...embedders].map((name) => ({
      name,
      minScore: scoreScale(name)?.minScore,
      unrelatedScore: scoreScale(name)?.unrelated,
    })),
  };
}

/**
 * A change under the names the settings are saved by.
 *
 * @param changes - The mutation's argument.
 * @returns The change, for `parseChanges` to check. What was left out is undefined.
 */
function savedKeys({ hook, ...changes }: SettingsInput): Record<string, unknown> {
  return {
    embedder: changes.embedder,
    watch: changes.watch,
    root_mcp: changes.rootMcp,
    text_limit: changes.textLimit,
    max_per_document: changes.maxPerDocument,
    follow_links: changes.followLinks,
    query_log: changes.queryLog,
    lan_advertise: changes.lanAdvertise,
    public_url: changes.publicUrl,
    hook: hook && {
      top_k: hook.topK,
      min_score: hook.minScore,
      min_ratio: hook.minRatio,
      max_chars: hook.maxChars,
    },
  };
}
