import { graphql } from "@/__generated__";
import type {
  DocumentQuery,
  DocumentsQuery,
  ResolveLinkQuery,
  SearchDocumentsQuery,
  SearchDocumentsQueryVariables,
} from "@/__generated__/graphql";
import { execute } from "@/lib/graphql";

const DocumentsDocument = graphql(`
  query Documents($folder: String!) {
    documents(folder: $folder) {
      path
      title
      modifiedAt
      size
      chunks
      tags
      aliases
      description
      createdBy
      session
      supersededBy
    }
  }
`);

const DocumentDocument = graphql(`
  query Document($path: String!) {
    document(path: $path) {
      path
      text
      totalLines
      hash
      tags
      aliases
      supersededBy
    }
  }
`);

const SearchDocument = graphql(`
  query SearchDocuments($folder: String!, $query: String!, $tag: String, $topK: Int) {
    searchDocuments(folder: $folder, query: $query, tag: $tag, topK: $topK) {
      path
      title
      heading
      startLine
      text
      modifiedAt
      createdBy
    }
  }
`);

const ResolveLinkDocument = graphql(`
  query ResolveLink($from: String!, $link: String!) {
    resolveLink(from: $from, link: $link) {
      path
      anchor
    }
  }
`);

const BacklinksDocument = graphql(`
  query Backlinks($path: String!) {
    backlinks(path: $path) {
      path
      title
      lines {
        line
        text
      }
    }
  }
`);

/** One indexed document, without its text. `path` starts with the folder: `work/notes/a.md`. */
export type DocSummary = DocumentsQuery["documents"][number];

/** One document's text. Read from disk, so current even mid-sync. */
export type Doc = DocumentQuery["document"];

/** One section a search found. */
export type SearchHit = SearchDocumentsQuery["searchDocuments"][number];

/** Where a wikilink points: a document or an attachment, or null for a broken link. */
export type ResolvedLink = ResolveLinkQuery["resolveLink"];

/**
 * Lists the indexed documents of a folder.
 *
 * @param folder - The folder's name.
 * @returns All of them, by path.
 */
export const listDocs = async (folder: string) =>
  (await execute(DocumentsDocument, { folder })).documents;

/**
 * Reads one document.
 *
 * @param path - Its path, folder first.
 * @returns The document.
 */
export const getDoc = async (path: string) => (await execute(DocumentDocument, { path })).document;

/**
 * Searches one folder, human-only ones included.
 *
 * @param search - The folder, the query, and what narrows it.
 * @returns The sections found, best first.
 */
export const searchDocs = async (search: SearchDocumentsQueryVariables) =>
  (await execute(SearchDocument, search)).searchDocuments;

/**
 * Finds where a wikilink points.
 *
 * @param from - The document the link is in.
 * @param link - The text inside `[[…]]`, before any `|`.
 * @returns Its target, or null when it is broken.
 */
export const resolveLink = async (from: string, link: string): Promise<ResolvedLink> =>
  (await execute(ResolveLinkDocument, { from, link })).resolveLink ?? null;

/**
 * Lists the documents that link to one.
 *
 * @param path - The document linked to.
 * @returns The documents, with the lines that link.
 */
export const getBacklinks = async (path: string) =>
  (await execute(BacklinksDocument, { path })).backlinks;
