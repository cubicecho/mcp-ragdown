/** The words a client branches on where the status alone does not say enough. */
export const RefusalReason = {
  /** The document is no longer the version an edit was made to. */
  Changed: "changed",
  /** Something is already at the path. */
  Exists: "exists",
} as const;

/** One of `RefusalReason`. */
export type RefusalReason = (typeof RefusalReason)[keyof typeof RefusalReason];

/**
 * A request that was understood and is refused: a bad path, a missing document, a name already
 * taken. The HTTP server answers with `status`; an MCP tool reports the message as its error.
 */
export class Refusal extends Error {
  /** The HTTP status that says why: 400, 403, 404, 405, 409, 413 or 415. */
  readonly status: number;
  /** Why, for a client to branch on; undefined where the status says enough. */
  readonly code: RefusalReason | undefined;

  constructor(status: number, message: string, code?: RefusalReason) {
    super(message);
    this.status = status;
    this.code = code;
  }
}
