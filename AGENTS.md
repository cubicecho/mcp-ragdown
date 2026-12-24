# AGENTS.md — mcp-ragdown

mcp-ragdown is an MCP server over folders of Markdown files. It chunks the
files by heading, embeds the chunks into a local LanceDB index (granite-small on ONNX Runtime by
default), keeps that index in sync with the files, and serves hybrid search. Under `serve`, each
top-level directory is a folder with its own `/mcp/<folder>` server, human-only until MCP
is turned on for it, and with `RAGDOWN_ROOT_MCP` bare `/mcp` serves all of those at
once, each tool taking a `folder`; `stdio` serves the docs dir as one folder. The Markdown files
are the source of truth; the index is derived and disposable. The server's own state (the settings
saved in the web UI, each folder's included, and the query log) is in a database, which is neither: documents never go into it. Agents and hooks
reach the documents only through MCP tools (`ragdown_context` is the one a hook calls); `/graphql`
and the `/api` routes serve the web UI alone.

Read [`README.md`](README.md) first — it holds the design decisions this file only summarises.

## Commands

```bash
npm run typecheck        # tsc --noEmit
npm run lint             # biome check .
npm run format           # biome check --write .
npm test                 # vitest run — real LanceDB, hash embedder, no model download
npm run test:coverage    # the same, with v8 coverage of server/ into coverage/
npm run codegen          # the web UI's GraphQL types; typecheck, build and dev:web run it first
npm run build            # web UI into web/dist; npm run dev:web for Vite, proxying /api and /graphql
npm start                # stdio MCP server (needs RAGDOWN_DOCS_DIR)
node server/cli.ts serve # HTTP (needs RAGDOWN_TOKEN or SECURE_LOCAL_NET=true)
npm run db:generate      # write a migration into drizzle/ after a change to server/db/schema.ts
npm run db:migrate       # apply them to DATABASE_URL by hand; serve does it on every start
docker build -t mcp-ragdown .
```

CI (`.github/workflows/ci.yml`) runs lint, typecheck and tests, comments the tests' coverage on
the PR; runs the migrations and the database tests on a real Postgres; and boots the image. Release (`release.yml`) runs semantic-release on main and pushes an amd64 and arm64 image to GHCR and Docker Hub;
the Docker Hub credentials are organisation secrets, never files in this repo.

Run typecheck (server and web), lint and test before every commit.

## Layout

`server/` is grouped by concept, and `tests/` has the same folders. A Markdown file the index holds
is a "document" everywhere in the code; a "file" is anything on disk, attachments included.

- `server/index.ts`: boots `serve` and nothing else: config check, database, engine, listen, LAN
  announcement, shutdown on signals. The image runs it.
- `server/cli.ts`: `stdio`, and `serve`, which calls `index.ts`. `src/cli.ts` only imports
  `cli.ts`: MCP client configs still launch the old path, so removing it is a breaking change.
  Nothing else goes in `src/`.
- `server/documents/`: a document's text and where it lives.
  - `chunk.ts`: Markdown to heading-scoped chunks. Bump `CHUNKER_VERSION` whenever chunk
    boundaries or `embeddingText` change; existing indexes then rebuild themselves.
  - `document-paths.ts`: the one set of rules for which names are indexed; `resolve-path.ts` holds
    a client's path to them before a write, a delete or a download.
  - `links.ts`: Obsidian wikilink parsing and resolution within one folder. `headings.ts` and
    `attachments.ts` find a heading's lines and a folder's non-Markdown files.
  - `root.ts`: `Root`, the documents as bare `/mcp` sees them: every folder with MCP on. A call
    that names a folder is answered by that folder's `Scope`; search, listing, context and stats
    with no folder are answered across them.
  - `scope.ts`: `Scope`, the documents as one endpoint sees them (a folder, or a subfolder of one):
    recall, reading, writing, listing, stats. Paths in and out are scope-relative. It delegates to
    `remember.ts` (a new document), `provenance.ts` (the `created_by` a write records),
    `replacements.ts` (passages of a document swapped for new text) and `move.ts` (a move and the
    links it rewrites).
