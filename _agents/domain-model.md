# Domain model

What mcp-ragdown is made of: its concepts, who may change them, and what always holds. This file
describes the code **as it is on this branch**, not as it should be. The one exception is a word the
owner has chosen and the code does not use yet: its entry says what the code still calls it. Known
defects are items in [todos.md](todos.md), named here where they affect a concept. Use these terms in
code, tests, docs and reviews.

Code is named as a path from the repo root or as `path::Symbol`, so tools can follow it.

## Purpose

mcp-ragdown lets agents find and write a person's Markdown documents, while the files stay the only
truth. Why it is built this way is in the [README](../README.md#design); where the code is, in
[AGENTS.md](../AGENTS.md#layout).

## Flow

```mermaid
flowchart LR
  files[Markdown files] -->|sync| indexer[Indexer]
  indexer -->|split into chunks, embedded| index[(Index)]
  index -->|search| hits[Hits]
  hits --> agent[Agent or web UI]
  hits -->|gates, session memory| block[Context block]
  block --> hook[Hook]
  files -->|read| agent
  agent -->|write, then a sync| files
```

- **Indexing.** `server/indexing/indexer.ts::Indexer` compares the files with the index, splits each
  changed document with `server/documents/chunk.ts::chunkMarkdown`, embeds the chunks and gives them
  to `server/indexing/store.ts::Store`.
- **Searching.** A query goes to the index, never to the files, and does not wait for a sync.
- **Reading.** The text always comes from the file, never from the index, so it is current during a
  sync. The web UI and the MCP resources open only documents the index holds, so a new file is not
  there until a sync has indexed it. `ragdown_read_doc` opens a path whether or not the index holds it,
  and uses the index only to resolve a wikilink and to say what supersedes the document. It also opens
  files that are not documents, which is a bug (B3).
- **Writing.** A write changes the file, then waits for a sync before it answers.
- **Settings.** The server settings and each folder's settings are neither files nor index. They are in
  the database, and only `serve` has one.

A call to an endpoint goes through a scope, or through the all endpoint, to the engine. The engine
knows one index and one docs dir; which folder a caller sees is decided above it.

## Actors

Who can change things, and through what. A row says what the code allows, read from its checks.

| Actor | Is | Reaches the system through | May change |
|---|---|---|---|
| Operator | Whoever starts the server | Environment variables and flags, read once at start | Everything the server is configured with. Only the operator sets the docs dir, read-only, the disabled tools and the token |
| Person in the web UI | Anyone with the token, or anyone at all under `SECURE_LOCAL_NET` | `/api` and `/graphql` | Documents, folders and their settings, loose files (delete only), the server settings, the query log (clear only) |
| Person in the web UI, on a read-only server | The same | The same | A folder's title, MCP switch and hook defaults, and the query log. No document, no server setting, and no making, renaming or deleting of a folder |
| Person or tool editing files | An editor, Obsidian, `git pull` | The disk | Any file. The index follows at the next sync |
| Agent on a folder | An MCP client at `/mcp/<folder>`, at a subfolder of it, or over `stdio` | The MCP tools, and the documents as resources (`ragdown://`), which only read | Documents and subfolders in its scope, and the index (reindex). On a read-only server, none of them |
| Agent on the all endpoint | An MCP client at `/mcp`, while it is served | The same. A call that reads or changes one document names its folder. A search, a listing, a context call and the stats cover every folder with MCP on unless one is named, and a reindex always covers them all | The same, in every folder with MCP on. It may also make a folder, but not rename, delete or configure one |
| Hook | A client's script that runs before each turn | `ragdown_context` | Its session's memory |
| Primary | The process that owns the index | The files and the index | The index |
| Reader | Another process on the same index | The primary's socket | The files, for its own clients. It asks the primary to sync the index |
| Caller without the token | Anyone who can reach the port of a server that requires the token | `/healthz`, the `status` query, the web UI's static files, and `server/discover` at a folder's endpoint or the all endpoint | Nothing |

- While the query log is on, every search, hook call and `ragdown_read_doc` adds to it. Opening a
  document in the web UI, or as a resource, does not.
- Under `SECURE_LOCAL_NET` a server does not require the token, even when one is set: every caller
  counts as having it, on the MCP endpoints too.
- One token opens every endpoint. A folder's endpoint keeps an agent focused; it does not keep out an
  agent that holds the token.

## Lifecycles

### Document in the index

```mermaid
stateDiagram-v2
  [*] --> Indexed: added, by a sync
  Indexed --> Indexed: updated, when a sync finds another hash
  Indexed --> [*]: removed, when a sync no longer finds the file
```

A sync decides each event; see `server/indexing/indexer.ts::Indexer`. A file whose size and time are
the same is not read. One that was read and has the same content hash is **unchanged**. A rename on
disk is one document removed and another added.

**Superseded** is not a state of the document but a fact about the others: a document is superseded
while any indexed document names it in `supersedes`
(`server/indexing/store.ts::Store.supersededPaths`).

### Folder

```mermaid
stateDiagram-v2
  [*] --> HumanOnly: directory made on disk, or folder made in the web UI
  [*] --> McpOn: made by an agent on the all endpoint, or by a person with MCP on
  HumanOnly --> McpOn: mcp set to true, by a person
  McpOn --> HumanOnly: mcp set to false, by a person
  HumanOnly --> [*]: deleted, by a person
  McpOn --> [*]: deleted, by a person
```

The directory decides whether a folder exists, and the database holds its settings. The state is the
`mcp` value there, read on each request (`server/folders/folders.ts::Folders.find`); a folder with
nothing saved is human-only. When a folder is deleted or renamed on disk, the server clears the settings
saved under the old name, so a folder renamed there is human-only again
(`server/folders/folders.ts::Folders.forgetMissing`). Renaming it in the web UI keeps them.

An older version kept these settings in each folder's `.ragdown.json`. The first start that finds a
folder imports them, once (`server/db/import-folder-settings.ts::importFolderSettings`). A folder served
over `stdio` still reads its title and hook defaults from that file, and has no such state: running the
command on it is the opt-in.

### Process role

```mermaid
stateDiagram-v2
  [*] --> Primary: started, and the socket was free
  [*] --> Reader: started while a primary holds the socket
  Reader --> Primary: takeover, once the primary is gone
  Primary --> [*]: stopped
  Reader --> [*]: stopped
```

Holding the unix socket is what makes a process the primary
(`server/serving/primary.ts::claimSocket`). A reader tries to claim it on a timer. This allows for one
exception: two processes that take over the same dead socket at the same moment can both become the
primary, until one stops.

### Index at open

```mermaid
stateDiagram-v2
  state fits <<choice>>
  [*] --> fits: a process opens it
  fits --> Reused: built by the same embedder, chunker and layout
  fits --> Rebuilt: missing or different, and the process is the primary
  fits --> Refused: missing or different, and the process is a reader
```

`server/indexing/store.ts::Store.open` decides, from the meta file beside the table. **Rebuilt** means
the table is dropped and the next sync fills it from the files. A reader that is refused tries again
for some seconds before its start fails.

### Sync

```mermaid
stateDiagram-v2
  [*] --> Idle
  Idle --> Running: asked for
  Running --> Idle: finished
  Running --> RunningWithOneQueued: asked for again
  RunningWithOneQueued --> RunningWithOneQueued: asked for again
  RunningWithOneQueued --> Running: finished, and the queued one starts
```

A sync is asked for by a start, a takeover, a file change (or a timer, where the files cannot be
watched), a write, a folder deleted or renamed in the web UI, a change of the embedder there, a reindex
or a reader. The change of embedder refills the whole index. Everyone who asks during one sync shares
the one that follows it (`server/indexing/indexer.ts::Indexer.sync`).

### Session memory

```mermaid
stateDiagram-v2
  [*] --> Remembered: first context call that searches
  Remembered --> Remembered: more chunks given
  Remembered --> [*]: reset, by the hook
  Remembered --> [*]: evicted, as the least recently used past the limit
  Remembered --> [*]: process stopped
```

Memory is kept for each session in each scope, and separately for the all endpoint
(`server/documents/scope.ts::sessionKey`). It is never saved to disk.

### Server settings

```mermaid
stateDiagram-v2
  [*] --> FromVariable
  FromVariable --> Saved: saved in the web UI, or imported from an older version's file
  Saved --> Saved: saved again
  Saved --> FromVariable: cleared in the web UI
```

This is the lifecycle of one setting, not of the whole set. A saved value wins over its environment
variable (`server/core/server-settings.ts::applySettings`). The import runs once, while nothing was
ever saved (`server/db/import-settings-file.ts::importSettingsFile`).

## Invariants

What always holds, and the code that enforces it. A rule no code enforces is not listed.

### The index

| Invariant | Enforced by |
|---|---|
| If the index was built by another embedder, chunker or layout, then the primary shall rebuild it from the files and never migrate it. | `server/indexing/store.ts::Store.open`. Tests: `tests/indexing/indexer.test.ts`, `tests/indexing/store.test.ts`. |
| If a reader finds an index it cannot use, then it shall fail and leave the index as it is. | `server/indexing/store.ts::Store.open`. |
| A primary shall never run two syncs at once. | `server/indexing/indexer.ts::Indexer.sync`. Tests: `tests/indexing/indexer.test.ts`. |
| The indexer shall never index a dot-entry, `node_modules`, or anything reached through a symlink. | `server/indexing/indexer.ts::listMarkdown`. |
| While serving folders, the indexer shall never index a loose file. | `server/indexing/indexer.ts::listMarkdown`. Tests: `tests/serving/http.test.ts`. |
| While a document is superseded, a search shall never return it. | `server/indexing/store.ts::filterClause`. Tests: `tests/documents/scope.test.ts`. |
| If a new embedder cannot be loaded, then the server shall save nothing and keep the index. | `server/serving/change-settings.ts::createSettingsChanger`. |

### Documents

| Invariant | Enforced by |
|---|---|
| If a write or delete names a version (`base_hash`) the document no longer has, then the system shall change nothing. | `server/documents/scope.ts::Scope.writeDocument`, `server/documents/scope.ts::Scope.deleteDocument` and, for an append or edit, the read before it. Tests: `tests/serving/mcp-tools.test.ts`. |
| If an agent replaces a whole document without naming the version it read, then the system shall refuse. | `server/documents/scope.ts::Scope.write`. Tests: `tests/serving/mcp-tools.test.ts`. |
| When an agent remembers something, the system shall write a new document and never overwrite one. | `server/documents/remember.ts::writeRemembered`. Tests: `tests/serving/mcp-tools.test.ts`. |
| When an agent creates a document, the system shall record that an agent wrote it, unless the text already says who did. | `server/documents/provenance.ts::stampProvenance` and `server/documents/remember.ts::writeRemembered`. |
| If a write, edit, move or delete names a path the indexer would not walk to, then the system shall refuse it. | `server/documents/resolve-path.ts::resolvePath`. Tests: `tests/documents/resolve-path.test.ts`. `ragdown_remember` does not go through it yet (B4). |
| A move shall stay within its folder. | `server/documents/scope.ts::Scope.move` resolves both paths inside its scope. `server/graphql/documents.ts::moveDocument` compares the two folders. Tests: `tests/graphql/documents.test.ts`. |
| While the server is read-only, it shall change no document through any endpoint. | `server/serving/mcp-tools.ts::mcpServerFactory` leaves out the write tools. `server/serving/http-io.ts::assertWritable` refuses in the web UI's mutations and routes. Tests: `tests/graphql/documents.test.ts`, `tests/serving/http.test.ts`. |

### Access

| Invariant | Enforced by |
|---|---|
| If neither a token nor `SECURE_LOCAL_NET` is set, then `serve` shall not start. | `server/serving/bearer-auth.ts::assertAuthConfigured`. Tests: `tests/index.test.ts`. |
| If a caller names a human-only folder, then an MCP endpoint shall answer as it does for a missing one. | `server/serving/mcp-door.ts::mcpEndpoints` and `server/documents/root.ts::Root.scope`. Tests: `tests/serving/http.test.ts`, `tests/serving/mcp-tools.test.ts`. |
| The all endpoint shall never search, list or count a human-only folder. | `server/documents/root.ts::Root`, through its list of visible folders. Tests: `tests/serving/mcp-tools.test.ts`. |
| If the server requires the token and a caller does not have it, then an MCP endpoint shall answer `server/discover` and nothing else. | `server/serving/mcp-door.ts::mcpEndpoints`, by `server/serving/bearer-auth.ts::isAuthorized`. Tests: `tests/serving/http.test.ts`. |
| While a session is remembered, the hook shall never give it the same chunk twice. | `server/hook/hook-context.ts::hookContext`. Tests: `tests/serving/engine.test.ts`. |
| While the query log is off, the server shall record no query. | `server/usage/query-log.ts::QueryLog`. Tests: `tests/usage/query-log.test.ts`. |

### The database

| Invariant | Enforced by |
|---|---|
| The database shall hold at most one row of server settings. | `server/db/schema.ts::serverSettings`, by a unique column. Tests: `tests/db/client.test.ts`. |
| If a newer version has migrated the database, then `serve` shall not start. | `server/db/start-database.ts::startDatabase`. Tests: `tests/db/client.test.ts`. |
| While a running server holds the built-in database, a second one on the same data dir shall not start. | `server/db/data-dir-lock.ts::lockDataDir`. Tests: `tests/db/data-dir-lock.test.ts`, `tests/cli.test.ts`. |

## Glossary

### Documents and folders

#### Document

A Markdown file in one of your folders. The file is the only copy that counts; everything else is made
from it. Owner: `server/documents/scope.ts::Scope` for reading and writing;
`server/documents/document-paths.ts` for which names count. The index's view of one is
`server/indexing/store.ts::DocumentInfo`. One setting still says "note" (A3).

#### Attachment

A file in a folder that is not Markdown, such as an image or a PDF. Documents can link to it, but it is
never searched. Owner: `server/documents/attachments.ts::listAttachments`.

#### Docs dir

The one directory you give the server, which holds everything it can see. Owner:
`server/core/config.ts::Config`, as `docsDir`. It is the server's root. Some messages call it the
docs folder.

#### Folder

A top-level directory of the docs dir, with its own settings and its own address for agents. Links and
moves stay inside one. A server started for one folder alone has that folder as its docs dir. Owner:
`server/folders/folders.ts::Folders`; the second case is `single` mode. In
`server/documents/move.ts`, `isFolder` is true for a subfolder.

#### Subfolder

A directory inside a folder. It has no settings of its own, but an agent can be pointed at it alone.
Owner: none of its own; `server/documents/scope.ts::openScope` opens one as a scope.

#### Loose file

A Markdown file directly in the docs dir, outside every folder. It is not searched. The web UI lists
it, so that you can delete it there or move it into a folder yourself. Owner:
`server/folders/folder-directories.ts::looseFiles`.

#### Human-only

Said of a folder that agents cannot reach. Every folder a person makes starts this way, until someone
turns MCP on for it. Owner: `server/folders/folder-settings.ts::FolderSettings`, as `mcp`.

#### Link

A reference from one document to another, or to an attachment: a wikilink, or a relative Markdown link.
It is resolved within one folder, the way Obsidian does it. Owner: `server/documents/links.ts`.

#### Supersedes

What a document says to replace an older one. The older document stays on disk and can still be opened,
but searches and hooks no longer return it. Owner: `server/documents/chunk.ts::readSupersedes`. It is
not yet held to one folder: a document can hide one in another folder, which is a bug (B2). A move does
not rewrite it (B1).

#### Provenance

What a document says about who wrote it: the tool an agent used, and in which session. A document that
says nothing counts as written by you. It is a claim in the file, not proof. Owner:
`server/documents/provenance.ts::Provenance`; `created_by` and `session` in the frontmatter.

#### Version

What a document held at one moment. An agent or the web UI names the version it read when it writes, so
that nobody's newer change is lost. Owner: `server/core/content-hash.ts`; `base_hash` in the tools.

### Search

#### Section

A heading and the text under it, as you see it in a document. An agent can read one, or add to the end
of one. Owner: `server/documents/headings.ts::headingRange`.

#### Chunk

A piece of a document's text, which is what a search finds and returns. A short section is one chunk,
and a long one is split into several. Owner: `server/documents/chunk.ts::Chunk`. The README, the tools
and the web UI still say "section" for it in places (D1).

#### Index

What the server builds from the documents so that they can be searched. It can be deleted at any time,
and is made again from the files. Owner: `server/indexing/store.ts::Store`.

#### Embedder

The model that turns text into numbers, so that text with a similar meaning can be found. Changing it
rebuilds the index. Owner: `server/indexing/embedder.ts::Embedder`.

#### Sync

One pass that makes the index match the files: new and changed documents are indexed, and deleted ones
are dropped. Owner: `server/indexing/indexer.ts::Indexer.sync`.

#### Rebuild

Making the index again from nothing, for one scope or for everything. Owner:
`server/indexing/indexer.ts::Indexer.rebuild`; `server/indexing/store.ts::Store.open` when the old
index does not fit. The tool's name for it is a full reindex.

#### Hit

One chunk that a search returned, with where it is and how similar it is to the query. Owner:
`server/indexing/store.ts::Hit`.

### Agents

#### Endpoint

An address an agent connects to: one for each folder with MCP on, one for each of its subfolders, and
one for all of them together, while that is turned on. Owner:
`server/serving/mcp-door.ts::mcpEndpoints`.

#### Scope

The part of the documents one endpoint shows: a folder, or a subfolder. Paths are relative to it.
Owner: `server/documents/scope.ts::Scope`. The web UI's queries and mutations also open one over the
whole docs dir.

#### All

The one endpoint over every folder with MCP on, off unless you turn it on. There an agent searches all
of them at once, or names one. It names the folder of a document it reads or changes, and it can make a
new folder. Owner: `server/documents/root.ts::Root`. The code calls it the root (R18), and so do its
setting and variable, `root_mcp` and `RAGDOWN_ROOT_MCP` (A5).

#### Root

The top directory of whatever is being looked at: of a folder, of the scope an agent is on, or of the
whole server. Paths are relative to it. Owner: `server/documents/scope.ts::Scope`, as `root`; for the
server it is the docs dir.

#### Hook

A script in an agent's client that runs before each turn and asks the server for documents related to
the prompt. Owner: outside the server, in `integrations/`; its settings are in
`server/hook/hook-settings.ts::HookSettings`.

#### Context block

The text a hook adds to a prompt: the hits that are similar enough and that the session was not given
before. Owner: `server/hook/hook-context.ts::hookContext`.

#### Session

One conversation of an agent, by the id its client gives it. Owner:
`server/hook/session-memory.ts::SessionMemory` for what it was given; a document's `session` for what
was written in it.

### The server

#### Server settings

What you can change in the web UI while the server runs, such as the embedder. A saved setting wins
over its environment variable until you clear it. Owner:
`server/core/server-settings.ts::ServerSettings`, kept by `server/db/settings-store.ts`.

#### Database

Where the server settings and the folders' settings are kept. It never holds documents and, unlike the
index, it cannot be made again from the files. Owner: `server/db/client.ts::Database`.

#### Read-only

Said of a server that changes no document, whoever asks. Owner: `server/core/config.ts::Config`, as
`readOnly`.

#### Query log

An optional record of what was searched, returned and read, kept on your own disk. It is off by
default. Owner: `server/usage/query-log.ts::QueryLog`.

#### Announcement

What tells other programs on your local network that an endpoint is there. It is off by default. Owner:
`server/serving/discovery.ts::createLanAnnouncer`.

### Internals

#### Engine

The running state of one process: the embedder, the index and, in the primary, the indexer. Owner:
`server/serving/engine.ts::Ragdown`. Tool handlers in `server/serving/mcp-tools.ts` name a scope `rag`,
the usual name for the engine (R15).

#### Primary

The one process that writes the index and watches the files. Owner:
`server/serving/primary.ts::claimSocket`.

#### Reader

A process that searches an index another process writes. It is not read-only: it writes files. Owner:
`server/serving/engine.ts::Ragdown`, as `role`.

#### Takeover

A reader becoming the primary, because the old one is gone. Owner:
`server/serving/engine.ts::Ragdown`.

#### Mode

How the docs dir is laid out: `folders` under `serve`, `single` under `stdio`. Owner:
`server/core/config.ts::Mode`.

#### Session memory

The chunks each session was already given. Owner: `server/hook/session-memory.ts::SessionMemory`.

#### Refusal

An error the caller caused, with the HTTP status it is answered with. Any other error is the server's
own fault. Owner: `server/core/refusal.ts::Refusal`.

## Explain test

A person keeps documents in the folders of the docs dir. A sync by the primary splits each document
into chunks and puts them in the index, using the embedder. A person searches every folder in the web
UI. An agent connects to an endpoint, which shows it one scope, or to the all endpoint, which shows
it every folder that is not human-only. It searches the index for hits, reads the document around
one, and writes a new version of it, which the next sync indexes. A document that supersedes another
takes its place in searches. Before each turn, a hook sends the prompt and gets a context block,
without the chunks its session was already given. The server settings and the
folders' settings are in the database; the documents never are, and the index can always be rebuilt from
them.
