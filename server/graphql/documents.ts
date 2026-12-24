import { extendSchema, type GraphQLSchema, parse } from "graphql";
import { defaults } from "../core/defaults.ts";
import { Refusal } from "../core/refusal.ts";
import { HttpStatus } from "../core/vocabulary.ts";
import { assertInFolder } from "../documents/resolve-path.ts";
import { Scope } from "../documents/scope.ts";
import { hasFolder } from "../folders/folder-directories.ts";
import { HOOK_KEYS, hookValueError } from "../hook/hook-settings.ts";
import { supersededBy } from "../indexing/store.ts";
import { assertWritable } from "../serving/http-io.ts";
import { loggedHit } from "../usage/query-log.ts";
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

  "A section a search found."
  type SearchHit {
    "The document it is in."
    path: String!
    title: String!
    "The headings above it, outermost first, with › between them."
    heading: String!
    startLine: Int!
    endLine: Int!
    "Cosine similarity to the query, on the embedder's own scale."
    similarity: Float!
    text: String!
    tags: [String!]!
    "When its document last changed."
    modifiedAt: DateTime!
    "The tool the document's frontmatter says wrote it. Empty for one a person wrote."
    createdBy: String!
  }

  "What a wikilink points at: a document, or another file in the folder."
  type ResolvedLink {
    path: String!
    "The heading or block after the link's #."
    anchor: String
  }

  "A line that links to a document."
  type LinkingLine {
    line: Int!
    text: String!
  }

  "A document that links to another one in its folder."
  type Backlink {
    path: String!
    title: String!
    lines: [LinkingLine!]!
  }

  "A document that was just written."
  type WrittenDocument {
    path: String!
    "False when it was there already."
    created: Boolean!
    "The new file's hash, which the next edit is saved against."
    hash: String!
  }

  "A document or a subfolder that was just moved."
  type MovedDocument {
    from: String!
    to: String!
    "Paths of the other documents whose links were rewritten to follow it."
    updated: [String!]!
  }

  extend type Query {
    "Every indexed document, of one folder or of all. The list is whole: it has no pages."
    documents(folder: String): [DocumentSummary!]!
    "One indexed document. NOT_FOUND for a file the index does not hold."
    document(path: String!): Document!
    "Searches one folder, by meaning and by word. topK is at most 50, and 10 when left out. The query log records it."
    searchDocuments(folder: String!, query: String!, tag: String, topK: Int): [SearchHit!]!
    "What the ragdown_context tool adds to a prompt in one folder, or null for nothing. It remembers no session, and is not logged."
    documentContext(
      folder: String!
      prompt: String!
      topK: Int
      minScore: Float
      minRatio: Float
      maxChars: Int
    ): String
    "Where a wikilink written in the document at from points, within its folder. Null for a broken link."
    resolveLink(from: String!, link: String!): ResolvedLink
    "The documents that link to one, by wikilink, alias or relative Markdown link."
    backlinks(path: String!): [Backlink!]!
  }

  extend type Mutation {
    "Writes a document, making its subfolders, and answers once it is indexed. With baseHash it saves an edit to that version: a CONFLICT whose reason is changed when the file is another by now. Without it a file already there is a CONFLICT whose reason is exists, unless overwrite is true."
    writeDocument(
      path: String!
      text: String!
      overwrite: Boolean = false
      baseHash: String
    ): WrittenDocument!
    "Deletes a document, for good, and answers with its path."
    deleteDocument(path: String!): String!
    "Moves or renames a document or a subfolder within its folder, and rewrites the links to it. A CONFLICT whose reason is exists when something is already there."
    moveDocument(from: String!, to: String!): MovedDocument!
  }
