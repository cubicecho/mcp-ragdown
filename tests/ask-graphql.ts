/** What `/graphql` answered. */
export interface GraphQLAnswer {
  status: number;
  // biome-ignore lint/suspicious/noExplicitAny: a test asserts on whatever it selected.
  data?: any;
  errors?: { message: string; path?: string[]; extensions?: Record<string, unknown> }[];
}

/** Sends one operation to a server's `/graphql`, with a token when one is given. */
export async function askGraphQL(
  url: string,
  query: string,
  { variables, token }: { variables?: Record<string, unknown>; token?: string } = {},
): Promise<GraphQLAnswer> {
  const response = await fetch(`${url}/graphql`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    body: JSON.stringify({ query, variables }),
  });
  return { status: response.status, ...((await response.json()) as object) };
}

/** The code of an answer's first error. */
export const codeOf = (answer: GraphQLAnswer) => answer.errors?.[0]?.extensions?.code;
