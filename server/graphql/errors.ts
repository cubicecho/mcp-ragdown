import { codedError, ErrorCode } from "@cubicecho/server-kit/graphql";
import { GraphQLError } from "graphql";
import { isAsyncIterable, type Plugin } from "graphql-yoga";
import { Refusal } from "../core/refusal.ts";
import { HttpStatus } from "../core/vocabulary.ts";

/** A client reads the code; the statuses are those `Refusal` names. */
const CODE_BY_STATUS: Readonly<Record<number, ErrorCode>> = Object.freeze({
  [HttpStatus.Forbidden]: ErrorCode.Forbidden,
  [HttpStatus.NotFound]: ErrorCode.NotFound,
  [HttpStatus.Conflict]: ErrorCode.Conflict,
});

/**
 * A refusal as the error a GraphQL client reads.
 *
 * @param refusal - What the server refused.
 * @returns The error, its `extensions.code` from `ErrorCode`.
 *
 * @remarks
 * The refusal's own word for why, when it has one, is `extensions.reason`.
 */
export function refusalError({ status, code: reason, message }: Refusal): GraphQLError {
  const code = CODE_BY_STATUS[status] ?? ErrorCode.BadUserInput;
  return codedError(code, message, reason === undefined ? {} : { reason });
}

/**
 * Makes a resolver's refusals errors a client can read.
 *
 * @typeParam Args - What the resolver takes.
 * @typeParam Result - What it answers with.
 * @param resolve - The resolver.
 * @returns The resolver. Anything it throws that is not a `Refusal` passes through, and is masked.
 */
export function withRefusals<Args extends unknown[], Result>(
  resolve: (...args: Args) => Promise<Result>,
): (...args: Args) => Promise<Result> {
  return async (...args) => {
    try {
      return await resolve(...args);
    } catch (error) {
      throw error instanceof Refusal ? refusalError(error) : error;
    }
  };
}

/**
 * The Yoga plugin that gives `BAD_USER_INPUT` to the errors that reach a client with no code.
 *
 * @returns The plugin, for `createYoga({ plugins })`.
 *
 * @remarks
 * Runs on the result, after masking, which codes every unexpected error. What is left without one is
 * graphql-js refusing the request itself, such as a variable of the wrong type.
 */
export function useInputErrorCode(): Plugin {
  return {
    onExecutionResult: ({ result, setResult }) => {
      if (!result || isAsyncIterable(result) || !result.errors) {
        return;
      }
      setResult({ ...result, errors: result.errors.map(withCode) });
    },
  };
}

/**
 * Gives an error a code when it has none.
 *
 * @param error - The error.
 * @returns The error, or a copy that is `BAD_USER_INPUT`.
 */
function withCode(error: GraphQLError): GraphQLError {
  const { message, nodes, source, positions, path, originalError, extensions } = error;
  if (extensions.code !== undefined) {
    return error;
  }
  return new GraphQLError(message, {
    nodes,
    source,
    positions,
    path,
    originalError,
    extensions: { ...extensions, code: ErrorCode.BadUserInput },
  });
}
