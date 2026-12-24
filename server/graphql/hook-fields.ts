import type { HookChanges, HookOverrides } from "../hook/hook-settings.ts";

/** The `HookSettingsChanges` argument, as a client sends it. */
export interface HookInput {
  topK?: number | null;
  minScore?: number | null;
  minRatio?: number | null;
  maxChars?: number | null;
}

/** The fields of `SavedHookSettings`. One that is not saved is undefined. */
export interface HookFields {
  topK: number | undefined;
  minScore: number | undefined;
  minRatio: number | undefined;
  maxChars: number | undefined;
}

/**
 * Saved hook defaults as the fields of `SavedHookSettings`.
 *
 * @param [hook] - What is saved.
 * @returns The fields.
 */
export function hookFields(hook: HookOverrides = {}): HookFields {
  return {
    topK: hook.top_k,
    minScore: hook.min_score,
    minRatio: hook.min_ratio,
    maxChars: hook.max_chars,
  };
}

/**
 * A change to hook defaults under the names they are saved by.
 *
 * @param hook - The change.
 * @returns The change, for `parseHookChanges` to check. What was left out is undefined.
 */
export function savedHookKeys(hook: HookInput): HookChanges {
  return {
    top_k: hook.topK,
    min_score: hook.minScore,
    min_ratio: hook.minRatio,
    max_chars: hook.maxChars,
  };
}