- `server/indexing/`: the derived index.
  - `embedder.ts`: `granite-small`, `bge-small`, `embeddinggemma`, `openai:<model>` and `hash`. An
    embedder's `name` is recorded in the index, so changing what a name produces means changing the
    name.
  - `store.ts`: the LanceDB table, the meta file, and hybrid search (dense + FTS, RRF, or BM25-led
    score fusion for a query that names something: `identifiers.ts`, which the hook uses too; an
    RRF boost for a document the query calls by an alias, `callsByAlias`). Bump
    `INDEX_VERSION` when the columns change. Tags, aliases and frontmatter `fields` have their own
    columns: never add them (or titles) to `embeddingText`. `filterClause` (search) and
    `matchesFilters` (listing) apply one `SearchFilters` the same way.
  - `indexer.ts`: diff sync, the single-flight sync queue, and the watcher.
  - `format.ts`: a hit as text for a prompt, and as JSON.
- `server/db/`: the server's own database, Drizzle on PGlite (`<data dir>/pg`) or on the Postgres
  `DATABASE_URL` names. Only `serve` loads it: `stdio` must never import it, since PGlite allows one
  process. Commit the migration with every change to `schema.ts`, and never edit one that is on main.
  - `client.ts`: `Database`, the same over both drivers (`pglite.ts`, `postgres.ts`).
  - `start-database.ts`: open, refuse a database a newer version migrated, migrate, import, in that
    order, with one server at a time doing it. A signal during a start gives it up through here.
  - `data-dir-lock.ts`: the lockfile that keeps a second process off the PGlite folder, which PGlite
    itself does not. A pid says nothing across containers, so the holder touches the file.
  - `settings-store.ts`: the one row of server settings; null is "the variable applies".
  - `query-log-table.ts`: the query log under `serve`. `append` only adds to a list in memory, and one
    background writer saves it: PGlite runs in the server's own thread, so never query it from a
    search or a hook call, awaited or not. `query-log-rows.ts` is its SQL, retention included; a
    delete from a PGlite table that keeps growing needs a `vacuum`, as nothing else reclaims it.
  - `import-settings-file.ts`: the one import of `.ragdown-server.json`, only while there is no row.
    A later table decides on its own whether it needs an import; never test for an empty database.
  - `folder-store.ts`: a row per folder, by name, and the record of the imports that have run.
  - `import-folder-settings.ts`: the one import of every folder's `.ragdown.json`. A docs dir that
    shows no folders may be an unmounted volume, so that is neither imported nor recorded.
  - `import-query-log.ts`: the one import of `query-log.jsonl`, recorded where the folders' is.
    `set-aside.ts` renames an imported file of the data dir or the server settings.
- `server/graphql/`: the API at `/graphql`, for the web UI. The schema is generated from the Drizzle
  tables; only what CRUD cannot express is written by hand. A client branches on `extensions.code`,
  and on `extensions.reason` (`RefusalReason`) where one code covers several.
  - `schema.ts`: `createSchema(client)`, the generated schema, the hand-written fields and the
    permissions over both. A new table gets generated queries unless `exclude` names it, as it does
    `queryLog` and `folderSettings`. `write-schema.ts` prints it for the web UI's codegen, with no
    database.
  - `permissions.ts`: who may call what. Every query but `status` needs the token; mutations are a
    whitelist, so a new table's generated writes are denied until one is listed.
  - `context.ts`: what a resolver is given. The factory takes only headers, so any door can use it.
  - `handler.ts`: the door. JSON `POST` only and no CORS headers, which is what keeps a page on
    another origin out under `SECURE_LOCAL_NET`; the operation limits; introspection with the token.
  - `errors.ts`: a `Refusal` as a coded error. Wrap a hand-written resolver that can refuse in
    `withRefusals`; anything else it throws is masked and logged. `useInputErrorCode` codes what
    graphql-js refuses itself, such as a variable of the wrong type.
  - `status.ts`: the `status` query, which is public: nothing secret, and no waiting for the engine.
  - `documents.ts`: listing, reading, searching, linking, writing, moving and deleting documents, over
    `Scope`. Every path goes through `assertInFolder` and every write through `assertWritable` first.
  - `settings.ts`: `effectiveServerSettings` and `saveServerSettings`, over
    `server/serving/change-settings.ts`, which makes one change at a time.
