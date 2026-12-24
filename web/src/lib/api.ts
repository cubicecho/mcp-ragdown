import { getToken, requireAuth } from "@/lib/auth";

/** The server-wide settings a save can hold. */
export interface ServerSettings {
  embedder?: string;
  watch?: boolean;
  root_mcp?: boolean;
  text_limit?: number;
  max_per_document?: number;
  follow_links?: number;
  query_log?: boolean;
  lan_advertise?: boolean;
  public_url?: string;
  hook?: HookOverrides;
}

/** A change to them: a `null` gives the value back to its environment variable. */
export interface ServerSettingsPatch {
  embedder?: string | null;
  watch?: boolean | null;
  root_mcp?: boolean | null;
  text_limit?: number | null;
  max_per_document?: number | null;
  follow_links?: number | null;
  query_log?: boolean | null;
  lan_advertise?: boolean | null;
  public_url?: string | null;
  hook?: { [K in keyof HookOverrides]?: number | null };
}

/** `GET /api/status`: open, and answering before the model has loaded. */
export interface Status {
  name: string;
  version: string;
  ready: boolean;
  auth_required: boolean;
  /** The server-wide settings in effect; nothing secret. */
  settings: {
    /** The embedder's name as a setting takes it (`granite-small`), not the model's. */
    embedder: string;
    watch: boolean;
    /** On, `/mcp` serves every folder with MCP on as one server. */
    root_mcp: boolean;
    text_limit: number;
    /** The most sections of one document a search returns; 0 is no cap. */
    max_per_document: number;
    /** How many of a search's best hits bring in the documents their sections link; 0 is none. */
    follow_links: number;
    /** On, searches and reads are logged in the server's database for the Usage tab. */
    query_log: boolean;
    /** On, the server announces itself on the local network over mDNS. */
    lan_advertise: boolean;
    /** Where a person's browser reaches this UI, for the web links on MCP write results; or null. */
    public_url: string | null;
    /** `ragdown_context`'s defaults, which a hook's own arguments override. */
    hook: {
      top_k: number;
      min_score: number;
      min_ratio: number;
      max_chars: number;
      /** The most an unrelated prompt scores on this embedder; null for one nobody measured. */
      unrelated_score: number | null;
    };
    /** What was saved from this page (`PATCH /api/settings`): each wins over its variable. */
    saved: ServerSettings;
    /** What applies to a value nothing is saved for. A null minimum score is the embedder's own. */
    env: {
      embedder: string;
      watch: boolean;
      root_mcp: boolean;
      text_limit: number;
      max_per_document: number;
      follow_links: number;
      query_log: boolean;
      lan_advertise: boolean;
      public_url: string | null;
      hook: { top_k: number; min_score: number | null; min_ratio: number; max_chars: number };
    };
    /** The embedders a form can offer, with each one's own floor and unrelated score. */
    embedders: Record<string, { min_score: number | null; unrelated_score: number | null }>;
  };
  docs_dir?: string;
  role?: "primary" | "reader";
  embedder?: string;
  read_only?: boolean;
  files?: number;
  chunks?: number;
  syncing?: boolean | null;
  last_sync?: { at: string; added: number; updated: number; removed: number } | null;
}

/**
 * A top-level directory of the docs directory, from `GET /api/folders`. `name` is the directory
 * and the URL segment; `title` comes from its `.ragdown.json`, else the name.
 */
export interface Folder {
  name: string;
  title: string;
  /** Off, the folder is human-only: indexed and searchable here, but nothing of it reaches MCP. */
  mcp: boolean;
  /** Its own `ragdown_context` defaults: only the ones it sets, over the server's. */
  hook: HookOverrides;
  /** `/mcp/<encoded name>`, the folder's MCP endpoint while `mcp` is on. */
  mcp_path: string;
  files: number;
  chunks: number;
  /** The tool an agent made the folder with; absent on one a person made. */
  created_by?: string;
}

/** `ragdown_context`'s defaults as a folder's `.ragdown.json` may set them. */
export interface HookOverrides {
  top_k?: number;
  min_score?: number;
  min_ratio?: number;
  max_chars?: number;
}

/** A change to a folder's settings. A `null` hook value takes the folder's own one away. */
export interface FolderPatch {
  title?: string;
  mcp?: boolean;
  hook?: { [K in keyof HookOverrides]?: number | null };
  name?: string;
}

export interface Folders {
  folders: Folder[];
  /** Markdown directly in the docs directory, outside every folder, which is not indexed. */
  loose_files: string[];
}

