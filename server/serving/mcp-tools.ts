import { readFileSync } from "node:fs";
import {
  type CallToolResult,
  createMcpServer,
  type McpServer,
  type McpServerFactory,
  type ServerContext,
  type ToolAnnotations,
} from "@cubicecho/mcp-host";
import { z } from "zod";
import type { Config } from "../core/config.ts";
import { defaults } from "../core/defaults.ts";
import { errorMessage } from "../core/errors.ts";
import { Refusal } from "../core/refusal.ts";
import { HttpStatus } from "../core/vocabulary.ts";
import { FIELD_KEY } from "../documents/chunk.ts";
import { Root } from "../documents/root.ts";
import type { Scope } from "../documents/scope.ts";
import type { HookTrace } from "../hook/hook-context.ts";
import { formatHits, hitJson } from "../indexing/format.ts";
import type { SearchFilters } from "../indexing/store.ts";
import { docsPath, loggedHit, loggedTrace } from "../usage/query-log.ts";
import { documentLink, type ResourceLink, registerDocuments } from "./mcp-resources.ts";
import {
  formatDocument,
  formatEdited,
  formatFolders,
  formatList,
  formatMoved,
  formatRemembered,
  formatWritten,
} from "./tool-results.ts";

/**
 * The `written_by` filter of the search and list tools. A document is an agent's when its
 * frontmatter has `created_by`, which the write tools record; that is a claim in a file, not proof.
 */
const writtenBy = z
  .enum(["agent", "user"])
  .optional()
  .describe(
    "Only documents an agent wrote ('agent': frontmatter has created_by) or only the user's own ('user')",
  );

/** The `since` and `before` filters of the search and list tools, on the file's last change. */
const since = z
  .string()
  .optional()
  .describe("Only documents changed on or after this date (ISO, e.g. 2026-12-01)");
const before = z.string().optional().describe("Only documents changed before this date");

/** The `frontmatter` filter of the search and list tools. */
const frontmatter = z
  .record(z.string(), z.union([z.string(), z.number(), z.boolean()]))
  .optional()
  .describe("Only documents whose frontmatter has each key: value, e.g. {status: 'draft'}");

/** What `since` and `before` accept: an ISO 8601 date, or a date and time. */
const ISO_DATE = /^\d{4}-\d{2}-\d{2}(T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:?\d{2})?)?$/;

/** A date and time with no zone, which `parseDate` reads as UTC. */
const NO_ZONE = /T[\d:.]+$/;

/** The name the server gives for itself, over MCP and in its status. */
export const SERVER_NAME = "ragdown";
/** The package's own version: semantic-release bumps `package.json`, which ships beside `server/`. */
export const VERSION: string = (
  JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8")) as {
    version: string;
  }
).version;

/** The folder a single-document tool acts in, at the root: there is no document without one. */
const inFolder = z
  .string()
  .min(1)
  .describe("The folder the document is in, by its name in ragdown_folders");

/** The folder a search or listing is narrowed to, at the root. */
const onlyFolder = z
  .string()
  .min(1)
  .optional()
  .describe("Only this folder, by its name in ragdown_folders. Left out: every folder");

/**
 * The MCP surface, and the only way an agent or a hook reaches the documents. Tool names are
 * `ragdown_*`, after zeromem's `zeromem_*`: recall, read, list, backlinks, remember, write, edit,
 * move, delete, stats, plus reindex and context (for hooks). Under `RAGDOWN_READ_ONLY` the write tools
 * are not listed at all — an agent should never see a tool it cannot call — and nor is a tool
 * `RAGDOWN_DISABLED_TOOLS` names, since every tool listed costs each agent its description.
 *
 * Given the `Root`, the same tools each take a `folder`, and `ragdown_folders` and
 * `ragdown_create_folder` are added. Given a scope, `folder` is not an argument at all: the
 * endpoint is the folder.
 *
 * @param target - the `Root`, or a promise of the scope — the folder these tools treat as the root
 *   — that resolves once the model is loaded. Taking a promise lets the stdio transport connect
 *   first, so a client's handshake never waits on the model; a call made before then waits instead.
 * @param config - which tools are left out: the write tools when read-only, and the disabled ones.
 * @param folder - names the server after its folder (`ragdown-<name>`) and tells the model which
 *   documents these are, since one client may connect to several folders' servers at once.
 * @returns The factory `serveStdio` and the HTTP door build a server from, per connection or per
 *   request.
 */
