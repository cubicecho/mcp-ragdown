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
import { applyUsageExtension } from "./usage.ts";

/** The query log's table, by its name in `db/schema.ts`. Only the server writes to it. */
const QUERY_LOG_TABLE = "queryLog";

/**
 * Whether a table gets generated writes.
 *
 * @param table - Its name in `db/schema.ts`.
 * @returns false for the query log.
 */
const hasGeneratedWrites = (table: string): boolean => table !== QUERY_LOG_TABLE;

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
    features: {
      insert: hasGeneratedWrites,
      update: hasGeneratedWrites,
      updateMany: hasGeneratedWrites,
      delete: hasGeneratedWrites,
      nestedWrites: false,
    },
    // By their names in `db/schema.ts`. A folder is its directory, not only its row, so `folders.ts`
    // serves those. The imports are the server's own.
    exclude: { tables: ["folderSettings", "completedImports"] },
    limits: {
      defaultLimit: OPERATION_LIMIT_DEFAULTS.defaultPageSize,
      maxLimit: OPERATION_LIMIT_DEFAULTS.maxPageSize,
    },
    // Each field's cost, which the operation limits add up.
    complexity: true,
  });
  const extended = [
    applyStatusExtension,
    applySettingsExtension,
    applyDocumentsExtension,
    applyFoldersExtension,
    applyUsageExtension,
  ].reduce((schema, applyExtension) => applyExtension(schema), generated);
  return applyPermissions(extended, permissions, { fallbackError: refuseField });
}
