# Project Todos

Findings from the refactor workflow. IDs are stable — don't renumber when items are removed.
`(unverified)` marks items inferred from docs or naming rather than confirmed in code.
Nothing here is implemented until approved.

Scope: `server/` only. The web UI (`web/`) is out of scope by decision at Gate 1.

## Conventions

The canonical way this codebase does things. New code and refactors follow these.

- A Markdown file is a **document** in code. "File" is anything on disk, attachments included.
- Missing lookups and failures: throw, with a status the HTTP face answers with; the MCP face
  turns the same throw into an `isError` result (AGENTS.md).
- Events/signals: none; the watcher calls the indexer's sync queue directly.
- Shared helpers live in: `server/core/`. Tunable numbers live in `server/core/defaults.ts`.
- Test helpers live in: `tests/helpers.ts`. Tests use real LanceDB in temp dirs, never mocks.
- Generated files and the command that rebuilds them: `web/dist` → `npm run build`;
  `site/_site` → the site build; `web/src/components/ui` and the cubeui shells → re-add from the
  registry.
- ESM with `.ts` import extensions, no enums, no parameter properties, no namespaces.
- Public surface, never changed by an `R` item: MCP tool names and arguments, `/api` routes and
  their JSON keys, `.ragdown.json` and `.ragdown-server.json` keys, environment variables,
  embedder names, `INDEX_VERSION`, `CHUNKER_VERSION`, the `server/cli.ts` entry
  path and `src/cli.ts`, which forwards to it.

## Refactoring

### R11 [sweep] — apply P20 (`=== false` for logic checks) across `server/`

**Hits:** about 125 leading `!` by grep; null guards are not hits and are not yet separated
out, so the real count is lower. Each logic check gets a positively named const.

### R18 [consistency] — Rename `Root` and what the code calls "the root" to all

**Files:** `server/documents/root.ts`, `server/serving/mcp-door.ts`, `server/serving/mcp-tools.ts`,
`server/serving/discovery.ts`, and the prose in `README.md`, `AGENTS.md`, `site/src/docs.njk` and the web
UI. Decided: "all" is the endpoint over every folder, and "root" only a top directory. The setting and
the variable are A5.

## Features

None filed.

---

## Tests

### T2 [readability] — `store.test.ts` reaches a private field through `as any`

**File:** `tests/indexing/store.test.ts`. `(store as any).table` goes on compiling if the field is
renamed. Ask: assert through `store.search` instead, or keep it with a comment saying why.

---

## Docs

### D1 — "section" is written where a chunk is meant

**Files:** `README.md`, `server/serving/mcp-tools.ts` (descriptions), `site/src/`, `web/src/`, and
comments in `server/`. Decided: what a search returns is a **chunk**, and a **section** is a heading and
the text under it. Not every use is wrong: `ragdown_write` really does append to a section.

## Bugs

### B1 — A move does not rewrite `supersedes` paths (intended for now, by decision at Gate 2)

**File:** `server/documents/move.ts`. A move rewrites wikilinks and Markdown links, but a
`supersedes:` front-matter path pointing at the moved document, or written in it, is left
as it was, so the document it hid reappears in search. Intended?

### B2 — `supersedes` can hide a document in another folder

**File:** `server/documents/chunk.ts` (`readSupersedes`). A `supersedes:` path is only kept from
leaving the docs dir, and `Store.supersededPaths` applies to every search. So `../a/old.md`, written in
a document of folder `b`, hides `old.md` from every search of folder `a`, even when `b` is human-only.
Links and moves never cross folders, and `ragdown_remember` refuses such a path. Reproduced; decided:
it must not be possible. The fix must also cover the values existing indexes already hold (filter at
search, or bump `INDEX_VERSION`), and leave `stdio` alone, where the docs dir is the one folder.

### B3 — `ragdown_read_doc` reads files that are not documents, and through symlinks

**File:** `server/documents/scope.ts` (`Scope.readDocument`). It only checks the text of the path. So it
follows a symlink out of the docs dir, and opens attachments and hidden files such as `.ragdown.json`.
Reproduced; decided: it reads documents only, inside the folder only, and refuses symlinks and paths
outside it. `resolvePath`, which writes go through, already holds a path to those rules.

### B4 — `ragdown_remember` does not hold its path to the rules other writes do

**File:** `server/documents/remember.ts` (`writeRemembered`). A `name` such as `.hidden/x` writes a
document the index never sees, and a symlinked notes folder is written through, outside the docs dir.
Both answer as if they worked. Reproduced; decided: it uses the same path rules (`resolvePath`).

## API changes (need a decision)

### A3 — "note" remains where changing it changes an interface or is out of scope

**File:** `server/core/config.ts`. `RAGDOWN_NOTES_DIR` and its `notes` default are the last of
it: everything else says "document". Renaming the variable or the default directory is breaking
for anyone who set one or has documents in the other.

### A4 — `DELETE /api/doc` takes no `base_hash`

**File:** `server/serving/api-documents.ts`. `ragdown_delete` now refuses a document that changed
since it was read (A1); the route the web UI calls still deletes whatever is there. Passing the
hash needs a web change, which was out of scope.

### A5 — `root_mcp` and `RAGDOWN_ROOT_MCP` name "all" by its old word

**Files:** `server/core/config.ts`, `server/core/server-settings.ts`, `server/graphql/settings.ts`,
`server/db/schema.ts`. The endpoint over every folder is called **all**; "root" is the top directory of
a folder, a scope or the server. Renaming the variable and the `rootMcp` field breaks whoever uses them.

## Low value

### R15 [readability] — Rename `rag` where it holds a `Scope`

**File:** `server/serving/mcp-tools.ts` `(unverified count)`. `rag` names a `Ragdown` in `engine.ts` and a
`Scope` in the tool handlers.

### R16 [simplify] — `applyChanges` repeats one null-or-undefined step three times

**File:** `server/core/server-settings.ts` (`applyChanges`).

### R17 [sweep] — apply P1 (name conditions) across `server/`

**Hits:** not counted. Many overlap R11's sites, so most value arrives with that item.
