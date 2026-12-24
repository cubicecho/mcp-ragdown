import { codedError, ErrorCode } from "@cubicecho/server-kit/graphql";
import type { GraphQLError } from "graphql";
import { Refusal } from "../core/refusal.ts";

/** A client reads the code; the statuses are those `Refusal` names. */
const CODE_BY_STATUS: Readonly<Record<number, ErrorCode>> = Object.freeze({
  403: ErrorCode.Forbidden,
  404: ErrorCode.NotFound,
  409: ErrorCode.Conflict,
});

/**
 * A refusal as the error a GraphQL client reads.
 *
 * @param refusal - What the server refused.
 * @returns The error, its `extensions.code` from `ErrorCode`. The refusal's own word for why, when it
 * has one, is `extensions.reason`.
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