/** One indexed file, from `GET /api/docs`. `path` is root-relative: `work/notes/a.md`. */
export interface DocSummary {
  path: string;
  /** The folder the file is in, which is also the first segment of `path`. */
  folder: string;
  title: string;
  mtime_ms: number;
  size: number;
  chunks: number;
  /** Lowercase, without `#`: frontmatter tags and inline ones, nested ones as `a/b`. */
  tags: string[];
  aliases: string[];
  /** The frontmatter's `description`: what the document is, in a line. Empty when it has none. */
  description: string;
  /** The tool the frontmatter says wrote it, so an agent did. Empty for a document of the user's. */
  created_by: string;
  /** The conversation the frontmatter says it was written in. Empty when not recorded. */
  session: string;
  /** Root-relative paths of the documents whose frontmatter says they replace this one. */
  superseded_by: string[];
}

/** One file's text, from `GET /api/doc?path=`. Read from disk, so current even mid-sync. */
export interface Doc {
  path: string;
  start_line: number;
  end_line: number;
  total_lines: number;
  text: string;
  /** Of the file's bytes on disk: what an edit is saved against, as `base_hash`. */
  hash: string;
  tags?: string[];
  aliases?: string[];
  /** Root-relative paths of the documents that replace this one; absent when none do. */
  superseded_by?: string[];
}

/** One section `GET /api/search` found: hybrid recall within one folder. */
export interface SearchHit {
  path: string;
  title: string;
  heading: string;
  start_line: number;
  end_line: number;
  similarity: number;
  text: string;
  tags: string[];
  /** When the hit's file last changed. */
  mtime_ms: number;
  /** The tool the file's frontmatter says wrote it. Empty for a document of the user's. */
  created_by: string;
}

/** Where a wikilink points, from `GET /api/resolve`: a root-relative path, maybe an attachment. */
export interface Resolved {
  path: string;
  anchor?: string;
}

/** The documents in a document's folder that link to it, from `GET /api/backlinks`. */
export interface Backlinks {
  path: string;
  backlinks: { path: string; title: string; lines: { line: number; text: string }[] }[];
}

/** A non-2xx answer, carrying the server's `{ error }` message. */
export class ApiError extends Error {
  readonly status: number;
  /** The server's reason, when it gives one: `changed` for an edit to a file that moved on. */
  readonly code: string | undefined;

  constructor(status: number, message: string, code?: string) {
    super(message);
    this.name = "ApiError";
    this.status = status;
    this.code = code;
  }
}

/** What `POST /api/doc` and `DELETE /api/doc` answer, once the index has caught up. */
export interface DocWrite {
  path: string;
  /** Upload only: false when an existing file was overwritten. */
  created?: boolean;
  /** Write only: the new file's `hash`, which the next save of an edit is made against. */
  hash?: string;
  sync: { added: number; updated: number; removed: number; unchanged: number; chunks: number };
}

/** A search no hit answered well: its best similarity was under the floor, or nothing came back. */
export interface UsageGap {
  query: string;
  endpoint: "ragdown_recall" | "ragdown_context" | "/api/search";
  scope: string;
  best: number | null;
  count: number;
  last: string;
}

/** `GET /api/query-log`: what the query log says about search, and whether it is on. */
export interface QueryLogSummary {
  enabled: boolean;
  summary: {
    since: string | null;
    searches: number;
    gaps: UsageGap[];
    hook: { calls: number; injected: number; chunks_per_call: number; skipped: number };
    reads: { total: number; after_search: number };
    documents: { path: string; reads: number; returned: number }[];
  };
}

/** A request with the token, and a JSON body when `body` is given. 401 asks for the token again. */
async function send(path: string, init: { method?: string; body?: unknown } = {}) {
  const token = getToken();
  const headers: Record<string, string> = token ? { authorization: `Bearer ${token}` } : {};
  if (init.body !== undefined) headers["content-type"] = "application/json";
  const response = await fetch(path, {
    method: init.method ?? "GET",
    headers,
    ...(init.body !== undefined ? { body: JSON.stringify(init.body) } : {}),
  });
  if (response.status === 401) requireAuth();
  if (!response.ok) {
    const body = (await response.json().catch(() => ({}))) as { error?: unknown; code?: unknown };
    throw new ApiError(
      response.status,
      typeof body.error === "string" ? body.error : `${response.status} ${response.statusText}`,
      typeof body.code === "string" ? body.code : undefined,
    );
  }
  return response;
}

async function request<T>(path: string, init: { method?: string; body?: unknown } = {}) {
  return (await (await send(path, init)).json()) as T;
}

