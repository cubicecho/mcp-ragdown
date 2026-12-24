import { extendSchema, type GraphQLSchema, parse } from "graphql";
import type { Ragdown } from "../serving/engine.ts";
import { SERVER_NAME, VERSION } from "../serving/mcp-tools.ts";
import type { Context } from "./context.ts";
import { fieldOf } from "./field-of.ts";

const STATUS_SDL = parse(`
  "Which part a process plays when several share one index."
  enum IndexRole {
    "Owns the index and keeps it in sync."
    primary
    "Reads the index another process owns."
    reader
  }

  "What one sync of the index did."
  type SyncSummary {
    "When it finished."
    at: DateTime!
    "Documents it added."
    added: Int!
    "Documents it updated."
    updated: Int!
    "Documents it removed."
    removed: Int!
  }

  "The index and the process that serves it."
  type IndexStatus {
    "The folder the documents are in."
    docsDir: String!
    "The folder the index is in."
    dataDir: String!
    role: IndexRole!
    "The model the documents are embedded with."
    embedder: String!
    "Whether the server refuses writes."
    readOnly: Boolean!
    "Documents in the index."
    files: Int!
    "Sections in the index."
    chunks: Int!
    "Whether a sync is running. Null in a reader, which runs none."
    syncing: Boolean
    "The last sync, or null before the first has finished, and in a reader."
    lastSync: SyncSummary
  }

  "What the server says of itself to anyone who asks."
  type Status {
    name: String!
    version: String!
    "Whether the model has loaded and the documents can be searched."
    ready: Boolean!
    "Whether every other field needs the bearer token."
    authRequired: Boolean!
    "The index. Null until the server is ready."
    index: IndexStatus
  }

  extend type Query {
    "The server's status. The one field that needs no token, and it never waits for the model."
    status: Status!
  }
`);

/**
 * Adds the `status` query.
 *
 * @param schema - The schema so far.
 * @returns The schema with it.
 */
export function applyStatusExtension(schema: GraphQLSchema): GraphQLSchema {
  const extended = extendSchema(schema, STATUS_SDL);
  fieldOf(extended, "Query", "status").resolve = async (_parent, _args, context) =>
    readStatus(context as Context);
  return extended;
}

/**
 * Reads the server's status.
 *
 * @param context - The request's context.
 * @returns The status. Anyone who can reach the port may read it, so it holds no secret.
 */
async function readStatus({ ready, config }: Context) {
  // A pending engine loses to a resolved promise, so a loading model is reported, not waited for.
  const rag = await Promise.race([ready, Promise.resolve(undefined)]);
  return {
    name: SERVER_NAME,
    version: VERSION,
    ready: rag !== undefined,
    authRequired: !config.http.secureLocalNet,
    index: rag ? await readIndexStatus(rag) : null,
  };
}

/**
 * Reads what the index is doing.
 *
 * @param rag - The engine.
 * @returns The index's status.
 */
async function readIndexStatus(rag: Ragdown) {
  const stats = await rag.stats(false);
  const lastSync = stats.last_sync;
  return {
    docsDir: stats.docs_dir,
    dataDir: stats.data_dir,
    role: stats.role,
    embedder: stats.embedder,
    readOnly: stats.read_only,
    files: stats.files,
    chunks: stats.chunks,
    syncing: stats.syncing,
    lastSync: lastSync && { ...lastSync, at: new Date(lastSync.at) },
  };
}
