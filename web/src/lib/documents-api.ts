import { graphql } from "@/__generated__";
import type { DocumentQuery, DocumentsQuery } from "@/__generated__/graphql";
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

/** One indexed document, without its text. `path` starts with the folder: `work/notes/a.md`. */
export type DocSummary = DocumentsQuery["documents"][number];

/** One document's text. Read from disk, so current even mid-sync. */
export type Doc = DocumentQuery["document"];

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
