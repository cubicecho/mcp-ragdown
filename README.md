# mcp-ragdown

**Website:** [cubicecho.github.io/mcp-ragdown](https://cubicecho.github.io/mcp-ragdown/): an
overview, a walkthrough and a condensed reference.

An MCP server over folders of Markdown files. Point it at a directory and it embeds every section
into a local LanceDB index and keeps that index in sync as files change. Each top-level folder is
its own MCP server, off until you turn it on, and each one opens as an Obsidian vault. Agents get
search tools, and a hook that calls `ragdown_context` before each turn adds related documents to the
prompt. The tool layout follows mcp-zeromem, but the memory here is your Markdown files, not
conversation turns.

Everything an agent or a hook does goes through MCP. There is no hook command and no hook HTTP
route; the only other routes feed the web UI.

Everything runs locally: the default embedder is `granite-embedding-small-english-r2` on ONNX
Runtime. The Docker image has the model baked in; outside Docker it is downloaded once (about
50 MB) on first start. Two others are a setting away — see
[Choosing an embedder](#choosing-an-embedder).

## Quick start

`docker-compose.yml`:

```yaml
services:
  ragdown:
    image: vantreeseba/mcp-ragdown:latest
    ports:
      - '3300:3000'
    volumes:
      - ~/notes:/docs          # one folder per directory in here; add :ro and RAGDOWN_READ_ONLY=true to forbid writes
      - ragdown-data:/data     # the saved settings and the index
    environment:
      RAGDOWN_TOKEN: ${RAGDOWN_TOKEN}
    restart: unless-stopped

volumes:
  ragdown-data:
```

```bash
export RAGDOWN_TOKEN=$(openssl rand -hex 32)   # keep it; clients need it too
docker compose up -d
curl localhost:3300/healthz                     # "ok": true
```

`~/notes/work` is now the folder `work`. It starts human-only: open http://localhost:3300, turn
MCP on for it under **Settings → Folders**, and **Copy MCP config** there gives you this line:

```bash
claude mcp add --transport http ragdown-work http://localhost:3300/mcp/work \
  --header "Authorization: Bearer $RAGDOWN_TOKEN"
```

The first index of a large folder takes minutes; searches answer from what is indexed so far. The
web UI lists each folder's files, renders them with their wikilinks and images, full width or at
prose width, and searches them. To add documents to every turn automatically, see
[Hooks in min-agent](#hooks-in-min-agent). Images are published for `linux/amd64` and
`linux/arm64` to Docker Hub and `ghcr.io/cubicecho/mcp-ragdown`.

### Without Docker

```bash
npm install
RAGDOWN_DOCS_DIR=~/notes node server/cli.ts stdio                        # what an MCP client launches
RAGDOWN_DOCS_DIR=~/notes SECURE_LOCAL_NET=true node server/cli.ts serve  # HTTP and the web UI on :3000
```

Requires Node 26+, which runs the TypeScript directly.

## Claude Code setup

Against the container, the `claude mcp add --transport http` line above. As a local process:

```bash
claude mcp add ragdown -e RAGDOWN_DOCS_DIR=$HOME/notes/work -- node /path/to/mcp-ragdown/server/cli.ts stdio
```

`stdio` serves one folder: `RAGDOWN_DOCS_DIR` itself, with MCP on, since you chose it by launching
it. It has no database, so a folder's title and `hook` defaults come from a `.ragdown.json` at its
root, if there is one: see [Folders](#folders). Point it at an Obsidian vault and the whole vault is the folder.

Claude calls `ragdown_recall` and `ragdown_read_doc` itself when the documents might help; the server's
instructions tell it to.

For related documents on every prompt without Claude asking, Claude Code's `mcp_tool` hooks call
`ragdown_context` on the server you added. In `.claude/settings.json` (or `~/.claude/settings.json`):

```json
{
  "hooks": {
    "UserPromptSubmit": [
      { "hooks": [ { "type": "mcp_tool", "server": "ragdown", "tool": "ragdown_context",
          "input": { "prompt": "${prompt}", "session_id": "claude:${session_id}", "format": "claude-code" } } ] }
    ],
    "SessionStart": [
      { "matcher": "compact", "hooks": [ { "type": "mcp_tool", "server": "ragdown", "tool": "ragdown_context",
          "input": { "prompt": "", "session_id": "claude:${session_id}", "reset": true } } ] }
    ]
  }
}
```

- `server` is the name you gave `claude mcp add`.
- `format: claude-code` is needed: Claude Code (2.1.292, where this was tried) calls the tool
  either way but only passes the result on to the model as a hook's `additionalContext`.
- The `SessionStart` hook is for compaction, which keeps the session id and drops the sections
  Claude was given: `reset` lets them be sent again. Claude Code skips `mcp_tool` hooks on the
  `SessionStart` at launch, which needs no reset.
- Claude Code caps a hook's output at 10,000 characters; `RAGDOWN_HOOK_MAX_CHARS` defaults to 6,000.

### Claude Code plugin

The `ragdown` plugin is the server and both hooks above in one install. This repository is its
marketplace:

```
/plugin install ragdown --marketplace cubicecho/mcp-ragdown
```

(Before Claude Code 2.1.275: `/plugin marketplace add cubicecho/mcp-ragdown`, then
`/plugin install ragdown@mcp-ragdown`.) The install asks for two things, which
`/plugin configure ragdown@mcp-ragdown` changes later:

- **ragdown endpoint**: `http://localhost:3300/mcp/work` for one folder with MCP on, or
  `http://localhost:3300/mcp` for all of them when the root is on.
- **Token**: `RAGDOWN_TOKEN`, kept in the system keychain. Leave it empty under
  `SECURE_LOCAL_NET=true`.

It has no command and runs nothing on your machine: `.mcp.json` adds the endpoint as the server
`plugin:ragdown:ragdown`, and `hooks/hooks.json` is the JSON above with that server's name. Its tools
are named `mcp__plugin_ragdown_ragdown__<tool>`, which is what a permission rule names. Remove a
server you added by hand for the same endpoint, or Claude sees every tool twice. One install is one
endpoint; for several folders, point it at `/mcp`.

Claude Code does not put a plugin's options into an `mcp_tool` hook's input, so the plugin has no
`top_k` or `min_score` of its own: set them in the folder's own search defaults, in the web UI's
folder settings, or the server's `RAGDOWN_HOOK_*`.

## OpenCode plugin

`integrations/opencode/ragdown` is an OpenCode plugin that calls `ragdown_context` with each prompt
and adds the block to it. It speaks MCP itself over `fetch`, so it needs nothing but OpenCode and the
endpoint. In `opencode.json`:

```json
{
  "plugins": [
    { "package": "./path/to/mcp-ragdown/integrations/opencode/ragdown",
      "options": { "url": "http://localhost:3300/mcp/work", "token": "<RAGDOWN_TOKEN>" } }
  ]
}
```

- `url` is required; `token` is left out under `SECURE_LOCAL_NET=true`.
- `timeout` (ms, default 3,000): a server that is down, slow or refuses only costs that prompt its
  documents. The reason goes to stderr.
- `folder`, `top_k`, `min_score`, `min_ratio`, `max_chars` go to `ragdown_context` as given; left out,
  the folder's and the server's apply. `folder` is for bare `/mcp` only.
- `tool`: only behind an aggregate such as mcp-router that lists several `<server>__ragdown_context`.
  One alone is found by listing.

Each OpenCode session is a ragdown session (`opencode:<id>`), so a section is added once per session,
and a compaction resets that so it can be added again. It works on OpenCode 2 (`setup` and
`ctx.session.hook`) and OpenCode 1 (`chat.message`).

## Folders

`serve` treats every top-level directory of `RAGDOWN_DOCS_DIR` as a **folder**, found as it
appears; the directories inside one are **subfolders**. All folders share one index, one model and
one watcher, but each is its own MCP server at `/mcp/<folder>`, named `ragdown-<folder>`, and sees
only its own documents: paths in and out are relative to it (`backups.md`, not `work/backups.md`), and
`ragdown_read_doc` refuses one that leaves it.

A folder's settings are edited under **Settings → Folders** and kept in the server's
[database](#your-data), under the folder's name. Nothing is written into the folder:

- `title` is shown in the web UI and the server's instructions; it defaults to the directory name.
- `mcp` defaults to **false**. A folder is **human-only** until someone turns it on: indexed and
  searchable in the web UI, but no endpoint, no recall hits and no hook context. `/mcp/<folder>`
  answers a human-only folder with the same 404 as a missing one.
- `hook` holds the folder's own `ragdown_context` defaults: any of `top_k`, `min_score`, `min_ratio`
  and `max_chars`. One it leaves out is the server's `RAGDOWN_HOOK_*` value, and an argument on the
  call still wins over both. It is read on each call, so an edit applies without a restart.

The directories on disk decide which folders there are. One the server has no settings for has the
defaults, with MCP off. So a directory renamed outside the server is a new folder: rename it in the web
UI to keep its settings, or turn MCP on again. The settings of a folder that was deleted outside the
server are cleared within a minute, so a new one by the same name does not get them. Nothing is cleared
while the docs directory cannot be read or shows no folders at all, as when a volume is not mounted.

`stdio` reads a `.ragdown.json` at the root of its folder instead, on each call, and `serve` does not:

```json
{ "title": "Work notes", "hook": { "top_k": 6, "min_score": 0.75 } }
```

Bare `/mcp` is a 404 that says to pick a folder, unless the root is turned on: see
[Every folder at once](#every-folder-at-once). Markdown loose in `RAGDOWN_DOCS_DIR`, outside every
folder, is not indexed; the log and the web UI list it.

The web UI creates, edits, renames and deletes folders, and **Copy MCP config** on each one gives the
`claude mcp add` line and the JSON `mcpServers` entry for it. Under `RAGDOWN_READ_ONLY` a folder's
title, MCP switch and search defaults can still change — they are settings, not documents — but
creating, renaming and deleting cannot.

**New document** (the **+** beside Upload in a folder's list, or the button in an empty folder) asks
for a title and an optional subfolder, created if missing. It starts beside the open document, writes
`# <title>` to `<subfolder>/<title>.md`, and opens it in the editor. A name that is already taken
offers to open that document instead.

**Edit** on an open document swaps the preview for a Markdown source editor (CodeMirror, loaded on
first use), with a Write/Preview switch and Ctrl/Cmd+S to save. It edits the source, not rich
text, so wikilinks, embeds and front matter come back exactly as written. A save is made against
the version that was opened: if the file changed on disk meanwhile — in Obsidian, by an agent, by
`git pull` — the editor says so and asks whether to save over it or discard the edit, rather than
quietly losing either. Leaving with unsaved changes asks first.

A folder keeps an agent focused, not out: one token opens every folder with MCP on.

### Every folder at once

With `RAGDOWN_ROOT_MCP=true`, or **Serve every folder at /mcp** under **Settings → Server**, bare
`/mcp` is one MCP server, named `ragdown`, over every folder with MCP on. It saves setting an agent
up once per folder, and it is the only place an agent can make a folder.

```bash
claude mcp add --transport http ragdown http://localhost:3300/mcp \
  --header "Authorization: Bearer $RAGDOWN_TOKEN"
```

- The tools are the same, each with a `folder` argument, and paths stay relative to that folder
  (`folder: "work", path: "backups.md"`). `ragdown_read_doc`, `ragdown_backlinks`,
  `ragdown_remember`, `ragdown_write`, `ragdown_edit`, `ragdown_move` and `ragdown_delete` need
  one. `ragdown_recall`, `ragdown_list`, `ragdown_context` and `ragdown_stats` cover every folder
  when it is left out, and each result then names its folder: `[work] backups.md:7-9`.
- A folder is still its own: wikilinks resolve inside it, a move stays inside it, and its `hook`
  settings apply to a `ragdown_context` call that names it. A call that names none uses the
  server's defaults and keeps its own per-session memory.
- A human-only folder is not there: it is not searched, listed or counted, and naming it answers
  as a folder that does not exist would.
- `ragdown_folders` lists the folders. `ragdown_create_folder` makes one, with MCP on, and records
  that an agent made it, which the web UI shows as **Made by an agent**. Agents cannot rename or delete a folder.

Each folder's own `/mcp/<folder>` endpoint is unchanged, with no `folder` argument: an agent that
should see one folder is still pointed at that one.

### Subfolders

`/mcp/<folder>/<subfolder...>` narrows a folder's server to a subfolder, following the folder's MCP
setting:

```bash
claude mcp add --transport http work-alpha http://localhost:3300/mcp/work/projects/alpha \
  --header "Authorization: Bearer $RAGDOWN_TOKEN"
```

- `ragdown_recall` and `ragdown_context` search only files under it, and `path_prefix` narrows
  further inside it. Paths are relative to the subfolder.
- `ragdown_remember` writes into the subfolder itself; on a folder's own endpoint it writes into
  `<folder>/<RAGDOWN_NOTES_DIR>`.
- `ragdown_stats` counts the subfolder's files, chunks and part of the last sync, and
  `ragdown_context`'s per-session memory is kept separately for each endpoint.
- `ragdown_reindex` reports on the subfolder's documents, and `full: true` re-embeds only those.

A missing subfolder, a file, a symlink or a dot-folder is a 404.

### Obsidian

Open a folder as an Obsidian vault and both see the same documents:

- `.obsidian/`, `.trash/` and every other dot-folder are skipped, as is `.ragdown.json`.
- **Tags** from frontmatter (`tags: [a, b]` or `tags: a, b`) and inline `#tags` in the text (not in
  code) are indexed per document. `ragdown_recall`'s `tag` filter matches a tag and the tags nested
  under it: `project` finds `#project/alpha`. Every hit lists its document's tags.
- **Aliases** from frontmatter are found by keyword search and by wikilinks.
- **Wikilinks.** `ragdown_read_doc` takes a link target as well as a path — `Note`, `Note#Heading`,
  `sub/Note`, an alias — and resolves it the way Obsidian does, within the folder: an exact path,
  then a document whose name matches (the one beside the linking document, then the shortest path), then an
  alias. A heading narrows the text to that section. The web UI follows `[[links]]`, shows
  `![[embeds]]` and images, lists the documents that link to the open one, completes `[[` in the editor
  with the folder's documents, and rewrites the links to a document when it is renamed or moved.

Tags and aliases get their own columns; they are not added to the text that is embedded, which was
measured and made retrieval worse.

## Hooks in min-agent

A min-agent hook calls a tool on a connected MCP server,
so ragdown needs nothing beyond its MCP endpoint. Add a server under **Settings → MCP**:

```jsonc
{
  "id": "ragdown",
  "label": "Notes",
  "transport": "http",
  "url": "http://localhost:3300/mcp/work",   // a folder with MCP on
  // Stored as-is: min-agent does not expand env vars. Leave empty with SECURE_LOCAL_NET=true.
  "headers": { "Authorization": "Bearer <RAGDOWN_TOKEN>" },
  // The model has ragdown_recall; the context tool is for the hook only.
  "hiddenTools": ["ragdown_context"],
  "hooks": [
    { "id": "notes", "on": "beforeTurn", "tool": "ragdown_context", "inject": true, "maxTokens": 800,
      "args": { "prompt": "{{prompt}}", "session_id": "min-agent:{{session.id}}", "max_chars": 3000 } }
  ]
}
```

Before each turn the hook sends the user's message. `ragdown_context` answers with the sections
whose cosine similarity reaches `RAGDOWN_HOOK_MIN_SCORE`, wrapped in `<ragdown-context>`, or with
empty text, which min-agent treats as nothing to add. It skips:

- prompts under 12 characters and slash commands;
- sections it already returned for the same `session_id`, so a long chat pays for each document once.

`max_chars` of 3,000 keeps the block near min-agent's 800-token cap, so a section is not cut in the
middle. A hook that fails or takes longer than min-agent's 3 seconds only loses that turn's documents.

## Tools

| Tool | What it does |
| --- | --- |
| `ragdown_context` | For hooks: the sections related to a `prompt` as a `<ragdown-context>` block, or empty text. Filters by similarity, skips short prompts and slash commands, and never repeats a section for the same `session_id` until `reset: true` forgets what that session was given. `format: claude-code` wraps the block as a Claude Code hook's `additionalContext`. Takes `top_k`, `min_score`, `min_ratio` and `max_chars` to override the folder's `hook` settings and the `RAGDOWN_HOOK_*` defaults. |
| `ragdown_recall` | Hybrid search. Returns path, line range, heading breadcrumb, tags, similarity and the day the file last changed for each hit, and says when an agent wrote the document. Takes `top_k`, `path_prefix`, `tag`, `written_by: agent\|user`, `since`, `before`, `frontmatter`, `format: text\|json` and `max_chars`. |
| `ragdown_read_doc` | Reads a file, or a line range of one, straight from disk. Never clipped. Also takes a wikilink target (`Note#Heading`); see [Obsidian](#obsidian). Returns the text as it is in the file, under one line: `path:start-end of total (hash …)`. The hash is the first 12 characters of the file's SHA-256, which is what `base_hash` takes; the line also says when another document supersedes this one. |
| `ragdown_backlinks` | The documents that link to a `path` — by wikilink, alias or relative Markdown link — with the lines the links are on. Links in code are not links. |
| `ragdown_list` | Browses rather than searches. Returns a count, then one line per document: its path, title, tags, the day it last changed, the tool and session that wrote it if an agent did, what supersedes it, and its frontmatter `description`. Takes `path_prefix`, `tag`, `written_by: agent\|user`, `since`, `before`, `frontmatter`, `session_id`, `sort: path\|recent` and `limit`. |
| `ragdown_stats` | Folder, index size, embedder, role (primary or reader), whether a sync is running, and the last sync. The counts, the last sync included, are the endpoint's own documents: a folder's at `/mcp/<folder>`, those of every folder with MCP on at `/mcp`. A folder's endpoint names its folder rather than where the docs and the index are on disk. |
| `ragdown_remember` | Writes a new document (with frontmatter) under `RAGDOWN_NOTES_DIR` and indexes it before returning. Never overwrites a file, and returns the path it chose. `supersedes` lists the documents this one replaces, which search then skips; `session_id` is recorded as provenance. |
| `ragdown_write` | Rewrites a document at a `path`, or creates one, which gets `created_by: ragdown_write` (and the `session_id`) in its frontmatter. `text` replaces the whole file, which for an existing document needs `base_hash` — the `hash` `ragdown_read_doc` gave — so an agent never overwrites a version it has not read. `append: true` adds `text` at the end instead, or with `heading` at the end of that section. A file that changed since `base_hash` is not written. Returns the new hash, so the next change needs no read. |
| `ragdown_edit` | Changes part of a document at a `path` without sending the rest: each of `edits` swaps one exact passage (`old_text`) for another (`new_text`). A passage must match exactly, and once unless `replace_all: true`. The edits are made in order, and if any does not apply nothing is written. `base_hash` is optional, since the match already proves the passage is current. A passage that is not found is answered with the nearest one the document does have, to copy from. Returns how many passages were replaced and the new hash. |
| `ragdown_move` | Renames or moves a document, or a subfolder with everything in it, from `from` to `to`, and rewrites every wikilink and relative Markdown link that pointed at what moved. Returns the documents whose links it updated. Never overwrites what is already at `to`. |
| `ragdown_delete` | Deletes a document or a subfolder at `path`, for good: there is no trash. A subfolder that holds anything needs `recursive: true`, and then goes with its attachments too. Links to a deleted document are left as they are. With `base_hash` (the `hash` `ragdown_read_doc` gave), a document is deleted only if it has not changed since. |
| `ragdown_reindex` | Syncs now; `full: true` re-embeds the endpoint's documents (one folder's at `/mcp/<folder>`, every MCP-on folder's at `/mcp`) and leaves the rest searchable. The sync itself covers every folder, since there is one index, but the report counts the endpoint's own documents. |
| `ragdown_folders` | At `/mcp` only: the folders with MCP on, one line each with its name, title and how many documents it holds. |
| `ragdown_create_folder` | At `/mcp` only: makes an empty folder from a `name` and an optional `title`, with MCP on. Never overwrites, and the name follows the web UI's rules. |

The write tools (`ragdown_remember`, `ragdown_write`, `ragdown_edit`, `ragdown_move`,
`ragdown_delete`, `ragdown_reindex`, `ragdown_create_folder`) are not listed when
`RAGDOWN_READ_ONLY=true`. At `/mcp` every tool but `ragdown_reindex` also takes a `folder`: see
[Every folder at once](#every-folder-at-once).

### Documents as resources

Every endpoint serves its documents as MCP resources, by the template `ragdown://{folder}/{+path}`
from `resources/templates/list`. `resources/read` answers with the file's Markdown
(`text/markdown`), by the same rules as the web UI's [`document`](#graphql) query: only a document the index holds,
inside the folder, and on a folder's or subfolder's endpoint only one of its own. The folder is in
the URI even on a folder's own endpoint, and the path is the folder's, so one URI is one document
whichever endpoint handed it out. `resources/list` is empty, and there are no subscriptions.

`ragdown_remember`, `ragdown_write`, `ragdown_edit` and `ragdown_move` (for a document, at its new
path) put a `resource_link` to the document after their text, which stays first and as it was. A
host can collect those to show what a run wrote without reading the sentence before them:

```json
{
  "type": "resource_link",
  "uri": "ragdown://work/notes/2026-11-10-weekly-summary.md",
  "name": "notes/2026-11-10-weekly-summary.md",
  "title": "Weekly summary",
  "mimeType": "text/markdown",
  "annotations": { "audience": ["user", "assistant"], "lastModified": "2026-11-10T09:00:00.000Z" },
  "_meta": { "com.cubicecho/webUrl": "http://ragdown.lan:8080/f/work?doc=notes%2F2026-11-10-weekly-summary.md" }
}
```

`_meta["com.cubicecho/webUrl"]` is there only when `RAGDOWN_PUBLIC_URL` says where a browser
reaches the web UI; nothing is guessed from `PORT`. Neither address carries the token: a read sits
behind the same bearer as every other `/mcp` call, and the web link lands on the UI's token gate.
`ragdown_delete` and `ragdown_create_folder` link nothing.

Every tool an agent is offered costs it context on every turn, used or not: the twelve descriptions
together are about 15,000 characters, and `/mcp` adds two tools and a `folder` argument to those. `RAGDOWN_DISABLED_TOOLS` leaves out the ones you name.
`ragdown_context,ragdown_stats,ragdown_reindex` is a fair set to drop for an agent that only reads
and writes documents: the first is for hooks, and the other two are for whoever runs the server.
Keep `ragdown_context` on a server a hook calls.

## Configuration

Only `RAGDOWN_DOCS_DIR` is required. See [`.env.example`](.env.example).

| Variable | Default | |
| --- | --- | --- |
| `RAGDOWN_DOCS_DIR` | — | For `serve`, the directory holding the folders; for `stdio`, the one folder. Walked recursively. Dot-folders and `node_modules` are skipped, and symlinks are not followed. Indexes `.md`, `.markdown` and `.mdx`. |
| `RAGDOWN_DATA_DIR` | `~/.cache/ragdown/<hash of docs dir>` | The index, and under `serve` the database (`pg/`) that holds the settings saved in the web UI and the query log. Keep it and back it up: see [Your data](#your-data). `serve` and `stdio` on the same docs directory keep separate ones. |
| `RAGDOWN_MODELS` | `~/.cache/ragdown/models` | Model cache, shared by every folder. |
| `RAGDOWN_EMBEDDER` | `granite-small` | A local model — `granite-small`, `bge-small` or `embeddinggemma` — or `openai:<model>` (any OpenAI-compatible `/embeddings` endpoint, such as Ollama or llama.cpp), or `hash` (tests only). See [Choosing an embedder](#choosing-an-embedder). |
| `RAGDOWN_EMBEDDING_URL` / `_API_KEY` | OpenAI | For `openai:<model>`. |
| `RAGDOWN_THREADS` | half the cores | ONNX Runtime threads for the local model. |
| `RAGDOWN_WATCH` | `true` | Watch the folder; without a watcher, sync on start and on `ragdown_reindex` only. |
| `RAGDOWN_ROOT_MCP` | `false` | `serve` only. Serve every folder with MCP on as one server at `/mcp`, where agents can also make folders. See [Every folder at once](#every-folder-at-once). |
| `RAGDOWN_READ_ONLY` | `false` | Hide the write tools, and refuse uploads, deletes and folder changes other than settings. |
| `RAGDOWN_DISABLED_TOOLS` | none | Tools to leave out, by name and comma-separated, such as `ragdown_stats,ragdown_reindex`. They are neither listed nor callable. See [Tools](#tools). |
| `RAGDOWN_NOTES_DIR` | `notes` | Where `ragdown_remember` writes, relative to each folder (a subfolder endpoint writes into the subfolder). A relative path inside the folder, not a dot-folder. |
| `RAGDOWN_TEXT_LIMIT` | `2000` | Characters per hit in text output. Every cut names the `ragdown_read_doc` call that returns the rest. |
| `RAGDOWN_MAX_PER_DOCUMENT` | `0` | Most sections of one document a search returns and `ragdown_context` injects; the rest are filled from other documents. `0` is no cap. See [Design](#design). |
| `RAGDOWN_RECENCY_BOOST` | `0` | How far a recently changed document's sections rank up in a search that names nothing, in rank-1 shares halved every 180 days of the file's age. `0` is off; `0.05` is the measured value. See [Design](#design). |
| `RAGDOWN_FOLLOW_LINKS` | `0` | How many of a search's best hits have the wikilinks in their own section followed: each linked document's two closest sections are placed right after the hit, within its folder and under the search's filters. `0` is off. See [Design](#design). |
| `RAGDOWN_QUERY_LOG` | `false` | Log every search, hook call and `ragdown_read_doc`, for the web UI's **Settings → Usage**: under `serve` in the [database](#your-data), under `stdio` to `query-log.jsonl` in the data dir. Never sent anywhere. See [Design](#design). |
| `RAGDOWN_LAN_ADVERTISE` | `false` | `serve` only. Announce each MCP endpoint on the local network over mDNS (`_mcp._tcp`). See [Network discovery](#network-discovery). |
| `RAGDOWN_PUBLIC_URL` | — | Where a person's browser reaches the web UI, such as `http://ragdown.lan:8080`, which need not be the address an MCP client dialled. Unset, a write tool's link has no web address. See [Documents as resources](#documents-as-resources). |
| `RAGDOWN_HOOK_TOP_K` | `4` | `ragdown_context`: most sections per prompt. |
| `RAGDOWN_HOOK_MIN_SCORE` | the embedder's own | `ragdown_context`: lowest cosine similarity returned. Defaults to the `MIN_SCORE` of the embedder in use (`0.8` for the default one), so leave it unset unless you measured a better number. |
| `RAGDOWN_HOOK_MIN_RATIO` | `0.95` | `ragdown_context`: lowest share of the best hit's similarity a hit may have and still be injected; `0` disables it. Being a ratio, it carries across embedders as `MIN_SCORE` does not. See [Design](#design). |
| `RAGDOWN_HOOK_MAX_CHARS` | `6000` | `ragdown_context`: most characters per prompt. |
| `DATABASE_URL` | — | `serve` only. A `postgres://` URL, Postgres 18 or later, to keep the settings saved in the web UI and the query log in instead of `RAGDOWN_DATA_DIR`. See [Your data](#your-data). |
| `PORT` | `3000` | `serve` only. The HTTP port. |
| `HTTP_KEEP_ALIVE_TIMEOUT_MS` | `75000` | `serve` only. How long an idle client connection is kept open. Above the 60 s nginx and ALB hold theirs; raise it behind a proxy that holds longer. `0` never closes one. |
| `RAGDOWN_TOKEN` | — | `serve` only. The bearer token `/mcp`, `/mcp/<folder>` and the web UI's `/graphql` and `/api/file` require. A 2026-07-28 `server/discover` at `/mcp` or `/mcp/<folder>` is answered without it: see [Network discovery](#network-discovery). |
| `SECURE_LOCAL_NET` | `false` | `serve` only. Skip the token on a trusted network. `serve` refuses to start with neither. |

Under `serve`, the embedder, watching, the `/mcp` root, the characters per hit, the sections per
document, the query log, advertising on the LAN, the public address and the four `ragdown_context` defaults can also be changed while the server runs, under **Settings → Server** in the web UI. What
is saved there is kept in the [database](#your-data) and wins over the variable of
the same setting, at once and after every restart, until it is cleared there; the variable is the
value it goes back to. A new embedder is loaded first (so one that cannot load changes nothing),
then the index is rebuilt with it in place. With no minimum score saved or set, the floor follows
whichever embedder is in use. The docs directory, read-only and the token stay variables only, and
`stdio` reads the variables alone.

## Your data

Your documents are the Markdown files, and nothing else holds them. `serve` also keeps a small
database, with the settings saved under **Settings → Server**, each folder's own and, while it is on,
the [query log](#design):

- **By default** it is [PGlite](https://pglite.dev), Postgres inside the server's own process, in
  `pg/` under `RAGDOWN_DATA_DIR` (`/data` in the image). It adds about 260 MB of memory.
- **With `DATABASE_URL`** it is that Postgres, 18 or later. Give each server a database of its own:
  the settings are one row, so two servers on one database share them, each reading at its start
  what the other saved, and they write one query log. Add `?sslmode=require` to the URL for TLS.
  Percent-encode `/`, `#`, `?` and `@` in the password: `/` is `%2F`.

The rest of the data directory is the index, which can be deleted at the cost of a rebuild. The
database cannot, so put the directory on a volume.

**One server per data directory.** PGlite allows one process. A second `serve` on the same data
directory refuses to start and names the one that has it; before 7.0 it ran as a reader of the
index. To run two, set `DATABASE_URL` on both. `stdio` does not open the database, so any number of
those can run beside a `serve`. The holder keeps `pg.lock` in the directory. A server that was killed
leaves it behind, and the next start takes it over by itself, after 15 seconds when it cannot tell
sooner, as in a container.

**Back it up.** For PGlite, stop the server and copy the directory:

```bash
docker compose stop ragdown
docker compose cp ragdown:/data/pg ./ragdown-pg-backup
docker compose start ragdown
```

To restore it, move the database that is there out of the way, copy the backup in, and give it to
`node`, the user the server runs as:

```bash
docker compose create ragdown   # on a new machine; changes nothing where the container exists
docker compose stop ragdown
docker compose run --rm --user root ragdown sh -c 'if [ -e /data/pg ]; then mv /data/pg "/data/pg-$(date +%s)"; fi'
docker compose cp ./ragdown-pg-backup ragdown:/data/pg
docker compose run --rm --user root ragdown chown -R node:node /data/pg
docker compose start ragdown
```

For Postgres, `pg_dump -Fc "$DATABASE_URL" > ragdown.dump`, and `pg_restore` into an empty database.

**There is no downgrade.** Take a backup before an upgrade: an older version refuses to start on a
database that a newer one has migrated.

`GET /healthz` is 503 while the database does not answer, and the image's health check asks it.

## Commands and HTTP

`node server/cli.ts <command>`: `stdio` (the MCP server a client launches) or `serve` (HTTP; the
image runs the same server from `server/index.ts`). Searching, indexing and stats are MCP tools, not commands.

`serve` exposes these routes:

| Route | Auth | |
| --- | --- | --- |
| `GET /healthz` | none | `{ ok, version }`: 200 while the database answers, 503 while it does not. The reason is in the log. |
| `POST /graphql` | bearer, except `status` | The status, the server settings, the folders, the documents and the query log. See [GraphQL](#graphql). |
| `/mcp/<folder>[/<subfolder...>]` | bearer | Streamable HTTP MCP, stateless, for a folder with MCP on: 2026-07-28 clients per request, 2025-era clients without sessions. 404 otherwise. A `server/discover` at `/mcp/<folder>` needs no token. See [Folders](#folders). |
| `/mcp` | bearer | The same over every folder with MCP on, while `RAGDOWN_ROOT_MCP` is on. 404 otherwise. A `server/discover` needs no token while it is served. See [Every folder at once](#every-folder-at-once). |
| `GET /api/file?path=` | bearer | Any file inside a folder — an image, a PDF — as raw bytes, sandboxed and `nosniff`. Never a dot-path or a symlink out. |
| `GET /*` | none | The web UI from `web/dist`, with `index.html` for any other path. |

The `path` of a file includes its folder: `work/img/a.png`.

The web UI asks for the token once and keeps it in the browser's local storage. Its static files
hold no documents, so they need none; every document it shows comes from the bearer routes. It is built
by `npm run build` (the image does this) and only `serve` serves it.

### GraphQL

`/graphql` takes a `POST` with a JSON body, `{ query, variables? }`:

```bash
curl localhost:3300/graphql -H 'content-type: application/json' \
  -d '{"query":"{ status { version ready index { files chunks syncing } } }"}'
```

- **`status`** needs no token and answers while the model loads, with `ready: false` and a null
  `index`.
- **`effectiveServerSettings`** is the settings in effect, the ones `saved`, and what the `env`
  says.
- **`saveServerSettings(changes: …)`** saves settings over their variables and applies them at once.
  One left out is kept, and `null` gives a value back to its variable.
- **`folders`** is every folder: its `name`, `title`, `mcp` switch, own `hook` defaults, `mcpPath`,
  `files` and `chunks`, and in `createdBy` the tool an agent made it with. **`looseFiles`** is the
  Markdown outside every folder, which is not indexed.
- **`createFolder(name, title, mcp, hook)`** makes a folder.
- **`updateFolder(name, changes: { name, title, mcp, hook })`** changes a folder's settings, or renames
  it with `name`. What is left out is kept. Inside `hook`, `null` takes the folder's own value away.
- **`deleteFolder(name, confirm)`** deletes a folder and everything in it. It is refused unless
  `confirm` repeats the name. **`deleteLooseFile(name)`** deletes one of the `looseFiles`.
- **`documents(folder)`** is every indexed document, of one folder or all, without its text.
  **`document(path)`** is one with its text, read from disk, and its `hash` (SHA-256 of the bytes on
  disk).
- **`searchDocuments(folder, query, tag, topK)`** is hybrid search in one folder, human-only ones
  included. `topK` is 10 when left out, and at most 50.
- **`documentContext(folder, prompt, …)`** is the block `ragdown_context` would add to a prompt in a
  folder, or null. It remembers no session and is not logged, so it answers the same each time.
- **`resolveLink(from, link)`** is what a wikilink in the document `from` points at, within its
  folder, or null. **`backlinks(path)`** is the documents that link to one, with the lines.
- **`writeDocument(path, text, overwrite, baseHash)`** writes a `.md`, `.markdown` or `.mdx` file of up
  to 4 MiB in an existing folder, somewhere the indexer reads (no `..`, dot-folders, `node_modules` or
  symlinked folders), and creates its subfolders. A file already there is refused without `overwrite`.
  An edit sends the `hash` it was opened at as `baseHash` instead, and is refused if the file has
  changed or gone since. Saved over a CRLF file, the text keeps CRLF.
- **`moveDocument(from, to)`** renames or moves a document or a subfolder within its folder. Every link
  in the folder that pointed at it, wikilinks and relative Markdown links, its own included, is
  rewritten to follow it, with the shortest target that still resolves.
- **`deleteDocument(path)`** deletes a document.
- **`usage`** is the query log summed up for **Settings → Usage**: whether it is `enabled`, the
  `searches`, the `gaps` (queries whose best hit was under the minimum score), how often the `hook`
  injected, and the `documents` read most, with how many `reads` followed a search that showed them.
  **`clearQueryLog`** empties the log. A `stdio` process's records are in its own file, not here.
- **`queryLogs(where, orderBy, limit, …)`** is the log's records themselves, with `queryLog` for one,
  and `queryLogsAggregate` and `queryLogsGroupBy` to count them. One made a moment ago may not be
  there yet.

A `path` includes the folder: `work/notes/a.md`. A write answers after the index has synced, so the
next `documents` already shows it. `RAGDOWN_READ_ONLY` refuses every mutation but `updateFolder`
without a new name, since a folder's settings are not documents, and `clearQueryLog`. These are for
the web UI; agents write with `ragdown_remember`, `ragdown_write` and `ragdown_edit`.

Everything but `status` needs the bearer token, reading the schema included. An error says what it is
in `extensions.code`: `UNAUTHENTICATED`, `FORBIDDEN` (a read-only server, or a mutation that is not
offered), `NOT_FOUND`, `BAD_USER_INPUT` (a value that is not valid, a path outside a folder, a
`confirm` that is not the folder's name, or an embedder that cannot load), `CONFLICT` (a write over
what is on disk, a folder's name that is taken, or a new embedder in a process
that does not own the index), `QUERY_TOO_COMPLEX`,
`DRIZZLE_LIMIT_EXCEEDED` (a page over the maximum), `GRAPHQL_PARSE_FAILED` (a syntax error),
`GRAPHQL_VALIDATION_FAILED` (a query that does not fit the schema), `OPERATION_RESOLUTION_FAILURE`
(several operations and no `operationName` that picks one), `BAD_REQUEST` (a body that is not a
GraphQL request), or `INTERNAL_SERVER_ERROR`, whose reason is only in the log. A document's `CONFLICT`
says which in `extensions.reason`: `changed` for an edit to a version that is no longer on disk,
`exists` for a path that is taken.

Web pages on other origins cannot use it: it answers no CORS preflight, and refuses the kinds of request
a browser sends without one.

## Network discovery

A 2026-07-28 client can ask an MCP endpoint what it is before it holds the token: a single
`server/discover` POST to `/mcp/<folder>` (a folder with MCP on, not a subfolder of one), or to
`/mcp` while the root is served, is answered without one. The answer is what the server
declares to any client: its protocol versions, capabilities, name and instructions, never a
document. Every other request there without the token, a 2025-era one, a batch, a `GET`, a body
that is not JSON or is over 64 KiB, and any other path, is a 401 that does not say whether a
folder is there.

**Advertise on the local network** (`RAGDOWN_LAN_ADVERTISE=true`, or the switch under
**Settings → Server**; off by default) announces each of those endpoints over mDNS, so tools such as
[mcp-router](https://github.com/cubicecho/mcp-router) can find them without being given each URL.
Every folder with MCP on is an `_mcp._tcp` service named `MCP Ragdown on <hostname>: <folder>`, and
`/mcp` is one named `MCP Ragdown on <hostname>` while the root is served. An announcement carries
the endpoint's path and port, and names the `Authorization` header when a token is needed, never the
token. A human-only folder is not announced.

A change to that setting, to the root or to a folder, made in the web UI or by an agent, updates the
announcements at once. A folder made or changed directly on disk is picked up at the next such
change, or a restart. The server says goodbye when it stops. Only `serve` advertises; `stdio` has no
HTTP to find.

mDNS needs multicast, which Docker's default bridge network drops: in a container, use
`network_mode: host` (the commented line in [`docker-compose.yml`](docker-compose.yml)) for the
announcement to reach the LAN. With host networking the `ports:` mapping no longer applies and the
server listens on `PORT` (3000) on the host itself.

## Upgrading to 10.0

- **The `/api` routes for folders and the query log are gone**, for fields of [`/graphql`](#graphql),
  with the same token:

  | Route | Now |
  | --- | --- |
  | `GET /api/folders` | `folders` and `looseFiles` |
  | `POST /api/folders` | `createFolder` |
  | `PATCH /api/folders/<name>` | `updateFolder` |
  | `DELETE /api/folders/<name>?confirm=<name>` | `deleteFolder`, with the name again in `confirm` |
  | `DELETE /api/loose?name=` | `deleteLooseFile` |
  | `GET` and `DELETE /api/query-log` | `usage` and `clearQueryLog` |

  Names are in camel case: `mcp_path` is `mcpPath`, and `top_k` is `topK`. `deleteFolder` answers with
  the name alone, without what the sync removed. `GET /api/file` stays.

## Upgrading to 9.1

- **The query log moves** from `query-log.jsonl` and `query-log.jsonl.1` in the data directory into
  the database. The first `serve` imports the newest 10,000 records, whether or not the log is on,
  and renames the files to `query-log.jsonl.imported` and `query-log.jsonl.1.imported`. A script
  that reads the file under `serve` finds nothing new in it.
- **The renamed files still hold the old queries.** Clearing the log under **Settings → Usage** does
  not touch them: delete them once you do not need them.
- **`stdio` keeps its file.** When it shares a data directory with `serve`, its searches no longer
  show under **Settings → Usage**.

## Upgrading to 9.0

- **The `/api` routes for documents are gone**, for fields of [`/graphql`](#graphql):

  | Route | Now |
  | --- | --- |
  | `GET /api/docs` | `documents` |
  | `GET`, `POST` and `DELETE /api/doc` | `document`, `writeDocument` and `deleteDocument` |
  | `POST /api/move` | `moveDocument` |
  | `GET /api/search` | `searchDocuments` |
  | `GET /api/resolve` | `resolveLink` |
  | `GET /api/backlinks` | `backlinks` |

  `GET /api/file` stays. A script that uploads Markdown calls `writeDocument` with the same token.
- **Under `serve`, a folder's settings move** from its `.ragdown.json` to the [database](#your-data).
  The first start imports every folder's title, MCP switch, `created_by` and `hook`, and renames each
  file to `.ragdown.json.imported`, with any other keys still in it. In a docs directory it cannot
  write to, the files stay and are not read again. From then on, change a folder under
  **Settings → Folders** or, in 9.x, with `PATCH /api/folders/<name>`: a `.ragdown.json` written by
  hand does nothing.
- **A folder moved to another server**, or renamed on disk, does not bring its settings along: it
  starts human-only there.
- **`stdio` still reads `.ragdown.json`**, now with its `hook` defaults too. On a folder that `serve`
  has imported, it falls back to the defaults, until you copy `.ragdown.json.imported` to
  `.ragdown.json`.
- **To go back** to 8.x, stop the server and rename each `.ragdown.json.imported` back to
  `.ragdown.json`. Until then every folder has MCP off, and settings changed since the upgrade are
  lost. 8.x also refuses a database that 9.0 has migrated: restore the
  [backup](#your-data) you took before the upgrade.

## Upgrading to 8.0

- **The AI Catalog and the Server Cards are gone** (`/.well-known/ai-catalog.json`,
  `/mcp/<folder>/server-card` and `/mcp/server-card`). A client asks an endpoint what it is with
  `server/discover`, and finds it on the local network when [advertising](#network-discovery) is
  on. A client that found ragdown through the catalog needs each endpoint's URL.
- **The LAN announcement is one per endpoint**, not one for the server.
- **`GET /api/status` and `PATCH /api/settings` are gone**, for [`/graphql`](#graphql). Point an uptime
  monitor at `GET /healthz`. A script that reads the file and chunk counts asks for
  `{ status { index { files chunks } } }`, which needs no token either.

## Upgrading to 7.0

- **The settings saved in the web UI move** from `.ragdown-server.json` in the docs directory to
  the database in the data directory. The first start imports the file and renames it to
  `.ragdown-server.json.imported`. In a docs directory it cannot write to, the file stays and is not
  read again.
- **The data directory is no longer only an index.** If yours is not on a volume, or you delete it
  now and then, the saved settings go with it. Mount one at `/data` first. See
  [Your data](#your-data).
- **Two `serve` processes on one data directory** need `DATABASE_URL`. The second refuses to start
  without it.
- **To go back** to 6.x, stop the server and rename `.ragdown-server.json.imported` back to
  `.ragdown-server.json`. Settings changed since the upgrade are lost, and those
  changed on 6.x are not imported when 7.0 runs on the same data directory again.

## Upgrading from 4.x

5.0 splits the docs directory into folders, and nothing is migrated for you:

1. **Move loose Markdown into a folder.** Files directly in `RAGDOWN_DOCS_DIR` are no longer
   indexed by `serve`; the log and the web UI list them.
2. **Turn MCP on for each folder** agents should reach, under **Settings → Folders**.
   Every folder starts human-only.
3. **Point clients at `/mcp/<folder>`.** `/mcp` serves nothing unless `RAGDOWN_ROOT_MCP` is on (6.2 and
   later: [Every folder at once](#every-folder-at-once)). A 4.x scope URL
   `/mcp/<folder>/<sub>` keeps working once `<folder>` has MCP on.
4. **`RAGDOWN_NOTES_DIR` is relative to each folder**: `notes` now means `<folder>/notes`.

`stdio` is unchanged in use: it serves `RAGDOWN_DOCS_DIR` as one folder. Both modes rebuild their
index once on first start, for the new tag and alias columns.

## Design

**Chunks follow headings.** Every heading starts a section, and the section's breadcrumb
(`Backups › Restore`) is part of what gets embedded. That is how a paragraph that only says "run it
twice" is found by a question about restoring backups. A section longer than 1,500 characters
(about 400 tokens, inside the window of every embedder here) is packed paragraph by paragraph. Fenced code blocks are
never split. Line numbers refer to the original file, so a hit is always one `ragdown_read_doc`
call away from its surroundings.

**Hybrid retrieval.** Dense cosine search finds a paragraph that answers the question in different
words. BM25 full-text search finds an exact error string or flag name that an embedding blurs.
Both read the chunk with its breadcrumb in front, so a table of settings is still findable by the
name of the service its heading names and never repeats. Indexing the body alone cost 22 points of
top-1 recall on a benchmark of 210 questions, and left the fused ranking below dense search on its
own. Both return a pool, and reciprocal rank fusion (k = 60) merges them. Ranking uses the fused score.
Filtering uses cosine similarity, because a fused score is not comparable across queries.

**A query that names something leans on BM25.** A query holding a quoted command, a snake_case key,
a dotted or slashed path, a flag, a camelCase name, or a word mixing letters and digits is fused by
score instead: each side min-max normalised over its own pool, BM25 weighted 0.8. Rank fusion gives
the dense side an equal vote, and the dense side ranks a chunk *about* the name's topic above the
one chunk that holds it. On three generated corpora the chunk holding an identifier came first
26–36% of the time under RRF and 77–85% routed, and top-1 over all 270 questions rose 4–6 points,
with no question type worse. Plain prose (`up-to-date`, `e.g.`, `10:30`) is not routed. Weighting
every query towards BM25, or fusing every query by score, gained 1–3 points and cost table-cell
questions up to 10.

**Choosing an embedder.** `RAGDOWN_EMBEDDER` picks one of three local models. They were measured on
the same benchmark — 30 generated runbooks, 210 questions with a known answering section, identical
chunks throughout — so only the model differs. Top-1 is how often the right section ranked first;
the timings are one 8-thread laptop CPU indexing that corpus and embedding one query.

| `RAGDOWN_EMBEDDER` | Model | Dim | Top-1 | Recall@5 | Index | Per query | `MIN_SCORE` |
| --- | --- | --- | --- | --- | --- | --- | --- |
| `granite-small` (default) | granite-embedding-small-english-r2 | 384 | 85.7% | 100% | 3.6 s | 9 ms | `0.8` |
| `bge-small` | bge-small-en-v1.5 | 384 | 82.9% | 100% | 3.5 s | 9 ms | `0.7` |
| `embeddinggemma` | embeddinggemma-300m | 768 | 91.0% | 100% | 33 s | 260 ms | `0.6` |

`granite-small` is the default because it costs what `bge-small` costs — same dimensions, same
index, 9 ms a query — and was ahead of it on every measure here, though on 210 questions that gap
alone is not significant (p = 0.41). `embeddinggemma` is a real jump and a significant one
(p < 0.001), but 260 ms is paid on every search, and a hook searches every turn. Being the default
is also why `granite-small` is the model baked into the Docker image; the other two download on
first start. gte-small, snowflake-arctic-embed-s, mxbai-embed-xsmall, bge-base, granite's 149M
model and arctic-embed-m were measured too and beat the default on nothing — bigger was not better.

**Changing the model rebuilds the index, and `RAGDOWN_HOOK_MIN_SCORE` moves with it.** Cosine
is on each model's own scale, not a shared one. On the same corpus, the weakest on-topic question
and the strongest unrelated prompt ("weather in Paris", "a recipe for carbonara") scored:

| | on-topic (10th percentile) | unrelated (worst case) |
| --- | --- | --- |
| `granite-small` | 0.86 | 0.75 |
| `bge-small` | 0.70 | 0.60 |
| `embeddinggemma` | 0.68 | 0.53 |

The last column of the table above is the value that separates the two for each model, and it is
what `RAGDOWN_HOOK_MIN_SCORE` defaults to for that model. Borrow another model's number and the
hook either injects a pasta recipe into every prompt or drops the documents that answer the question:
a value left at `0.7` from `bge-small` lets `granite-small` answer "tell me a joke" with four
unrelated documents at 0.72. A floor at or under the model's unrelated score is flagged in the web UI's
settings, whether the variable or a folder's own settings set it, and the variable is also logged
at start. An `openai:`
model has no measured scale, so it gets the default model's number as a guess: set the variable.

**A second, relative gate under that one.** `RAGDOWN_HOOK_MIN_RATIO` drops a hit scoring less than
0.95 of the best hit for the same prompt, whatever `MIN_SCORE` let through. An absolute floor
answers "is this on topic at all"; the ratio answers "is this as on topic as the thing I already
found", and a chunk far below the best one is a distractor that costs accuracy, not just tokens.
Being a ratio it also survives a change of embedder, which `MIN_SCORE` does not. On the same
benchmark (`granite-small`, `min_score` 0.8, `top_k` 4, 210 questions plus 10 unrelated prompts):

| ratio | recall | chunks/prompt | off-topic chunks |
| --- | --- | --- | --- |
| `1.00` | 84.3% | 1.00 | 0.16 |
| `0.98` | 94.8% | 1.62 | 0.67 |
| `0.96` | 99.0% | 2.67 | 1.68 |
| `0.95` (default) | 99.0% | 3.17 | 2.18 |
| `0` (off) | 99.0% | 3.99 | 3.00 |

Recall is flat from 0.96 down, so the default sits one step below the knee rather than on it: 0.95
keeps everything an ungated hook found while still cutting a fifth of the injected chunks.

**A quoted name passes both gates.** The hook re-sorts by cosine, so better fusion alone barely
reaches it: a chunk that holds the exact command a prompt quotes can sit below `MIN_SCORE`, since
everything around the name is prose the prompt does not share. So the best-ranked candidate holding
a name the prompt quotes — whole, case-insensitively — is injected first whatever its cosine, and
the gated hits follow it. Only one, and only a strong name: a plain word in backticks
(`` `typescript` ``) or an unquoted version number does not count. On the three corpora the
identifier's chunk was injected for 4–10% of identifier prompts before and 100% after; the 270
questions were unchanged, for about 0.15 more chunks per prompt, and prompts quoting names no
document holds got nothing more.

**An alias passes both gates too.** A document's frontmatter aliases are in its first chunk's
lexical text and nowhere in the embedding, so a query that calls a document by an alias found the
right section first for under a third of questions. Search adds one rank-1 RRF share to every
candidate of a document whose alias the query holds — whole, case-insensitively, three characters
or more — and the hook injects the best-ranked such candidate whatever its cosine, as it does for a
quoted name. On three generated corpora, each document given a codename alias, the right section
came first for 83–85% of alias questions (98–99% in the top 8) and the hook injected it for 86–89%,
against 32–38%; questions by title were unchanged. A title needs no such help: it is in every
chunk's breadcrumb, embedded and indexed. A query routed to score fusion is not boosted.

**Sections per document, off by default.** A long document on the topic can fill every result with
its own sections. `RAGDOWN_MAX_PER_DOCUMENT` caps them: past the cap, a document's sections move
behind every other document's, so a short result fills from the next-best documents and a corpus
with too few still fills it. The hook applies the cap again after its cosine sort. On three
generated corpora a cap of 2 cut the hook's off-target sections by about a fifth (2.31–2.40 to
1.83–1.89 a prompt), at about 2 points of the right section in the top 8 (88.9–89.3% to
86.7%). It did not find more of the documents a question spread over several needed, and nor did
maximal marginal relevance at λ 0.9–0.5, so neither is on by default
([`diversity.ts`](scripts/bench/README.md)). Turn the cap on when one document crowds out the rest.

**Following links, off by default.** A question can need a document it does not describe: "what
is the first command of the procedure the outage was recovered with?" matches the incident, and
the incident links the procedure. `RAGDOWN_FOLLOW_LINKS` follows the wikilinks in the own section
of a search's best hits: each linked document's two sections closest to the query are placed right
after the hit that links it, with that hit's score and their own cosine. They obey every filter of
the search, and a link resolves within the hit's folder. On four generated corpora, following the
first hit took the procedure's steps from 0% to 37–43% of the top 8 and an upstream service's
section from 0% to 63–83% of the top 4 and 93–100% of the top 8, at 3–6 points of top 4 on the
other questions and none of first place or top 8. Raising the linked documents' scores instead
cost first place and found nothing. The hook gains nothing either way: it gates on each chunk's own
cosine, which a linked section's is not near
([`links.ts`](scripts/bench/README.md)). Turn it on for a vault whose notes lean on their links.

**Recency, off by default.** Two documents can say the same thing at different times, and only the
later one is still true. `supersedes` settles that when someone writes it; `RAGDOWN_RECENCY_BOOST`
is for a folder where nobody does. Under rank fusion, every section gains that many rank-1 shares,
halved for every 180 days since its file changed; a query routed to score fusion is not boosted.
On three generated corpora with an older copy of half the documents (its numbers changed, no
`supersedes`), 0.05 put the current section ahead of the stale one for 75–79% of questions against
38–43%, with the right section's first place and top 5 unchanged. It works as a tie-breaker, and
only as one: 0.1 cost one corpus 3 points of first place, 0.25 cost 8–18, and a 30-day half-life
gained no more than 180 days. 0.05 was chosen after the held-out corpora were seen, and the stale
copies differ from the current ones only in their numbers, which real notes rarely do
([`recency.ts`](scripts/bench/README.md)). Turn it on for a folder of notes that pile up rather
than get edited.

**The query log, off by default.** Search is tuned on generated corpora; `RAGDOWN_QUERY_LOG` (or
**Settings → Server**) records how it does on real ones. Each `ragdown_recall`, `ragdown_context`
and web search is a record — the query, its filters, each hit's path, lines, similarity and score,
the latency, and for the hook what every gate dropped — and each `ragdown_read_doc` is one more. It
holds queries, never document text, and is sent nowhere else. `serve` keeps the newest 10,000 records
in its database and removes older ones as it goes. Records are saved in the background, a moment
after the search was answered: a search never waits for one, a database that cannot take them loses
them and says so once in the server's log, and a crash loses the last quarter of a second. `stdio`
has no database: it appends JSON lines to `query-log.jsonl` in the data dir, which rotates at 10 MB
to one `.1` file, and those searches do not show in the web UI, even when `serve` shares the data
dir. **Settings → Usage** sums the database's records up: the gaps, the
share of prompts the hook injected into, and the reads that followed a search showing the same
document within 10 minutes. HTTP MCP has no session, so that last one is a hint that a hit was
used, not proof.

**Superseding a document.** A document whose frontmatter lists `supersedes:` hides the documents it names from
search and from hook context. Nothing is deleted or rewritten — the old file stays on disk and
`ragdown_read_doc` still opens it, saying which document replaced it, and the web UI
marks it superseded and links to the replacement. But a fact that changed stops coming back as
confident prose next to its replacement.

```markdown
---
title: "Embedder"
date: 2026-09-15
supersedes: ["2025-04-02-embedder.md"]
created_by: ragdown_remember
---
```

Paths are relative to the document's own folder, the way a Markdown link is, and one that climbs out of
the docs folder is ignored: frontmatter is data from a file, not a path the server should follow.
`ragdown_remember` writes the field for you from its `supersedes` argument and refuses a path that
names no document, so an agent that gets it wrong hears about it instead of believing it replaced
something. It also records `created_by: ragdown_remember` and the `session_id`, so a later reader —
person or model — can tell an agent's document from one the user wrote.

**Who wrote a document.** `created_by` and `session` are indexed with the document. Every search hit
from a document with `created_by` says an agent wrote it, in `ragdown_recall` and in the block
`ragdown_context` injects, so text an agent saved earlier does not come back looking like the user's
own. `written_by: agent` or `user` limits `ragdown_recall` and `ragdown_list` to one or the other,
and `ragdown_list`'s `session_id` finds what one conversation wrote. Both fields are frontmatter:
what a file says about itself, which anyone who can edit the file can change, not proof.
`ragdown_remember` and `ragdown_write` write them on a document they create, and `ragdown_write` keeps
them when it replaces one. A document the user wrote stays the user's however an agent edits it.

**When a document changed.** `since` and `before` limit `ragdown_recall` and `ragdown_list` to the
documents whose file last changed in that window, as every hit and list line shows it: `since` on or
after, `before` strictly before. Each is an ISO date (`2026-12-01`, UTC midnight) or date and time
(`2026-12-01T09:00:00Z`, UTC when it names no zone); anything else is refused, naming the argument. Like every filter, they are
part of the query both retrievers run, so a document they leave out never takes a place in the result.

**Filtering by frontmatter.** Every top-level frontmatter key is indexed with its values, so
`frontmatter: {status: "draft", project: "alpha"}` limits `ragdown_recall` and `ragdown_list` to the
documents whose frontmatter has every pair. Keys and values compare case-insensitively; a list value
(`project: [alpha, beta]` or a block of `- alpha` lines) matches any of its items, and a nested map
matches nothing. Only equality: no ranges or "has this key". The fields are filters, never embedded or
searched as text. They have a column of their own (index layout v6), so an index built before
it rebuilds itself once on first start.

**What a document is, before reading it.** A frontmatter `description` (one line, or a YAML block)
is indexed as metadata and shown by `ragdown_list`, so an agent browsing a folder can choose what to
read from more than a title. Like tags and aliases it is never added to the embedded text.

**The index is derived data.** `meta.json` records the embedder and chunker version, and a
mismatch drops and rebuilds the index instead of migrating it. Syncs are diffs:

1. Files whose size and mtime are unchanged are skipped without being read.
2. A content hash decides whether a changed file is re-embedded.
3. Files gone from disk are dropped.

A file's chunks are replaced with one delete and one add. Syncs never overlap: changes that arrive
during a sync share one follow-up. The watcher debounces for 750 ms and falls back to polling
every 60 s where recursive `fs.watch` fails.

**One primary per index.** Several Claude Code windows on the same folder must not all index it, and
neither must two `serve` processes that share a data directory and a Postgres.
The process that binds `<data dir>/primary.sock` is the primary: it indexes and watches. The others
are readers. They search the same LanceDB table (which sees the primary's commits) and forward syncs to the primary. Holding the socket *is* the lock. A crashed primary
leaves a socket nobody listens on, and the next process takes it over; readers retry every 30 s.

**Searches never wait for indexing.** The first index of a large folder takes minutes, so until it
finishes, searches answer from whatever is indexed so far. `ragdown_stats` shows `syncing`.

**Why TypeScript, not Rust.** The plan allowed a Rust/napi port if it paid for itself. It does
not. Measured on an i9-13900H:

| | |
| --- | --- |
| Model load (warm cache) | ~300 ms |
| Query embedding | ~23 ms |
| First index, 105 files / 1,919 chunks | 180 s (~11 chunks/s) |
| Re-sync with nothing changed | ~40 ms |

Almost all indexing time is the ONNX Runtime forward pass, which is native C++. Tokenizing takes
about 1 ms a chunk, and raw `onnxruntime-node` without transformers.js measured the same
throughput. A Rust port would call the same kernels. Two changes did help, and neither depends on
the language:

- **Batch chunks by length.** A batch is padded to its longest member.
- **Use half the cores.** Four threads beat eight on this P/E-core CPU.

For faster indexing, switch the embedder to a GPU-backed `openai:<model>` endpoint.

## Development

```bash
npm run typecheck && npm run lint && npm test
npm run build            # the web UI, into web/dist
npm run dev:web          # Vite on :5173, proxying /api and /graphql to a `serve` on :3000
```

The server is in `server/`, in one folder per concept, and its tests are in the same folders of
`tests/`. `src/cli.ts`, the entry before the server moved, still works: it only starts
`server/cli.ts`.

The web UI in `web/` is React, TanStack Query and Router, Tailwind and shadcn components from the
[cubeui](https://cubicecho.github.io/cubeui) registry (`npx shadcn add @cubeui/<name>` from `web/`).

The tests run against real LanceDB, the real socket, and MCP in-process and over real HTTP, every MCP
test once on each protocol era (2026-07-28 and 2025, `BOTH_ERAS` from `@cubicecho/mcp-host/testing`).
They use the `hash` embedder, so they need no model download.

The numbers quoted in [Design](#design) come from [`scripts/bench`](scripts/bench/README.md) — the
embedder comparison, the threshold and drop-off sweeps, the RRF check, and the retrieval and
answer-accuracy runs against a synthetic corpus. They are too slow for CI and some need a local LLM,
so they are run by hand; that README says how, and what each one found.
