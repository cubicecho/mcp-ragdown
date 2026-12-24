import { graphql } from "@/__generated__";
import type {
  ServerSettingsChanges,
  SettingsFieldsFragment,
  StatusQuery,
} from "@/__generated__/graphql";
import { execute } from "@/lib/graphql";

const StatusDocument = graphql(`
  query Status {
    status {
      name
      version
      ready
      authRequired
      index {
        docsDir
        role
        embedder
        readOnly
        files
        chunks
        syncing
        lastSync {
          at
          added
          updated
          removed
        }
      }
    }
  }
`);

graphql(`
  fragment SettingsFields on EffectiveServerSettings {
    embedder
    watch
    rootMcp
    textLimit
    maxPerDocument
    followLinks
    queryLog
    lanAdvertise
    publicUrl
    hook {
      topK
      minScore
      minRatio
      maxChars
      unrelatedScore
    }
    saved {
      embedder
      watch
      rootMcp
      textLimit
      maxPerDocument
      followLinks
      queryLog
      lanAdvertise
      publicUrl
      hook {
        topK
        minScore
        minRatio
        maxChars
      }
    }
    env {
      embedder
      watch
      rootMcp
      textLimit
      maxPerDocument
      followLinks
      queryLog
      lanAdvertise
      publicUrl
      hook {
        topK
        minScore
        minRatio
        maxChars
      }
    }
    embedders {
      name
      minScore
      unrelatedScore
    }
  }
`);

const SettingsDocument = graphql(`
  query Settings {
    effectiveServerSettings {
      ...SettingsFields
    }
  }
`);

const SaveSettingsDocument = graphql(`
  mutation SaveSettings($changes: ServerSettingsChanges!) {
    saveServerSettings(changes: $changes) {
      ...SettingsFields
    }
  }
`);

/** What the server says of itself without a token, and before the model has loaded. */
export type Status = StatusQuery["status"];

/** The server-wide settings in effect, what is saved, and what the environment says. */
export type Settings = SettingsFieldsFragment;

export type { ServerSettingsChanges };

/**
 * Reads the status, which needs no token.
 *
 * @returns The status.
 */
export const getStatus = async () => (await execute(StatusDocument)).status;

/**
 * Reads the server-wide settings.
 *
 * @returns The settings.
 */
export const getSettings = async () => (await execute(SettingsDocument)).effectiveServerSettings;

/**
 * Saves server-wide settings.
 *
 * @param changes - What to change; `null` gives a value back to its variable.
 * @returns The settings after the change.
 *
 * @remarks
 * They apply at once, and a new embedder rebuilds the index.
 */
export const saveSettings = async (changes: ServerSettingsChanges) =>
  (await execute(SaveSettingsDocument, { changes })).saveServerSettings;
