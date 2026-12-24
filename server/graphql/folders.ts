import { extendSchema, type GraphQLSchema, parse } from "graphql";
import { Refusal } from "../core/refusal.ts";
import { deleteLooseFile, looseFiles } from "../folders/folder-directories.ts";
import type { Folder, FolderChanges } from "../folders/folder-settings.ts";
import { parseHookChanges } from "../hook/hook-settings.ts";
import type { FileState } from "../indexing/store.ts";
import { assertWritable } from "../serving/http-io.ts";
import type { Context } from "./context.ts";
import { withRefusals } from "./errors.ts";
import { fieldOf } from "./field-of.ts";
import { type HookInput, hookFields, savedHookKeys } from "./hook-fields.ts";

const FOLDERS_SDL = parse(`
  "A top-level directory of the docs directory, with its settings and what the index holds of it."
  type Folder {
    "The directory's name, which every path in it starts with."
    name: String!
    "The name, until a title is saved."
    title: String!
    "Whether agents reach it over MCP. Off, it is for people only."
    mcp: Boolean!
    "Its own hook defaults, over the server's."
    hook: SavedHookSettings!
    "Its MCP endpoint while mcp is on, such as /mcp/work."
    mcpPath: String!
    "How many documents are indexed."
    files: Int!
    "How many sections they are indexed as."
    chunks: Int!
    "The tool an agent made it with. Null for a folder a person made."
    createdBy: String
  }

  "A change to a folder. What is left out is kept, and only a value inside hook can be null."
  input FolderChanges {
    "Renames the directory, which indexes everything in it again."
    name: String
    "An empty one goes back to the name."
    title: String
    mcp: Boolean
    hook: HookSettingsChanges
  }

  extend type Query {
    "Every folder, by name. The list is whole: it has no pages."
    folders: [Folder!]!
    "Names of the Markdown files directly in the docs directory. They are in no folder, so they are not indexed."
    looseFiles: [String!]!
  }

  extend type Mutation {
    "Makes a folder. A CONFLICT when something by that name is there."
    createFolder(name: String!, title: String, mcp: Boolean, hook: HookSettingsChanges): Folder!
    "Changes a folder's settings, or renames it, and answers once a rename is indexed. A read-only server refuses only the rename."
    updateFolder(name: String!, changes: FolderChanges!): Folder!
    "Deletes a folder and every file in it, for good, and answers with its name once the index has let go of it. confirm must repeat the name."
    deleteFolder(name: String!, confirm: String!): String!
    "Deletes one of looseFiles, for good, and answers with its name."
    deleteLooseFile(name: String!): String!
  }
`);

/** The settings `createFolder` and `updateFolder` take. */
interface SettingsInput {
  title?: string | null;
  mcp?: boolean | null;
  hook?: HookInput | null;
}

/** What `createFolder` takes. */
interface CreateArgs extends SettingsInput {
  name: string;
}

/** What `updateFolder` takes. */
interface UpdateArgs {
  name: string;
  changes: SettingsInput & { name?: string | null };
}

/** What `deleteFolder` takes. */
interface DeleteArgs {
  name: string;
  confirm: string;
}

/**
 * Adds the queries that list the folders and the loose files, and the mutations that change them.
 *
 * @param schema - The schema so far, with the settings' hook types.
 * @returns The schema with them.
 */
export function applyFoldersExtension(schema: GraphQLSchema): GraphQLSchema {
  const extended = extendSchema(schema, FOLDERS_SDL);
  fieldOf(extended, "Query", "folders").resolve = (_parent, _args, context) =>
    listFolders(context as Context);
  fieldOf(extended, "Query", "looseFiles").resolve = (_parent, _args, context) =>
    looseFiles((context as Context).config.docsDir);
  fieldOf(extended, "Mutation", "createFolder").resolve = withRefusals(
    async (_parent, args, context) => createFolder(context as Context, args as CreateArgs),
  );
  fieldOf(extended, "Mutation", "updateFolder").resolve = withRefusals(
    async (_parent, args, context) => updateFolder(context as Context, args as UpdateArgs),
  );
  fieldOf(extended, "Mutation", "deleteFolder").resolve = withRefusals(
    async (_parent, args, context) => deleteFolder(context as Context, args as DeleteArgs),
  );
  fieldOf(extended, "Mutation", "deleteLooseFile").resolve = withRefusals(
    async (_parent, args, context) => removeLooseFile(context as Context, args as { name: string }),
  );
  return extended;
}

/**
 * Lists the folders.
 *
 * @param context - The request's context.
 * @returns The folders, by name.
 */
async function listFolders({ ready, folders }: Context) {
  const rag = await ready;
  const [all, files] = await Promise.all([folders.list(), rag.files()]);
  return all.map((folder) => withCounts(folder, files));
}

