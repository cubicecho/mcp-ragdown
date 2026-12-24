/** True for what `JSON.parse` gives for a JSON object: not null, not an array, not a scalar. */
export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Whether a value nobody has checked, read from JSON, is exactly `true`.
 *
 * @param value - The value.
 * @returns false for the text "true", and for anything else that is only truthy.
 */
export function isTrue(value: unknown): boolean {
  return typeof value === "boolean" && value;
}
