import { unauthenticated } from "@cubicecho/server-kit/graphql";
import { accept, deny, type PermissionsMap, rule } from "@vantreeseba/graphql-casl";
import type { Context } from "./context.ts";

/** Lets a caller on with the token, or under `SECURE_LOCAL_NET`. */
const hasToken = rule(
  (_parent, _args, { isAuthorized }: Context) => isAuthorized || unauthenticated(),
  { name: "hasToken" },
);

/**
 * Who may call which field.
 *
 * @remarks
 * Mutations are a whitelist: a new table brings generated writes, which are denied until they are
 * listed here.
 */
export const permissions: PermissionsMap = {
  "*": accept,
  Query: {
    "*": hasToken,
    // The web UI reads it to learn whether it needs a token.
    status: accept,
  },
  Mutation: {
    "*": deny,
    saveServerSettings: hasToken,
    writeDocument: hasToken,
    deleteDocument: hasToken,
    moveDocument: hasToken,
    createFolder: hasToken,
    updateFolder: hasToken,
    deleteFolder: hasToken,
    deleteLooseFile: hasToken,
    clearQueryLog: hasToken,
  },
};