/** `?a=1&b=2`, from the entries that have a value. */
function query(params: Record<string, string | number | undefined>): string {
  const search = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined && value !== "") search.set(key, String(value));
  }
  const text = search.toString();
  return text ? `?${text}` : "";
}

export const getStatus = () => request<Status>("/api/status");

export const listFolders = () => request<Folders>("/api/folders");

/** Create a folder: the directory and its `.ragdown.json`. 409 if it exists, 400 for a bad name. */
export const createFolder = async (folder: { name: string; title?: string; mcp?: boolean }) =>
  (await request<{ folder: Folder }>("/api/folders", { method: "POST", body: folder })).folder;

/** Change a folder's settings. `patch.name` renames the directory, which re-indexes it. */
export const updateFolder = async ({ name, patch }: { name: string; patch: FolderPatch }) =>
  (
    await request<{ folder: Folder }>(`/api/folders/${encodeURIComponent(name)}`, {
      method: "PATCH",
      body: patch,
    })
  ).folder;

/** Delete a folder and everything in it. The server refuses unless `confirm` repeats the name. */
export const deleteFolder = (name: string) =>
  request<{ name: string; sync: DocWrite["sync"] }>(
    `/api/folders/${encodeURIComponent(name)}${query({ confirm: name })}`,
    { method: "DELETE" },
  );

/** Save server-wide settings. They apply at once; a new embedder rebuilds the index. */
export const updateSettings = async (patch: ServerSettingsPatch) =>
  (
    await request<{ settings: Status["settings"] }>("/api/settings", {
      method: "PATCH",
      body: patch,
    })
  ).settings;

export const getQueryLog = () => request<QueryLogSummary>("/api/query-log");

/** Delete every record in the query log; it keeps logging if it is on. */
export const clearQueryLog = () => request<QueryLogSummary>("/api/query-log", { method: "DELETE" });

/** Delete one of `loose_files`: a Markdown file directly in the docs directory, in no folder. */
export const deleteLooseFile = (name: string) =>
  request<{ name: string }>(`/api/loose${query({ name })}`, { method: "DELETE" });

/** Every indexed file in `folder`, or in every folder when it is left out. */
export const listDocs = async (folder?: string) =>
  (await request<{ docs: DocSummary[] }>(`/api/docs${query({ folder })}`)).docs;

export const getDoc = (path: string) => request<Doc>(`/api/doc${query({ path })}`);

/** Hybrid recall within one folder, human-only ones included. */
export const searchDocs = async (search: {
  folder: string;
  q: string;
  tag?: string | undefined;
  top_k?: number | undefined;
}) => (await request<{ hits: SearchHit[] }>(`/api/search${query(search)}`)).hits;

/**
 * Where `link` — the text inside `[[…]]` before any `|` — points from the document at `from`. A link
 * that resolves to nothing is an `ApiError` with status 404.
 */
export const resolveLink = (from: string, link: string) =>
  request<Resolved>(`/api/resolve${query({ from, link })}`);

/** The documents that link to `path`, by wikilink, alias or relative Markdown link. */
export const getBacklinks = (path: string) =>
  request<Backlinks>(`/api/backlinks${query({ path })}`);

/**
 * Any file inside a folder, as a blob. Fetched rather than linked because it needs the bearer
 * header, which an `<img src>` cannot send.
 */
export const getFile = async (path: string) => (await send(`/api/file${query({ path })}`)).blob();

/**
 * Write a Markdown file inside a folder. Without `overwrite`, an existing file is an `ApiError`
 * with status 409, so the caller can ask before replacing it.
 */
export const uploadDoc = (upload: { path: string; text: string; overwrite?: boolean }) =>
  request<DocWrite>("/api/doc", { method: "POST", body: upload });

/**
 * Save an edit to an existing file. `base_hash` is the `hash` it was opened at: if the file has
 * changed or gone since, this is an `ApiError` with status 409 and code `changed`, and nothing is
 * written. Saving over it anyway is `uploadDoc` with `overwrite`.
 */
export const saveDoc = (save: { path: string; text: string; base_hash: string }) =>
  request<DocWrite>("/api/doc", { method: "POST", body: save });

/**
 * Rename or move a document within its folder. The server rewrites the links that pointed at it and
 * answers with the documents it changed; something already at `to` is an `ApiError` with status 409.
 */
export const moveDoc = (move: { from: string; to: string }) =>
  request<{ from: string; to: string; updated: string[]; sync: DocWrite["sync"] }>("/api/move", {
    method: "POST",
    body: move,
  });

export const deleteDoc = (path: string) =>
  request<DocWrite>(`/api/doc${query({ path })}`, { method: "DELETE" });
