import { Refusal } from "../core/refusal.ts";
import { HttpStatus } from "../core/vocabulary.ts";
import { deleteLooseFile, looseFiles } from "../folders/folder-directories.ts";
import type { Folder, FolderChanges } from "../folders/folder-settings.ts";
import type { Folders } from "../folders/folders.ts";
import { parseHookChanges } from "../hook/hook-settings.ts";
import type { FileState } from "../indexing/store.ts";
import type { Ragdown } from "./engine.ts";
import {
  type ApiRequest,
  allow,
  assertWritable,
  json,
  readJsonObject,
  required,
} from "./http-io.ts";

/**
 * `/api/folders`, `/api/folders/<name>` and `/api/loose`: the folders and what sits beside them.
 *
 * @param request - The authorized request.
 * @param folders - The folders.
 * @param onChange - Told once a folder is made, changed or deleted.
 */
export async function handleFolders(
  request: ApiRequest,
  folders: Folders,
  onChange: () => void,
): Promise<void> {
  const { rag, config, path, method, params, req, res } = request;

  if (path === "/api/folders") {
    allow(request, "GET", "POST");
    if (method === "GET") {
      const [summaries, loose] = await Promise.all([
        folderSummaries(rag, folders),
        looseFiles(config.docsDir),
      ]);
      json(res, HttpStatus.Ok, { folders: summaries, loose_files: loose });
      return;
    }
    assertWritable(config);
    const body = await readJsonObject(req);
    if (typeof body.name !== "string") {
      json(res, HttpStatus.BadRequest, { error: "name is required" });
      return;
    }
    const folder = await folders.create(body.name, settingsFrom(body));
    onChange();
    json(res, HttpStatus.Created, { folder: await folderSummary(rag, folder) });
    return;
  }

  if (path.startsWith("/api/folders/")) {
    allow(request, "PATCH", "DELETE");
    let name: string;
    try {
      name = decodeURIComponent(path.slice("/api/folders/".length));
    } catch {
      name = "";
    }
    if (method === "DELETE") {
      assertWritable(config);
      if (params.get("confirm") !== name) {
        json(res, HttpStatus.BadRequest, {
          error: "confirm must repeat the folder's name: this deletes every file in it",
        });
        return;
      }
      await folders.delete(name);
      onChange();
      json(res, HttpStatus.Ok, { name, sync: await rag.sync(false) });
      return;
    }
    const body = await readJsonObject(req);
    const rename = body.name;
    if (rename !== undefined && typeof rename !== "string") {
      json(res, HttpStatus.BadRequest, { error: "name must be a string" });
      return;
    }
    if (rename !== undefined && rename !== name) {
      assertWritable(config);
    }
    const { folder, renamed } = await folders.update(name, {
      ...settingsFrom(body),
      ...(rename !== undefined ? { rename } : {}),
    });
    onChange();
    // Every path in the folder changed: the index answers for the new ones before this returns.
    if (renamed) {
      await rag.sync(false);
    }
    json(res, HttpStatus.Ok, { folder: await folderSummary(rag, folder) });
    return;
  }

  allow(request, "DELETE");
  assertWritable(config);
  const name = required(request, "name");
  await deleteLooseFile(config.docsDir, name);
  json(res, HttpStatus.Ok, { name });
}

function settingsFrom(body: Record<string, unknown> | undefined): FolderChanges {
  const out: FolderChanges = {};
  if (body?.title !== undefined) {
    if (typeof body.title !== "string") {
      throw new Refusal(HttpStatus.BadRequest, "title must be a string");
    }
    out.title = body.title;
  }
  if (body?.mcp !== undefined) {
    if (typeof body.mcp !== "boolean") {
      throw new Refusal(HttpStatus.BadRequest, "mcp must be true or false");
    }
    out.mcp = body.mcp;
  }
  if (body?.hook !== undefined) {
    out.hook = parseHookChanges(body.hook);
  }
  return out;
}

async function folderSummaries(rag: Ragdown, folders: Folders) {
  const [all, files] = await Promise.all([folders.list(), rag.files()]);
  return all.map((folder) => summarize(folder, files));
}

async function folderSummary(rag: Ragdown, folder: Folder) {
  return summarize(folder, await rag.files());
}

function summarize(folder: Folder, files: Map<string, FileState>) {
  let count = 0;
  let chunks = 0;
  for (const [path, state] of files) {
    if (!path.startsWith(`${folder.name}/`)) {
      continue;
    }
    count++;
    chunks += state.chunks;
  }
  return {
    name: folder.name,
    title: folder.title,
    mcp: folder.mcp,
    hook: folder.hook,
    mcp_path: `/mcp/${encodeURIComponent(folder.name)}`,
    files: count,
    chunks,
    // Only on a folder an agent made, with the tool that made it.
    ...(folder.createdBy ? { created_by: folder.createdBy } : {}),
  };
}
