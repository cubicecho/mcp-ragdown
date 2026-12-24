import { graphql } from "@/__generated__";
import type {
  CreateFolderMutationVariables,
  FolderChanges,
  FolderFieldsFragment,
  FoldersQuery,
  UpdateFolderMutationVariables,
} from "@/__generated__/graphql";
import { execute } from "@/lib/graphql";

graphql(`
  fragment FolderFields on Folder {
    name
    title
    mcp
    hook {
      topK
      minScore
      minRatio
      maxChars
    }
    mcpPath
    files
    chunks
    createdBy
  }
`);

const FoldersDocument = graphql(`
  query Folders {
    folders {
      ...FolderFields
    }
    looseFiles
  }
`);

const CreateFolderDocument = graphql(`
  mutation CreateFolder($name: String!, $title: String, $mcp: Boolean) {
    createFolder(name: $name, title: $title, mcp: $mcp) {
      ...FolderFields
    }
  }
`);

const UpdateFolderDocument = graphql(`
  mutation UpdateFolder($name: String!, $changes: FolderChanges!) {
    updateFolder(name: $name, changes: $changes) {
      ...FolderFields
    }
  }
`);

const DeleteFolderDocument = graphql(`
  mutation DeleteFolder($name: String!, $confirm: String!) {
    deleteFolder(name: $name, confirm: $confirm)
  }
`);

const DeleteLooseFileDocument = graphql(`
  mutation DeleteLooseFile($name: String!) {
    deleteLooseFile(name: $name)
  }
`);

/** A top-level directory of the docs directory. `title` is the name until one is saved. */
export type Folder = FolderFieldsFragment;

/** Every folder, and the Markdown files outside them, which are not indexed. */
export type Folders = FoldersQuery;

export type { FolderChanges };

/**
 * Lists the folders and the files outside them.
 *
 * @returns Both lists.
 */
export const listFolders = (): Promise<Folders> => execute(FoldersDocument);

/**
 * Makes a folder: the directory and its settings.
 *
 * @param folder - Its name and settings.
 * @returns The folder.
 */
export const createFolder = async (folder: CreateFolderMutationVariables): Promise<Folder> =>
  (await execute(CreateFolderDocument, folder)).createFolder;

/**
 * Changes a folder's settings, or renames its directory, which indexes it again.
 *
 * @param change - The folder's name, and what to change.
 * @returns The folder after the change.
 */
export const updateFolder = async (change: UpdateFolderMutationVariables): Promise<Folder> =>
  (await execute(UpdateFolderDocument, change)).updateFolder;

/**
 * Deletes a folder and everything in it.
 *
 * @param name - Its name, which the server wants twice.
 * @returns The name.
 */
export const deleteFolder = async (name: string): Promise<string> =>
  (await execute(DeleteFolderDocument, { name, confirm: name })).deleteFolder;

/**
 * Deletes a Markdown file directly in the docs directory, in no folder.
 *
 * @param name - One of `looseFiles`.
 * @returns The name.
 */
export const deleteLooseFile = async (name: string): Promise<string> =>
  (await execute(DeleteLooseFileDocument, { name })).deleteLooseFile;
