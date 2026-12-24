import { extendSchema, type GraphQLSchema, parse } from "graphql";
import { Refusal } from "../core/refusal.ts";
import { assertInFolder } from "../documents/resolve-path.ts";
import { Scope } from "../documents/scope.ts";
import { getFolder } from "../folders/folder-settings.ts";
import { supersededBy } from "../indexing/store.ts";
import type { Context } from "./context.ts";
import { withRefusals } from "./errors.ts";
import { fieldOf } from "./field-of.ts";

const DOCUMENTS_SDL = parse(`
  "An indexed document, without its text."
  type DocumentSummary {
    "Relative to the docs directory, starting with its folder: work/notes/a.md."
    path: String!
    "The folder it is in, which is also how its path starts."
    folder: String!
    title: String!
    modifiedAt: DateTime!
    "In bytes."
    size: Int!
    "How many sections it is indexed as."
    chunks: Int!
    "Lowercase, without #: those of its frontmatter and those in its text."
    tags: [String!]!
    aliases: [String!]!
    "Its frontmatter's description. Empty when it has none."
    description: String!
    "The tool its frontmatter says wrote it. Empty for a document a person wrote."
    createdBy: String!
    "The conversation its frontmatter says it was written in. Empty when it says none."
    session: String!
    "Paths of the documents whose frontmatter says they replace this one."
    supersededBy: [String!]!
  }

  "An indexed document with its text, as it is on disk."
  type Document {
    path: String!
    text: String!
    startLine: Int!
    endLine: Int!
    totalLines: Int!
    "The SHA-256 of the file. An edit is saved against it, as baseHash."
    hash: String!
    tags: [String!]!
    aliases: [String!]!
    "Paths of the documents whose frontmatter says they replace this one."
    supersededBy: [String!]!
  }

  extend type Query {
    "Every indexed document, of one folder or of all. The list is whole: it has no pages."
    documents(folder: String): [DocumentSummary!]!
    "One indexed document. NOT_FOUND for a file the index does not hold."
    document(path: String!): Document!
  }
`);

/**
 * Adds the queries that list and read documents.
 *
 * @param schema - The schema so far.
 * @returns The schema with them.
 */
export function applyDocumentsExtension(schema: GraphQLSchema): GraphQLSchema {
  const extended = extendSchema(schema, DOCUMENTS_SDL);
  fieldOf(extended, "Query", "documents").resolve = withRefusals(async (_parent, args, context) =>
    listDocuments(context as Context, args as { folder?: string | null }),
  );
  fieldOf(extended, "Query", "document").resolve = withRefusals(async (_parent, args, context) =>
    readDocument(context as Context, args as { path: string }),
  );
  return extended;
}

/**
 * Lists the indexed documents.
 *
 * @param context - The request's context.
 * @param args.folder - Only this folder's; every folder's when left out.
 * @returns The documents, by path.
 * @throws {@link Refusal} If there is no such folder.
 */
async function listDocuments({ ready, config }: Context, { folder }: { folder?: string | null }) {
  if (folder) {
    await assertFolder(config.docsDir, folder);
  }
  const all = await (await ready).documents();
  const replacedBy = supersededBy(all);
  return all
    .filter((doc) => !folder || doc.path.startsWith(`${folder}/`))
    .map((doc) => ({
      path: doc.path,
      folder: doc.path.split("/")[0] ?? "",
      title: doc.title,
      modifiedAt: new Date(doc.mtimeMs),
      size: doc.size,
      chunks: doc.chunks,
      tags: doc.tags,
      aliases: doc.aliases,
      description: doc.description,
      createdBy: doc.createdBy,
      session: doc.session,
      supersededBy: replacedBy.get(doc.path) ?? [],
    }));
}

/**
 * Reads one indexed document from disk.
 *
 * @param context - The request's context.
 * @param args.path - Its path, relative to the docs dir.
 * @returns The document.
 * @throws {@link Refusal} If the path is in no folder, or the index does not hold it.
 */
async function readDocument({ ready, config }: Context, { path }: { path: string }) {
  await assertInFolder(config.docsDir, path);
  const doc = await new Scope(await ready).readIndexedDocument(path);
  return {
    path: doc.path,
    text: doc.text,
    startLine: doc.start_line,
    endLine: doc.end_line,
    totalLines: doc.total_lines,
    hash: doc.hash,
    tags: doc.tags,
    aliases: doc.aliases,
    supersededBy: doc.superseded_by ?? [],
  };
}

/**
 * Checks that a folder exists.
 *
 * @param docsDir - The docs dir.
 * @param name - The folder's name.
 * @throws {@link Refusal} If there is no such folder.
 */
async function assertFolder(docsDir: string, name: string): Promise<void> {
  if (!(await getFolder(docsDir, name))) {
    throw new Refusal(404, `no such folder: ${name}`);
  }
}