export function mcpServerFactory(
  target: Promise<Scope> | Root,
  config: Pick<Config, "readOnly" | "disabledTools">,
  folder?: { name: string; title: string },
): McpServerFactory {
  const which = folder
    ? `the "${folder.title}" folder of the user's Markdown documents`
    : "the user's folder of Markdown documents";
  const recallFirst =
    "Call ragdown_recall before answering a question the documents might cover (project decisions, how-tos, runbooks, personal notes), then ragdown_read_doc to read around a hit before relying on it.";
  return createMcpServer({
    name: folder ? `${SERVER_NAME}-${folder.name}` : SERVER_NAME,
    version: VERSION,
    instructions:
      target instanceof Root
        ? `Search the user's folders of Markdown documents. ragdown_folders names the folders. ragdown_recall and ragdown_list cover every folder unless given one, and a tool that reads or changes a document takes the folder it is in and a path inside that folder. ${recallFirst}`
        : `Search ${which}. ${recallFirst}`,
    register(server) {
      registerDocuments(server, target);
      registerTools(server, target, config);
    },
  });
}

/**
 * Registers the tools on one instance, as `mcpServerFactory` describes them.
 *
 * @param server - the instance, fresh for each HTTP request or stdio connection.
 * @param target - the `Root`, or a promise of the endpoint's scope.
 * @param config - which tools are left out.
 */