- `server/folders/`: the top-level directories of the docs dir.
  - `folders.ts`: `Folders`, the folders `serve` serves: finding, listing, creating, renaming and
    deleting them, each directory in step with its row. `serve` only: `stdio` must never import it. It
    holds no state, and the directories decide which folders exist: a missing row means MCP off.
  - `folder-directories.ts`: what is on disk, with no settings: names, `hasFolder`, the loose files.
    A path check needs only this, and no query.
  - `folder-settings.ts`: the settings' types, and `.ragdown.json`, which `stdio` and the import read.
- `server/hook/`: what `ragdown_context` injects. `hook-settings.ts` parses, merges and resolves the
  hook's settings (call, folder, server, environment); `hook-context.ts` builds the block;
  `session-memory.ts` remembers what a session was already given.
- `server/usage/`: the opt-in query log (`query-log.ts`: searches, hook traces and reads, paths
  docs-relative, given to a `QueryLogStore`), `query-log-file.ts`, the store `stdio` uses (JSON lines
  in the data dir; `serve`'s is `db/query-log-table.ts`), and `usage-summary.ts`, what the Usage tab
  shows of it.
- `server/serving/`: the processes and their endpoints.
  - `engine.ts`: `Ragdown`. Primary/reader roles, the store, syncs, the session memory.
  - `primary.ts`: the unix-socket lock and request protocol (newline-delimited JSON).
  - `mcp-tools.ts`: the MCP tools, including `ragdown_context` for hooks, over a `Scope` or the
    `Root`: at the root each takes a `folder`, and `ragdown_folders` and `ragdown_create_folder`
    exist. A folder endpoint's schemas must not change when the root's do. `tool-results.ts` is the
    text the document tools answer with: an agent pays for every character, so not JSON.
  - `mcp-resources.ts`: the documents as resources (`ragdown://{folder}/{+path}`, read by
    the `document` query's rules) and the `resource_link` the write tools put after their text. The URI
    names the folder and the folder's path on every endpoint, so it means one document anywhere.
  - `app.ts`: `createApp(deps)`, the Express 5 app: no listen, no side effects. Route order is
    `/healthz`, `/graphql`, `/mcp`, `/api` behind the token, the web UI. Never mount a body parser:
    each route reads its own body up to its own cap. A route with a variable tail is a pattern
    without capture groups, since Express answers a malformed `%` in one itself.
    `http.ts` is the Node server around the app (keep-alive), `bearer-auth.ts` the token check.
  - `mcp-door.ts`: `/mcp/<folder>[/<sub...>]` and bare `/mcp` when `root_mcp` is on, and the
    `McpDoor` they are served through, which the caller of `createApp` closes on shutdown.
  - One handler per `/api` resource: `api-folders.ts` (`/api/folders`, `/api/loose`),
    `api-file.ts` (`/api/file`, a folder's attachments) and `api-query-log.ts` (`/api/query-log`).
    `http-io.ts` is what they share; `web-ui.ts` serves the built UI for every other `GET`.
  - `discovery.ts`: the MCP endpoints announced on the LAN, each folder with MCP on (and the root
    while it is served), and `createLanAnnouncer`, which keeps the announcements in step with them.
- `server/core/`: what every concept uses.
  - `config.ts`: the only reader of `process.env`. `mode` is `folders` (`serve`) or `single`
    (`stdio`).
  - `server-settings.ts`: the server settings the web UI saves: checking them, and laying them over
    the environment's. `serve` only.
  - `defaults.ts`: every tunable number, frozen, importing nothing. A new one goes here.
  - `vocabulary.ts`: `HttpStatus`, the only list of the statuses the server answers with. Its own
    rather than server-kit's, whose `/http` entry loads drizzle-orm, which `stdio` must not need.
  - `refusal.ts`: `Refusal`, the error a caller caused, with its HTTP status. `errors.ts`,
    `json.ts`, `write-atomic.ts` and `content-hash.ts` (a document's hash, and the short one an
    agent is shown) are single small helpers.
- `tests/`: each module's test, in the folder `server/` has it in; Vitest runs only what is here.
  `helpers.ts` makes temp dirs, and a database for a test file: PGlite in memory, or a new one on the
  Postgres in `DATABASE_URL` when it is set. `serve-app.ts` serves the real app on a free port.
- `web/`: the web UI (React, TanStack Query/Router, Tailwind, cubeui/shadcn). Its own tsconfig;
  `components/ui` and the cubeui shells are registry-generated, so prefer re-adding to hand edits.
  - `src/__generated__/`: the GraphQL schema and the types of the UI's operations, written by
    `npm run codegen` and not committed.
  - `src/lib/graphql.ts` sends an operation, `server-api.ts` holds them, and `api.ts` is the `/api`
    routes. Either opens the token form when the server asks for the token.
- `integrations/`: client packaging of the hook, outside the server and the image.
  - `claude-code/ragdown/`: a Claude Code plugin with no script: `.mcp.json` (the endpoint from the
    install form's `url` and `token`) and `hooks/hooks.json`, README's `mcp_tool` hooks with the
    server `plugin:ragdown:ragdown`. `.claude-plugin/marketplace.json` at the root lists it. Its
    hook inputs must stay README's: `tests/integrations.test.ts` checks both, and the tools and
    arguments against a real endpoint. Check with `claude plugin validate .`; bump its `version`
    by hand.
  - `opencode/ragdown/`: an OpenCode plugin, plain dependency-free JavaScript, with its own small
    MCP client over `fetch` (mcp-skills-manager's) calling `ragdown_context`. Tested against a real
    `serve` in the same test file.
- `biome.json` and `negation.grit`, the lint rules. The plugin reports `x === false`, `x === true` and
  a `!` in front of a parenthesis.
- `Dockerfile`: model baked in, unused native binaries pruned. `serve` is the entrypoint.

## Network discovery

There is no discovery document: a client asks an endpoint what it is.
A key-less 2026-07-28 `server/discover` POST (mcp-host's `isKeylessDiscover`) is served, at
bare `/mcp` while the root is on and at `/mcp/<folder>` for a folder with MCP on only:
`keylessDiscoverFactory` reads the body (capped at `defaults.maxKeylessBodyBytes`) onto `req.body`,
and every other key-less request or path is the same 401.
The mDNS announcement (`_mcp._tcp`) is opt-in: `RAGDOWN_LAN_ADVERTISE`, or `lan_advertise` saved from
the web UI, default false. It is one announcement per endpoint, naming the `Authorization` header when
auth is on and never the token. `index.ts` holds the `createLanAnnouncer` (`discovery.ts`), syncs it
after `listen` and after every change to the settings or the folders (`createApp`'s
`onEndpointsChange`; whatever changes a folder must call it), and closes it first on shutdown so the
goodbye goes out.
The library needs zod 4, which is why the MCP tool schemas are zod 4 too.

## Conventions

- ESM with `.ts` import extensions, run by Node's type stripping: no enums, no parameter
  properties, no namespaces (`erasableSyntaxOnly`).
- MCP goes through `@cubicecho/mcp-host` (the `cubicecho-mcp` skill): import SDK types and values
  from it, never from `@modelcontextprotocol/*`, and run every MCP test on both eras with
  `BOTH_ERAS` from `@cubicecho/mcp-host/testing`.
- Turn a lint rule on as an error: CI lets a warning pass. An exception for a path is an
  override in `biome.json`; these are all of them:
  - The files the cubeui registry owns are not linted, since a reinstall undoes an edit. They sit
    beside the app's own in `web/src/components` and `web/src/lib`, so each is listed by name: add
    a file there when you add it from the registry.
  - `noMagicNumbers` is off in `tests/` and `scripts/bench/`, where a number belongs to its case.
  - `useHookAtTopLevel` and `noComponentHookFactories` are off in `server/`, `src/` and `tests/`,
    which have no React.
- Where an empty string counts as missing, write the test out (`title ? title : null`): the linter
  reports `||`, and `??` would keep the empty string.
- A flag the server reads from JSON nobody has checked is on only when `isTrue()` (`core/json.ts`)
  says so.
- A tool failure is an `isError` result, never a thrown transport error.
- Log to stderr only, prefixed `[ragdown]`, `[indexer]` or `[store]`. On `stdio`, stdout is the
  protocol.
- No hook commands or hook-only HTTP routes: anything a hook needs is an MCP tool.
- `ragdown_context` returns empty text, never an error, when there is nothing to add.
- Tests use real implementations in temp dirs (`tests/helpers.ts`), not mocks.
- Conventional Commits. Never rebase.
