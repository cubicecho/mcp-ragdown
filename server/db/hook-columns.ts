import type { HookOverrides } from "../hook/hook-settings.ts";

/** The hook defaults as a row's columns, null for one that is not saved. */
export interface HookColumns {
  hookTopK: number | null;
  hookMinScore: number | null;
  hookMinRatio: number | null;
  hookMaxChars: number | null;
}

/**
 * Hook defaults as a row's columns.
 *
 * @param hook - The saved defaults.
 * @returns Every column, null for a default that is not saved.
 */
export function toHookColumns(hook: HookOverrides): HookColumns {
  return {
    hookTopK: hook.top_k ?? null,
    hookMinScore: hook.min_score ?? null,
    hookMinRatio: hook.min_ratio ?? null,
    hookMaxChars: hook.max_chars ?? null,
  };
}

/**
 * The hook defaults a row holds.
 *
 * @param row - The row.
 * @returns The defaults, with no key for a null column.
 */
export function toHook(row: HookColumns): HookOverrides {
  return withoutNulls({
    top_k: row.hookTopK,
    min_score: row.hookMinScore,
    min_ratio: row.hookMinRatio,
    max_chars: row.hookMaxChars,
  });
}

/**
 * Copies an object without its empty keys.
 *
 * @typeParam T - The object's type, whose keys may hold null.
 * @param values - The object.
 * @returns The copy, with only the keys that hold something.
 */
export function withoutNulls<T extends Record<string, unknown>>(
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