/**
 * Makes a folder.
 *
 * @param context - The request's context.
 * @param args - Its name and settings.
 * @returns The folder.
 * @throws {@link Refusal} If the server is read-only, or a setting is not valid.
 * @throws {@link Refusal} If the name is not valid, or something by that name exists.
 */
async function createFolder(context: Context, { name, ...settings }: CreateArgs) {
  const { ready, config, folders, onEndpointsChange } = context;
  assertWritable(config);
  const changes = folderChanges(settings);
  const rag = await ready;
  const folder = await folders.create(name, changes);
  onEndpointsChange();
  return withCounts(folder, await rag.files());
}

/**
 * Changes a folder's settings, its name, or both.
 *
 * @param context - The request's context.
 * @param args.name - The folder's name.
 * @param args.changes - What to change.
 * @returns The folder after the change.
 * @throws {@link Refusal} If the change renames it and the server is read-only.
 * @throws {@link Refusal} If there is no such folder, a value is not valid, or the new name is taken.
 */
async function updateFolder(context: Context, { name, changes }: UpdateArgs) {
  const { ready, config, folders, onEndpointsChange } = context;
  const { name: newName, ...settings } = changes;
  const rename = given("name", newName) ?? name;
  const isRename = rename !== name;
  if (isRename) {
    assertWritable(config);
  }
  const parsed = folderChanges(settings);
  const rag = await ready;
  const { folder, renamed } = await folders.update(name, { ...parsed, rename });
  onEndpointsChange();
  if (renamed) {
    // Every path in the folder is another one now.
    await rag.sync(false);
  }
  return withCounts(folder, await rag.files());
}

/**
 * Deletes a folder and everything in it.
 *
 * @param context - The request's context.
 * @param args.name - The folder's name.
 * @param args.confirm - The name again.
 * @returns Its name.
 * @throws {@link Refusal} If the server is read-only, or `confirm` is not the name.
 * @throws {@link Refusal} If there is no such folder.
 */
async function deleteFolder(context: Context, { name, confirm }: DeleteArgs) {
  const { ready, config, folders, onEndpointsChange } = context;
  assertWritable(config);
  const isUnconfirmed = confirm !== name;
  if (isUnconfirmed) {
    throw new Refusal(400, "confirm must repeat the folder's name: this deletes every file in it");
  }
  const rag = await ready;
  await folders.delete(name);
  onEndpointsChange();
  await rag.sync(false);
  return name;
}

/**
 * Deletes a Markdown file that is in no folder.
 *
 * @param context - The request's context.
 * @param args.name - The file's name.
 * @returns Its name.
 * @throws {@link Refusal} If the server is read-only, or `looseFiles` does not list the file.
 */
async function removeLooseFile({ config }: Context, { name }: { name: string }) {
  assertWritable(config);
  await deleteLooseFile(config.docsDir, name);
  return name;
}

/**
 * A folder as the API answers it.
 *
 * @param folder - The folder.
 * @param files - Every indexed document, by path.
 * @returns Its settings, with how much of it is indexed.
 */
function withCounts(folder: Folder, files: Map<string, FileState>) {
  const own = [...files].filter(([path]) => path.startsWith(`${folder.name}/`));
  const isMadeByAgent = folder.createdBy !== "";
  return {
    name: folder.name,
    title: folder.title,
    mcp: folder.mcp,
    hook: hookFields(folder.hook),
    mcpPath: `/mcp/${encodeURIComponent(folder.name)}`,
    files: own.length,
    chunks: own.reduce((sum, [, state]) => sum + state.chunks, 0),
    createdBy: isMadeByAgent ? folder.createdBy : null,
  };
}

/**
 * Checks the settings of a folder a client sent.
 *
 * @param input - The settings.
 * @returns The change, with only what was given.
 * @throws {@link Refusal} If one is null, or a hook value is out of its range.
 */
function folderChanges(input: SettingsInput): FolderChanges {
  const title = given("title", input.title);
  const mcp = given("mcp", input.mcp);
  const hook = given("hook", input.hook);
  return {
    ...(title === undefined ? {} : { title }),
    ...(mcp === undefined ? {} : { mcp }),
    ...(hook === undefined ? {} : { hook: parseHookChanges(savedHookKeys(hook)) }),
  };
}

/**
 * An optional value that cannot be null.
 *
 * @typeParam T - What it is.
 * @param key - Its name, for the message.
 * @param value - What the client sent.
 * @returns The value, or undefined when it was left out.
 * @throws {@link Refusal} If it is null.
 */
function given<T>(key: string, value: T | null | undefined): T | undefined {
  if (value === null) {
    throw new Refusal(400, `${key} cannot be null: leave it out to keep it`);
  }
  return value;
}
