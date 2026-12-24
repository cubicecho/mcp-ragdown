import type { IncomingMessage, ServerResponse } from "node:http";
import {
  graphqlLogger,
  type OperationLimitSettings,
  REQUEST_ID,
  useIntrospectionGate,
  useOperationLimits,
} from "@cubicecho/server-kit/graphql";
import { createYoga } from "graphql-yoga";
import { defaults } from "../core/defaults.ts";
import { Refusal } from "../core/refusal.ts";
import { HttpStatus } from "../core/vocabulary.ts";
import type { DatabaseClient } from "../db/client.ts";
import { isAuthorized } from "../serving/bearer-auth.ts";
import { json, readJson } from "../serving/http-io.ts";
import { type Context, type ContextDeps, createContextFactory } from "./context.ts";
import { refusalError, useInputErrorCode } from "./errors.ts";
import { createSchema } from "./schema.ts";

/** Where the API is served. */
export const GRAPHQL_PATH = "/graphql";

const JSON_TYPE = "application/json";

/** What the GraphQL API is built on. */
export interface GraphQLDeps extends ContextDeps {
  /** The database the generated fields read. */
  client: DatabaseClient;
}

/**
 * Builds the handler of every method at `/graphql`.
 *
 * @param deps - What the API is built on.
 * @param [limits] - Bounds on one operation, over the kit's.
 * @returns The handler.
 *
 * @remarks
 * Only a JSON `POST` is served. A browser sends one to another origin only after a preflight, which
 * gets no CORS headers here, so a web page elsewhere cannot call the API of a server that asks for no
 * token.
 */
export function createGraphQLHandler(
  deps: GraphQLDeps,
  limits: Partial<OperationLimitSettings> = {},
): (req: IncomingMessage & { body?: unknown }, res: ServerResponse) => Promise<void> {
  const { client, ...contextDeps } = deps;
  const { config } = contextDeps;
  const contextFor = createContextFactory(contextDeps);
  const yoga = createYoga<object, Context>({
    schema: createSchema(client),
    graphqlEndpoint: GRAPHQL_PATH,
    graphiql: false,
    landingPage: false,
    cors: false,
    multipart: false,
    logging: graphqlLogger(),
    requestId: REQUEST_ID,
    plugins: [
      useOperationLimits(limits),
      useIntrospectionGate({ allow: (request) => contextFor(request.headers).isAuthorized }),
      useInputErrorCode(),
    ],
    context: ({ request }) => contextFor(request.headers),
  });
  return async (req, res) => {
    try {
      assertJsonPost(req);
      // Yoga takes a body that is already parsed, which is what caps it.
      const maxBytes = isAuthorized(config, req.headers.authorization)
        ? defaults.maxUploadBodyBytes
        : defaults.maxBodyBytes;
      req.body = await readJson(req, maxBytes);
    } catch (error) {
      if (error instanceof Refusal) {
        json(res, error.status, { errors: [refusalError(error)] });
        return;
      }
      throw error;
    }
    await yoga(req, res);
  };
}

/**
 * Lets only a JSON `POST` on.
 *
 * @param req - The request.
 * @throws {@link Refusal} If the method is another, or the body is not declared as JSON.
 */
function assertJsonPost(req: IncomingMessage): void {
  if (req.method !== "POST") {
    throw new Refusal(HttpStatus.MethodNotAllowed, "GraphQL is served over POST only");
  }
  const [mediaType = ""] = (req.headers["content-type"] ?? "").split(";");
  const isJson = mediaType.trim().toLowerCase() === JSON_TYPE;
  if (!isJson) {
    throw new Refusal(HttpStatus.UnsupportedMediaType, `The body must be ${JSON_TYPE}`);
  }
}
