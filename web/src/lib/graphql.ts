import type { TypedDocumentString } from "@/__generated__/graphql";
import { getToken, requireAuth } from "@/lib/auth";

/** What the server says went wrong, in `extensions.code`. Only the codes this app acts on. */
const ErrorCode = {
  Unauthenticated: "UNAUTHENTICATED",
  Internal: "INTERNAL_SERVER_ERROR",
} as const;

interface GraphQLAnswer<Result> {
  data?: Result | null;
  errors?: { message: string; extensions?: { code?: string } }[];
}

/** The server's answer when it did not do what an operation asked. */
export class GraphQLRequestError extends Error {
  /** The error's `extensions.code`; undefined when it had none, or the answer was not GraphQL. */
  readonly code: string | undefined;

  constructor(message: string, code?: string) {
    super(message);
    this.name = "GraphQLRequestError";
    this.code = code;
  }

  /** Whether the server refused, so asking again gets the same answer. */
  get isRefusal(): boolean {
    return this.code !== undefined && this.code !== ErrorCode.Internal;
  }
}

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
      error?.extensions?.code,
    );
  }
  return answer.data;
}
