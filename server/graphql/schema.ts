import { OPERATION_LIMIT_DEFAULTS, refuseField } from "@cubicecho/server-kit/graphql";
import { buildSchema } from "@vantreeseba/drizzle-graphql";
import { applyPermissions } from "@vantreeseba/graphql-casl";
import type { GraphQLSchema } from "graphql";
import type { DatabaseClient } from "../db/client.ts";
import { applyDocumentsExtension } from "./documents.ts";
import { applyFoldersExtension } from "./folders.ts";
import { permissions } from "./permissions.ts";
import { applySettingsExtension } from "./settings.ts";
import { applyStatusExtension } from "./status.ts";

/**
 * Builds the served schema: the tables' generated fields, the hand-written ones, and the
 * permissions over both.
 *
 * @param client - The database the generated fields read.
 * @returns The schema.
 */
export function createSchema(client: DatabaseClient): GraphQLSchema {
  const { schema: generated } = buildSchema(client, {
    prefixes: { insert: "create", update: "update", delete: "delete" },
    typeNameMapper: "singularize",
    features: { nestedWrites: false },
    // By their names in `db/schema.ts`. The folders and the query log are served by `/api`, and the
    // imports are the server's own.
    exclude: { tables: ["folderSettings", "queryLog", "completedImports"] },
    limits: {
      defaultLimit: OPERATION_LIMIT_DEFAULTS.defaultPageSize,
      maxLimit: OPERATION_LIMIT_DEFAULTS.maxPageSize,
    },
    // Each field's cost, which the operation limits add up.
    complexity: true,
  });
  const extended = applyFoldersExtension(
    applyDocumentsExtension(applySettingsExtension(applyStatusExtension(generated))),
  );
  return applyPermissions(extended, permissions, { fallbackError: refuseField });
}
