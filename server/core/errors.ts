import { isRecord } from "./json.ts";

/** The text of something caught, whether or not it is an `Error`. */
export const errorMessage = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

/** Whether something caught is an error with this `code`, as Node's system errors carry one. */
export function hasCode(error: unknown, code: string): boolean {
  return isRecord(error) && error.code === code;
}

/**
 * Whether something caught is an error that says what caused it.
 *
 * @param error - What was caught.
 * @returns True when it is an `Error` with a `cause`.
 */
export function isErrorWithCause(error: unknown): error is Error & { cause: unknown } {
  return error instanceof Error && error.cause !== undefined;
}