function registerTools(
  server: McpServer,
  target: Promise<Scope> | Root,
  { readOnly, disabledTools }: Pick<Config, "readOnly" | "disabledTools">,
): void {
  const root = target instanceof Root ? target : undefined;

  /** What a path argument is relative to. */
  const base = root ? "the folder" : "the documents root";

  /** A tool's arguments, with `folder` in front of them at the root and left out anywhere else. */
  const fields = <T extends ToolShape>(folderField: z.ZodType, rest: T): T =>
    root ? { folder: folderField, ...rest } : rest;

  /** The one folder a call is about: the one it names, or the endpoint's own. */
  const scopeOf = async (args: object): Promise<Scope> =>
    target instanceof Root ? target.scope(folderOf(args) ?? "") : target;

  /** Run a tool on the one folder its call is about. */
  const inScope = (args: object, body: (rag: Scope) => Promise<unknown>) =>
    run(async () => body(await scopeOf(args)));

  /** Run a tool that may span folders: on the root itself when its call names no folder. */
  const inDocuments = (args: object, body: (rag: Scope | Root) => Promise<unknown>) =>
    run(async () => body(root && folderOf(args) === undefined ? root : await scopeOf(args)));

  // Registered and then removed, which keeps `registerTool`'s own types for every tool's handler.
  // Registered and then removed, so a disabled tool is neither listed nor callable.
  const register = <Shape extends ToolShape>(
    name: string,
    config: ToolConfig<Shape>,
    handler: ToolHandler<Shape>,
  ): void => {
    const tool = server.registerTool<Shape>(name, config, handler);
    const isDisabled = disabledTools.includes(name);
    if (isDisabled) {
      tool.remove();
    }
  };

  register(
    "ragdown_recall",
    {
      title: "Search documents",
      description:
        "Hybrid (semantic + keyword) search over the user's Markdown documents. Returns the most relevant sections with file path, line range, heading breadcrumb and cosine similarity (above ~0.8 is usually on topic) and the day the file last changed. A section of a document an agent wrote says so. Use it before answering anything the documents may cover; follow up with ragdown_read_doc for the surrounding text.",
      inputSchema: fields(onlyFolder, {
        query: z.string().min(1).describe("What to look for, as a question or keywords"),
        top_k: z.number().int().min(1).max(defaults.maxTopK).default(defaults.recallTopK),
        path_prefix: z
          .string()
          .optional()
          .describe(
            `Only search files under this subfolder, relative to ${base}, e.g. 'projects/'`,
          ),
        tag: z
          .string()
          .optional()
          .describe(
            "Only search documents with this tag (frontmatter tags or inline #tags); 'project' also matches 'project/alpha'",
          ),
        written_by: writtenBy,
        since,
        before,
        frontmatter,
        format: z.enum(["text", "json"]).default("text"),
        max_chars: z
          .number()
          .int()
          .min(0)
          .optional()
          .describe("text format: characters per hit before it is clipped (0 = never)"),
      }),
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    (args) =>
      inDocuments(args, async (rag) => {
        const started = performance.now();
        const hits = await rag.recall(args.query, args.top_k, {
          pathPrefix: args.path_prefix,
          tag: args.tag,
          writtenBy: args.written_by,
          ...dateRange(args),
          frontmatter: frontmatterFilter(args.frontmatter),
        });
        rag.rag.queryLog.search({
          endpoint: "ragdown_recall",
          scope: scopeName(rag),
          query: args.query,
          filters: filters({
            folder: folderOf(args),
            path_prefix: args.path_prefix,
            tag: args.tag,
            written_by: args.written_by,
            since: args.since,
            before: args.before,
            frontmatter: loggedFrontmatter(args.frontmatter),
          }),
          hits: hits.map((hit) => loggedHit(hit, dirOf(rag))),
          ms: elapsed(started),
        });
        return args.format === "json"
          ? { hits: hits.map(hitJson) }
          : formatHits(hits, args.max_chars ?? rag.config.textLimit);
      }),
  );

  register(
    "ragdown_context",
    {
      title: "Context for a prompt",
      description:
        "For hooks that run before a turn: the documents related to a user prompt, as a ready-to-inject <ragdown-context> block, or empty text when nothing is similar enough. Unlike ragdown_recall it filters by min_score, skips short prompts and slash commands, and never returns a section twice for the same session_id. reset: true first forgets what that session was given; call it with an empty prompt after the client compacts or clears its context. format: 'claude-code' wraps the block as the JSON a Claude Code UserPromptSubmit hook adds to the prompt.",
      inputSchema: fields(onlyFolder, {
        prompt: z.string().describe("The user's prompt, verbatim"),
        session_id: z
          .string()
          .optional()
          .describe("Stable id of the conversation; sections already returned for it are skipped"),
        reset: z
          .boolean()
          .default(false)
          .describe(
            "Forget the sections already returned for session_id before answering, because the client no longer has them",
          ),
        format: z
          .enum(["text", "claude-code"])
          .default("text")
          .describe(
            "'text' is the block itself. 'claude-code' is the block as a Claude Code hook's additionalContext, for an mcp_tool hook on UserPromptSubmit, which does not pass plain text on to the model",
          ),
        top_k: z
          .number()
          .int()
          .min(1)
          .max(defaults.maxTopK)
          .optional()
          .describe("Default RAGDOWN_HOOK_TOP_K"),
        min_score: z
          .number()
          .min(0)
          .max(1)
          .optional()
          .describe("Lowest cosine similarity to include. Default RAGDOWN_HOOK_MIN_SCORE"),
        min_ratio: z
          .number()
          .min(0)
          .max(1)
          .optional()
          .describe(
            "Lowest share of the best hit's similarity a hit may have and still be included; 0 keeps every hit above min_score. Default RAGDOWN_HOOK_MIN_RATIO",
          ),
        max_chars: z
          .number()
          .int()
          .min(1)
          .optional()
          .describe("Most characters in the block. Default RAGDOWN_HOOK_MAX_CHARS"),
      }),
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    (args) =>
      inDocuments(args, async (rag) => {
        if (args.reset && args.session_id) {
          rag.forgetSession(args.session_id);
        }
        const started = performance.now();
        let trace: HookTrace | undefined;
        const context = await rag.context(
          args.prompt,
          args.session_id || undefined,
          {
            topK: args.top_k,
            minScore: args.min_score,
            minRatio: args.min_ratio,
            maxChars: args.max_chars,
          },
          (done) => {
            trace = done;
          },
        );
        if (trace) {
          rag.rag.queryLog.search({
            endpoint: "ragdown_context",
            scope: scopeName(rag),
            query: args.prompt,
            filters: filters({ folder: folderOf(args) }),
            hits: trace.candidates.map((hit) => loggedHit(hit, dirOf(rag))),
            ms: elapsed(started),
            hook: loggedTrace(trace, dirOf(rag)),
          });
        }
        if (!context || args.format === "text") {
          return context ?? "";
        }
        return JSON.stringify({
          hookSpecificOutput: { hookEventName: "UserPromptSubmit", additionalContext: context },
        });
      }),
  );

  register(
    "ragdown_read_doc",
    {
      title: "Read a document",
      description:
        "Read a Markdown file from the documents folder, whole or by line range, straight from disk. Never clipped. Use it to see the context around a ragdown_recall hit, or to follow a [[wikilink]] in a document. The first line is 'path:start-end of total_lines (hash …)', the hash being the whole file's, for base_hash; the text follows from the second line, exactly as it is in the file.",
      inputSchema: fields(inFolder, {
        path: z
          .string()
          .min(1)
          .describe(
            `Path relative to ${base}, as returned by ragdown_recall, or a wikilink target as written inside [[...]] ('Note', 'Note#Heading', 'sub/Note'); a heading narrows the text to that section`,
          ),
        start_line: z.number().int().min(1).optional(),
        end_line: z.number().int().min(1).optional(),
      }),
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    (args) =>
      inScope(args, async (rag) => {
        const doc = await rag.readDocument(args.path, args.start_line, args.end_line);
        rag.rag.queryLog.read(scopeName(rag), docsPath(rag.dir, doc.path));
        return formatDocument(doc);
      }),
  );

  register(
    "ragdown_backlinks",
    {
      title: "Documents linking here",
      description:
        "The documents that link to a document — by [[wikilink]], alias, or relative Markdown link — each with the lines the links are on. Use it to find what depends on or refers to a document, e.g. before changing or superseding it.",
      inputSchema: fields(inFolder, {
        path: z.string().min(1).describe(`Path of the document relative to ${base}`),
      }),
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    (args) => inScope(args, (rag) => rag.backlinks(args.path)),
  );

  register(
    "ragdown_list",
    {
      title: "List documents",
      description:
        "Browse the documents rather than search them. Returns one line per document: its path, title, tags and last change, who wrote it and in which session when an agent did, and its description when its frontmatter has one. Optionally under a subfolder, with a tag, by who wrote it, changed in a date range, by frontmatter fields, or from one session. sort: 'recent' puts the most recently changed first.",
      inputSchema: fields(onlyFolder, {
        path_prefix: z
          .string()
          .optional()
          .describe(`Only documents under this subfolder, relative to ${base}, e.g. 'projects/'`),
        tag: z
          .string()
          .optional()
          .describe("Only documents with this tag; 'project' also matches 'project/alpha'"),
        written_by: writtenBy,
        since,
        before,
        frontmatter,
        session_id: z
          .string()
          .optional()
          .describe("Only documents written in this conversation, as ragdown_remember recorded it"),
        sort: z.enum(["path", "recent"]).default("path"),
        limit: z.number().int().min(1).max(defaults.maxListLimit).default(defaults.listLimit),
      }),
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    (args) =>
      inDocuments(args, async (rag) =>
        formatList(
          await rag.listDocuments({
            pathPrefix: args.path_prefix,
            tag: args.tag,
            writtenBy: args.written_by,
            ...dateRange(args),
            frontmatter: frontmatterFilter(args.frontmatter),
            sessionId: args.session_id || undefined,
            sort: args.sort,
            limit: args.limit,
          }),
        ),
      ),
  );

  register(
    "ragdown_stats",
    {
      title: "Index status",
      description:
        "The documents folder, its index size (files, chunks) and what the last sync did to it; the embedder and whether this process is the indexing primary. include_files lists every indexed file.",
      inputSchema: fields(onlyFolder, { include_files: z.boolean().default(false) }),
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    (args) => inDocuments(args, (rag) => rag.stats(args.include_files)),
  );

  if (root) {
    register(
      "ragdown_folders",
      {
        title: "List folders",
        description:
          "The folders the user's documents are kept in, one line each: its name, which is the folder argument of every other tool, its title, and how many documents it holds. Call it to choose where to search or where a new document belongs.",
        inputSchema: {},
        annotations: { readOnlyHint: true, openWorldHint: false },
      },
      () => run(async () => formatFolders(await root.folders())),
    );
  }

  if (!readOnly) {
    register(
      "ragdown_remember",
      {
        title: "Write a document",
        description:
          "Save something worth keeping (a decision, a fix, a how-to) as a new Markdown document in the documents folder, indexed immediately so later searches find it. Never overwrites an existing file. When this document replaces an earlier one, pass that document's path as supersedes so searches stop returning the old version.",
        inputSchema: fields(inFolder, {
          title: z.string().min(1),
          content: z
            .string()
            .min(1)
            .describe("Markdown body; the title and date go in frontmatter"),
          tags: z.array(z.string()).optional(),
          name: z
            .string()
            .optional()
            .describe(
              "File name under the documents folder, without .md; defaults to <date>-<title-slug>",
            ),
          supersedes: z
            .array(z.string())
            .optional()
            .describe(
              "Paths of documents this one replaces, as returned by ragdown_recall. They stay on disk and ragdown_read_doc still opens them, but search and hook context skip them. Use it when a fact changed, not when you are merely writing about the same topic.",
            ),
          session_id: z
            .string()
            .optional()
            .describe("Stable id of the conversation, recorded in the document's frontmatter"),
        }),
        annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
      },
      (args) =>
        inScope(args, async (rag) => {
          const remembered = await rag.remember(args.title, args.content, args.tags, args.name, {
            supersedes: args.supersedes,
            sessionId: args.session_id,
          });
          return linked(rag, remembered.path, formatRemembered(remembered));
        }),
    );

    register(
      "ragdown_write",
      {
        title: "Rewrite or append to a document",
        description:
          "Rewrite or append to an existing document, or create one at a path you choose. To change part of a document, use ragdown_edit, which sends only the passages that change. By default text replaces the whole file (frontmatter included), which for an existing document needs base_hash: the hash ragdown_read_doc returned, so you never overwrite a version you have not read. A document this creates gets created_by: ragdown_write in its frontmatter, so the hash returned is of the file as written, not of text. append: true adds text at the end of the document, or with heading at the end of that section, leaving the rest as it is. If the file changed since base_hash, nothing is written: read it again and redo the edit.",
        inputSchema: fields(inFolder, {
          path: z
            .string()
            .min(1)
            .describe(`Path of a Markdown file relative to ${base}, e.g. 'projects/alpha.md'`),
          text: z
            .string()
            .min(1)
            .describe("The document's new Markdown, or with append, what to add"),
          base_hash: z
            .string()
            .optional()
            .describe("The hash from ragdown_read_doc; required to replace an existing document"),
          append: z.boolean().default(false),
          heading: z
            .string()
            .optional()
            .describe("With append: add to the end of the section under this heading"),
          session_id: z
            .string()
            .optional()
            .describe(
              "Stable id of the conversation, recorded in the frontmatter of a document this creates",
            ),
        }),
        annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: false },
      },
      (args) =>
        inScope(args, async (rag) => {
          const written = await rag.write(args.path, args.text, {
            append: args.append,
            heading: args.heading,
            baseHash: args.base_hash,
            sessionId: args.session_id || undefined,
          });
          return linked(rag, written.path, formatWritten(written));
        }),
    );

    register(
      "ragdown_edit",
      {
        title: "Edit a document",
        description:
          "Change part of an existing document without sending the rest of it: each edit swaps one exact passage (old_text) for another (new_text). old_text must match the document character for character, as ragdown_read_doc returned it, and be there exactly once unless replace_all is true, so include enough of the surrounding text to make it unique. Edits are made in order, each on the result of the one before, and if any of them does not apply nothing is written. An empty new_text deletes the passage. A passage that is not found is answered with the nearest one the document does have.",
        inputSchema: fields(inFolder, {
          path: z
            .string()
            .min(1)
            .describe(`Path of a Markdown file relative to ${base}, e.g. 'projects/alpha.md'`),
          edits: z
            .array(
              z.object({
                old_text: z
                  .string()
                  .min(1)
                  .describe("The passage to replace, exactly as it is in the document"),
                new_text: z.string().describe("What replaces it; empty to delete the passage"),
                replace_all: z
                  .boolean()
                  .default(false)
                  .describe("Replace every occurrence of old_text rather than require one"),
              }),
            )
            .min(1),
          base_hash: z
            .string()
            .optional()
            .describe(
              "The hash from ragdown_read_doc. Optional: if the file changed since, nothing is written",
            ),
        }),
        annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: false },
      },
      (args) =>
        inScope(args, async (rag) => {
          const edited = await rag.edit(
            args.path,
            args.edits.map((edit) => ({
              oldText: edit.old_text,
              newText: edit.new_text,
              replaceAll: edit.replace_all,
            })),
            args.base_hash,
          );
          return linked(rag, edited.path, formatEdited(edited));
        }),
    );

    register(
      "ragdown_move",
      {
        title: "Move or rename a document or subfolder",
        description:
          "Rename or move a document, or a subfolder with everything in it, to a new path inside the documents folder. Every link that pointed at what moved ([[wikilinks]] and relative Markdown links, in any document) is rewritten to still point at it, and the result names the documents that were updated. Never overwrites: if something is already at `to`, nothing moves. Use this rather than ragdown_write plus a delete, which would break the links.",
        inputSchema: fields(inFolder, {
          from: z
            .string()
            .min(1)
            .describe(
              `Path of the document or subfolder relative to ${base}, e.g. 'ops/pg.md' or 'ops'`,
            ),
          to: z
            .string()
            .min(1)
            .describe(
              "Its whole new path, name included: 'db/postgres.md', not 'db/'. Missing subfolders on the way are created. A document keeps a Markdown extension",
            ),
        }),
        annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
      },
      (args) =>
        inScope(args, async (rag) => {
          const moved = await rag.move(args.from, args.to);
          return linked(rag, moved.to, formatMoved(moved));
        }),
    );

    register(
      "ragdown_delete",
      {
        title: "Delete a document or subfolder",
        description:
          "Permanently delete a document, or a subfolder, from the documents folder and the index. There is no trash and no undo. Call ragdown_backlinks first: links to a deleted document are left as they are, pointing at nothing. When a document is out of date rather than unwanted, prefer ragdown_remember with supersedes, which keeps the old text readable. A subfolder that holds anything is deleted only with recursive: true. Pass base_hash to delete a document only if it is still the version you read.",
        inputSchema: fields(inFolder, {
          path: z
            .string()
            .min(1)
            .describe(
              `Path of the document or subfolder relative to ${base}, e.g. 'ops/pg.md' or 'ops'`,
            ),
          recursive: z
            .boolean()
            .default(false)
            .describe(
              "For a subfolder: also delete everything in it — documents, attachments and any other files",
            ),
          base_hash: z
            .string()
            .optional()
            .describe(
              "For a document: the hash ragdown_read_doc returned. If the file changed since, nothing is deleted",
            ),
        }),
        annotations: {
          readOnlyHint: false,
          destructiveHint: true,
          idempotentHint: false,
          openWorldHint: false,
        },
      },
      (args) =>
        inScope(args, async (rag) => {
          const removed = await rag.remove(args.path, args.recursive, args.base_hash);
          return `deleted ${removed.path}`;
        }),
    );

    register(
      "ragdown_reindex",
      {
        title: "Reindex documents",
        description:
          "Bring the index up to date with the folder now, and report what changed in it. Changes are normally picked up automatically within a second; use this after bulk edits made while no server was running, or full: true to re-embed this folder's documents.",
        inputSchema: { full: z.boolean().default(false) },
        annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
      },
      (args) => inDocuments(args, (rag) => rag.sync(args.full)),
    );

    if (root) {
      register(
        "ragdown_create_folder",
        {
          title: "Create a folder",
          description:
            "Make a new, empty folder for documents on a subject no existing folder covers. Call ragdown_folders first: a document that fits a folder that is already there belongs in it. Never overwrites: a name that is taken is refused. Folders are renamed and deleted by the user, not here.",
          inputSchema: {
            name: z
              .string()
              .min(1)
              .describe(
                "The folder's name, and its directory's: letters, digits, space, _ . -; up to 64 characters",
              ),
            title: z
              .string()
              .optional()
              .describe("What the folder is shown as, when its name alone does not say"),
          },
          annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
        },
        (args) =>
          run(async () => {
            const made = await root.createFolder(args.name, args.title);
            return `created folder ${made.name}`;
          }),
      );
    }
  }
}

/** A tool's arguments, one zod schema each: the shape `registerTool` takes as `inputSchema`. */
type ToolShape = Record<string, z.ZodType>;

/** What a tool is described by, beside its name and handler. */
interface ToolConfig<Shape extends ToolShape> {
  title: string;
  description: string;
  inputSchema: Shape;
  annotations: ToolAnnotations;
}

/**
 * A tool's handler, given its parsed arguments. Conditional in the same way as the SDK's own
 * callback type for a zod shape, which is what lets the helper hand it to `registerTool` while
 * `Shape` is still generic.
 */
type ToolHandler<Shape extends ToolShape> = Shape extends ToolShape
  ? (args: z.infer<z.ZodObject<Shape>>, ctx: ServerContext) => Promise<CallToolResult>
  : never;

/** How the query log names the endpoint a call came to: its directory, or `*` for the root. */
function scopeName(rag: Scope | Root): string {
  return rag instanceof Root ? "*" : rag.dir;
}

/** The directory a scope's paths are relative to; undefined at the root, whose hits name a folder. */
function dirOf(rag: Scope | Root): string | undefined {
  return rag instanceof Root ? undefined : rag.dir;
}

/** The filters a call set, leaving out the ones it did not. */
function filters(set: Record<string, string | undefined>): Record<string, string> | undefined {
  const named = Object.entries(set).filter((entry): entry is [string, string] => !!entry[1]);
  return named.length > 0 ? Object.fromEntries(named) : undefined;
}

/** The `since` and `before` a call gave, as the epoch milliseconds the filters take. */
function dateRange(args: {
  since?: string;
  before?: string;
}): Pick<SearchFilters, "since" | "before"> {
  return { since: parseDate("since", args.since), before: parseDate("before", args.before) };
}

/**
 * A date argument in epoch milliseconds; a date with no time is UTC midnight, and a time with no
 * zone is UTC. Undefined when the call left it out or empty.
 *
 * @throws Refusal when it is not an ISO 8601 date, naming the argument.
 */
function parseDate(name: string, value: string | undefined): number | undefined {
  if (!value) {
    return undefined;
  }
  const utc = NO_ZONE.test(value) ? `${value}Z` : value;
  const ms = ISO_DATE.test(value) ? Date.parse(utc) : Number.NaN;
  if (Number.isNaN(ms)) {
    throw new Refusal(
      HttpStatus.BadRequest,
      `${name} must be a date such as 2026-12-01, or a date and time such as 2026-12-01T09:00:00Z`,
    );
  }
  return ms;
}

/**
 * A `frontmatter` argument as the filter takes it, every value a string.
 *
 * @throws Refusal for a key the index never stores, naming it.
 */
function frontmatterFilter(
  fields: Record<string, string | number | boolean> | undefined,
): Record<string, string> | undefined {
  if (!fields) {
    return undefined;
  }
  const badKey = Object.keys(fields).find((key) => !FIELD_KEY.test(key.trim()));
  if (badKey !== undefined) {
    throw new Refusal(
      HttpStatus.BadRequest,
      `frontmatter keys are letters, digits, _ and -, so ${JSON.stringify(badKey)} matches no document`,
    );
  }
  return Object.fromEntries(Object.entries(fields).map(([key, value]) => [key, String(value)]));
}

/** A `frontmatter` argument as the query log records it: `key=value` pairs. */
function loggedFrontmatter(
  fields: Record<string, string | number | boolean> | undefined,
): string | undefined {
  return fields
    ? Object.entries(fields)
        .map(([key, value]) => `${key}=${value}`)
        .join(", ")
    : undefined;
}

const elapsed = (started: number) => Math.round(performance.now() - started);

/** The `folder` a call named. Only the root's schemas have one, so anywhere else there is none. */
function folderOf(args: object): string | undefined {
  return "folder" in args && typeof args.folder === "string" ? args.folder : undefined;
}

/**
 * A tool's text and, after it, the `resource_link` of the document it wrote. The text stays first
 * and as it was, so a model that ignores links reads what it always read.
 */
class Linked {
  readonly text: string;
  readonly link: ResourceLink | undefined;

  constructor(text: string, link: ResourceLink | undefined) {
    this.text = text;
    this.link = link;
  }
}

/** A write's text with a link to the document at `path` (relative to the scope), if it is one. */
async function linked(rag: Scope, path: string, text: string): Promise<Linked> {
  return new Linked(text, await documentLink(rag, path, rag.config.publicUrl));
}

/** A tool failure is a result the model can read, never a transport error. */
async function run(body: () => Promise<unknown>): Promise<CallToolResult> {
  try {
    const result = await body();
    if (result instanceof Linked) {
      return {
        content: [{ type: "text", text: result.text }, ...(result.link ? [result.link] : [])],
      };
    }
    const text = typeof result === "string" ? result : JSON.stringify(result);
    return { content: [{ type: "text", text }] };
  } catch (error) {
    return { isError: true, content: [{ type: "text", text: errorMessage(error) }] };
  }
}