`);

/** What `searchDocuments` takes. */
interface SearchArgs {
  folder: string;
  query: string;
  tag?: string | null;
  topK?: number | null;
}

/** What `documentContext` takes. */
interface ContextArgs {
  folder: string;
  prompt: string;
  topK?: number | null;
  minScore?: number | null;
  minRatio?: number | null;
  maxChars?: number | null;
}

/** What `writeDocument` takes. */
interface WriteArgs {
  path: string;
  text: string;
  overwrite?: boolean | null;
  baseHash?: string | null;
}

/**
 * Adds the queries that list, read, search and link documents, and the mutations that change them.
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
  const search = fieldOf(extended, "Query", "searchDocuments");
  search.resolve = withRefusals(async (_parent, args, context) =>
    searchDocuments(context as Context, args as SearchArgs),
  );
  search.extensions = {
    ...search.extensions,
    complexity: ({ args, childComplexity }: { args: SearchArgs; childComplexity: number }) =>
      hitCount(args.topK) * childComplexity,
  };
  fieldOf(extended, "Query", "documentContext").resolve = withRefusals(
    async (_parent, args, context) => documentContext(context as Context, args as ContextArgs),
  );
  fieldOf(extended, "Query", "resolveLink").resolve = withRefusals(async (_parent, args, context) =>
    resolveLink(context as Context, args as { from: string; link: string }),
  );
  fieldOf(extended, "Query", "backlinks").resolve = withRefusals(async (_parent, args, context) =>
    listBacklinks(context as Context, args as { path: string }),
  );
  fieldOf(extended, "Mutation", "writeDocument").resolve = withRefusals(
    async (_parent, args, context) => writeDocument(context as Context, args as WriteArgs),
  );
  fieldOf(extended, "Mutation", "deleteDocument").resolve = withRefusals(
    async (_parent, args, context) => deleteDocument(context as Context, args as { path: string }),
  );
  fieldOf(extended, "Mutation", "moveDocument").resolve = withRefusals(
    async (_parent, args, context) =>
      moveDocument(context as Context, args as { from: string; to: string }),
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
 * Searches one folder, and logs the search.
 *
 * @param context - The request's context.
 * @param args - What to look for.
 * @returns The sections found, best first.
 * @throws {@link Refusal} If there is no such folder, or nothing to look for.
 */
async function searchDocuments({ ready, config }: Context, args: SearchArgs) {
  const { folder, query } = args;
  const isBlank = query.trim() === "";
  if (isBlank) {
    throw new Refusal(HttpStatus.BadRequest, "query is empty");
  }
  await assertFolder(config.docsDir, folder);
  const rag = await ready;
  const tag = args.tag ? args.tag : undefined;
  const started = performance.now();
  const hits = await new Scope(rag, folder).recall(query, hitCount(args.topK), { tag });
  rag.queryLog.search({
    endpoint: "/api/search",
    scope: folder,
    query,
    ...(tag ? { filters: { tag } } : {}),
    hits: hits.map((hit) => loggedHit(hit, folder)),
    ms: Math.round(performance.now() - started),
  });
  return hits.map((hit) => ({
    path: `${folder}/${hit.path}`,
    title: hit.title,
    heading: hit.heading,
    startLine: hit.lineStart,
    endLine: hit.lineEnd,
    similarity: hit.similarity,
    text: hit.text,
    tags: hit.tags,
    modifiedAt: new Date(hit.mtimeMs),
    createdBy: hit.createdBy,
  }));
}

/**
 * How many hits a search gives.
 *
 * @param topK - What was asked for.
 * @returns At least one, and at most `defaults.maxTopK`.
 */
function hitCount(topK: number | null | undefined): number {
  return Math.min(defaults.maxTopK, Math.max(1, topK ?? defaults.searchTopK));
}

/**
 * The block a hook would add to a prompt, asked for outside any session.
 *
 * @param context - The request's context.
 * @param args - The prompt, and what to use in place of the folder's hook settings.
 * @returns The block, or undefined when nothing is similar enough.
 * @throws {@link Refusal} If there is no such folder, or a setting is out of its range.
 */
async function documentContext({ ready, config }: Context, args: ContextArgs) {
  const { folder, prompt } = args;
  const settings = {
    top_k: args.topK ?? undefined,
    min_score: args.minScore ?? undefined,
    min_ratio: args.minRatio ?? undefined,
    max_chars: args.maxChars ?? undefined,
  };
  for (const key of HOOK_KEYS) {
    const value = settings[key];
    const error = value === undefined ? undefined : hookValueError(key, value);
    if (error) {
      throw new Refusal(HttpStatus.BadRequest, error);
    }
  }
  await assertFolder(config.docsDir, folder);
  return new Scope(await ready, folder).context(prompt, undefined, {
    topK: settings.top_k === undefined ? undefined : hitCount(settings.top_k),
    minScore: settings.min_score,
    minRatio: settings.min_ratio,
    maxChars: settings.max_chars,
  });
}

/**
 * Finds what a wikilink points at.
 *
 * @param context - The request's context.
 * @param args.from - The document the link is in.
 * @param args.link - What the link says, before any `|`.
 * @returns The document or attachment, or undefined for a broken link.
 * @throws {@link Refusal} If `from` is in no folder.
 */
async function resolveLink(
  { ready, config }: Context,
  { from, link }: { from: string; link: string },
) {
  const folder = await assertInFolder(config.docsDir, from);
  const scope = new Scope(await ready, folder);
  const resolved = await scope.resolveLink(link, from.slice(folder.length + 1), true);
  return resolved && { ...resolved, path: `${folder}/${resolved.path}` };
}

/**
 * Lists the documents that link to one.
 *
 * @param context - The request's context.
 * @param args.path - The document linked to.
 * @returns The documents of its folder that link to it, with the lines that do.
 * @throws {@link Refusal} If the path is in no folder, or the index does not hold it.
 */
async function listBacklinks({ ready, config }: Context, { path }: { path: string }) {
  const folder = await assertInFolder(config.docsDir, path);
  const scope = new Scope(await ready, folder);
  const { backlinks } = await scope.backlinks(path.slice(folder.length + 1));
  return backlinks.map((link) => ({ ...link, path: `${folder}/${link.path}` }));
}

/**
 * Writes a document.
 *
 * @param context - The request's context.
 * @param args - What to write, where, and over which version.
 * @returns The document written.
 * @throws {@link Refusal} If the server is read-only, or the text is past `defaults.maxUploadBytes`.
 * @throws {@link Refusal} If the path is in no folder, or is not one the index would hold.
 * @throws {@link Refusal} If the file is there already, or is no longer the version edited.
 */
async function writeDocument({ ready, config }: Context, args: WriteArgs) {
  const { path, text, overwrite, baseHash } = args;
  assertWritable(config);
  await assertInFolder(config.docsDir, path);
  const isTooLarge = Buffer.byteLength(text) > defaults.maxUploadBytes;
  if (isTooLarge) {
    throw new Refusal(
      HttpStatus.PayloadTooLarge,
      `a document can be at most ${defaults.maxUploadBytes} bytes: ${path}`,
    );
  }
  const root = new Scope(await ready);
  return root.writeDocument(path, text, overwrite ?? false, baseHash ?? undefined);
}

/**
 * Deletes a document.
 *
 * @param context - The request's context.
 * @param args.path - The document.
 * @returns Its path.
 * @throws {@link Refusal} If the server is read-only, the path is in no folder, or nothing is there.
 */
async function deleteDocument({ ready, config }: Context, { path }: { path: string }) {
  assertWritable(config);
  await assertInFolder(config.docsDir, path);
  const deleted = await new Scope(await ready).deleteDocument(path);
  return deleted.path;
}

/**
 * Moves a document or a subfolder within its folder.
 *
 * @param context - The request's context.
 * @param args.from - Where it is.
 * @param args.to - Where it goes.
 * @returns Both paths, and the documents whose links were rewritten.
 * @throws {@link Refusal} If the server is read-only, or a path is in no folder or in another one.
 * @throws {@link Refusal} If nothing is at `from`, or something is at `to`.
 */
async function moveDocument(
  { ready, config }: Context,
  { from, to }: { from: string; to: string },
) {
  assertWritable(config);
  const folder = await assertInFolder(config.docsDir, from);
  const isWithinFolder = (await assertInFolder(config.docsDir, to)) === folder;
  if (!isWithinFolder) {
    throw new Refusal(
      HttpStatus.BadRequest,
      "a move stays within its folder: links do not cross folders",
    );
  }
  const scope = new Scope(await ready, folder);
  const moved = await scope.move(from.slice(folder.length + 1), to.slice(folder.length + 1));
  return {
    from: `${folder}/${moved.from}`,
    to: `${folder}/${moved.to}`,
    updated: moved.updated.map((path) => `${folder}/${path}`),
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
  const isFolder = await hasFolder(docsDir, name);
  if (!isFolder) {
    throw new Refusal(HttpStatus.NotFound, `no such folder: ${name}`);
  }
}
