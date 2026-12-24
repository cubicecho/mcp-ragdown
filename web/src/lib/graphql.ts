import type { TypedDocumentString } from "@/__generated__/graphql";
import { getToken, requireAuth } from "@/lib/auth";

/** What the server says went wrong, in `extensions.code`. Only the codes this app acts on. */
const ErrorCode = {
  Conflict: "CONFLICT",
  Unauthenticated: "UNAUTHENTICATED",
  Internal: "INTERNAL_SERVER_ERROR",
} as const;

/** What the server says a conflict is over, in `extensions.reason`. */
export const ConflictReason = {
  /** The document is no longer the version an edit was made to. */
  Changed: "changed",
  /** Something is already at the path. */
  Exists: "exists",
} as const;

interface GraphQLAnswer<Result> {
  data?: Result | null;
  errors?: { message: string; extensions?: { code?: string; reason?: string } }[];
}

/** The server's answer when it did not do what an operation asked. */
export class GraphQLRequestError extends Error {
  /** The error's `extensions.code`; undefined when it had none, or the answer was not GraphQL. */
  readonly code: string | undefined;

  /** The error's `extensions.reason`; undefined when the code says enough. */
  readonly reason: string | undefined;

  constructor(message: string, { code, reason }: { code?: string; reason?: string } = {}) {
    super(message);
    this.name = "GraphQLRequestError";
    this.code = code;
    this.reason = reason;
  }

  /** Whether the server refused, so asking again gets the same answer. */
  get isRefusal(): boolean {
    return this.code !== undefined && this.code !== ErrorCode.Internal;
  }
}

/**
 * Whether the server refused a write over what is on disk.
 *
 * @param error - What a request failed with.
 * @param reason - One of `ConflictReason`.
 * @returns true for a conflict over that, and no other error.
 */
export const isConflict = (
  error: unknown,
  reason: (typeof ConflictReason)[keyof typeof ConflictReason],
): error is GraphQLRequestError =>
  error instanceof GraphQLRequestError &&
  error.code === ErrorCode.Conflict &&
  error.reason === reason;

/**
 * Runs one operation, with the token.
 *
 * @typeParam Result - What it selects.
 * @typeParam Variables - What it takes.
 * @param document - The operation.
 * @param variables - Its variables, when it takes any.
 * @returns What it selected.
 * @throws {@link GraphQLRequestError} If the server answers with an error, or not with GraphQL.
 *
 * @remarks
 * The token form opens when the server asks for a token.
 */
export async function execute<Result, Variables>(
  document: TypedDocumentString<Result, Variables>,
  ...[variables]: Variables extends Record<string, never> ? [] : [Variables]
): Promise<Result> {
  const token = getToken();
  const response = await fetch("/graphql", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    body: JSON.stringify({ query: document.toString(), variables }),
  });
  const answer = (await response.json().catch(() => ({}))) as GraphQLAnswer<Result>;
  const error = answer.errors?.[0];
  if (error?.extensions?.code === ErrorCode.Unauthenticated) {
    requireAuth();
  }
  if (error || !answer.data) {
    throw new GraphQLRequestError(
      error?.message ?? `${response.status} ${response.statusText}`,
      error?.extensions,
    );
  }
  return answer.data;
}
