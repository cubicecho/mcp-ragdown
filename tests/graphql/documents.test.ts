import { readdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { ErrorCode } from "@cubicecho/server-kit/graphql";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { defaults } from "../../server/core/defaults.ts";
import { Scope } from "../../server/documents/scope.ts";
import { Ragdown } from "../../server/serving/engine.ts";
import { askGraphQL, codeOf } from "../ask-graphql.ts";
import { type TestDatabase, tempSetup, testDatabase } from "../helpers.ts";
import { serveApp } from "../serve-app.ts";

let database: TestDatabase;
beforeAll(async () => {
  database = await testDatabase();
});
afterAll(() => database.close());

const closers: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const close of closers.splice(0).reverse()) {
    await close();
  }
  await database.empty();
});

const TOKEN = "s3cret";
const BACKUPS = "# Backups\n\n## Restore\n\nRun pg_restore twice on postgres.";

/** The real app over two folders and a file outside both, behind a token. */
async function serve(env: Record<string, string> = {}) {
  const t = await tempSetup({ RAGDOWN_TOKEN: TOKEN, ...env }, "folders");
  closers.push(t.cleanup);
  await t.write("ops/backups.md", BACKUPS);
  await t.write("human/pg.md", "# Postgres elsewhere");
  await t.write("loose.md", "# Loose");
  const rag = await Ragdown.start(t.config);
  closers.push(() => rag.close());
  await rag.sync(false);
  const app = await serveApp({ ready: Promise.resolve(rag), config: t.config, database });
  closers.push(app.close);
  return {
    ...t,
    rag,
    url: app.url,
    ask: (query: string, variables?: Record<string, unknown>, token = TOKEN) =>
      askGraphQL(app.url, query, { variables, token }),
  };
}

const PATHS = "query ($folder: String) { documents(folder: $folder) { path } }";
const READ = `query ($path: String!) { document(path: $path) {
  path text startLine endLine totalLines hash tags aliases supersededBy
} }`;

/** Paths that name no document inside a folder, whichever field is given them. */
const PATHS_OUTSIDE = [
  "",
  "ops",
  "loose.md",
  "../escape.md",
  "ops/../loose.md",
  "ops/../human/pg.md",
  "ops\\..\\loose.md",
  "nofolder/x.md",
  ".hidden/x.md",
];

describe("documents", () => {
  it("lists every folder's documents, or one folder's", async () => {
    const t = await serve();
    await t.write(
      "ops/new.md",
      "---\ntags: [db]\naliases: [Elephant]\ndescription: How to.\ncreated_by: ragdown_write\nsession: s1\nsupersedes: backups.md\n---\n# New",
    );
    await t.rag.sync(false);

    const { data } = await t.ask(`{ documents(folder: "ops") {
      path folder title modifiedAt size chunks tags aliases description createdBy session supersededBy
    } }`);

    expect(data.documents).toEqual([
      {
        path: "ops/backups.md",
        folder: "ops",
        title: "Backups",
        modifiedAt: expect.stringMatching(/^\d{4}-.*Z$/),
        size: BACKUPS.length,
        chunks: 1,
        tags: [],
        aliases: [],
        description: "",
        createdBy: "",
        session: "",
        supersededBy: ["ops/new.md"],
      },
      expect.objectContaining({
        path: "ops/new.md",
        tags: ["db"],
        aliases: ["Elephant"],
        description: "How to.",
        createdBy: "ragdown_write",
        session: "s1",
        supersededBy: [],
      }),
    ]);
    // A file outside every folder is not indexed.
    expect((await t.ask(PATHS)).data.documents).toEqual([
      { path: "human/pg.md" },
      { path: "ops/backups.md" },
      { path: "ops/new.md" },
    ]);
    expect(codeOf(await t.ask(PATHS, { folder: "nope" }))).toBe(ErrorCode.NotFound);
  });

  it("needs the token", async () => {
    const t = await serve();
    for (const [query, variables] of [
      [PATHS, {}],
      [READ, { path: "ops/backups.md" }],
      [SEARCH, { folder: "ops", query: "postgres" }],
      [CONTEXT, { folder: "ops", prompt: "how do I run pg_restore" }],
      [RESOLVE, { from: "ops/backups.md", link: "backups" }],
      [BACKLINKS, { path: "ops/backups.md" }],
    ] as const) {
      expect(codeOf(await t.ask(query, variables, "wrong"))).toBe(ErrorCode.Unauthenticated);
    }
  });
});

describe("document", () => {
  it("reads one from disk", async () => {
    const t = await serve();
    await writeFile(join(t.docsDir, "ops/backups.md"), "# Backups\n\nChanged on disk.");
    const { data } = await t.ask(READ, { path: "ops/backups.md" });
    expect(data.document).toEqual({
      path: "ops/backups.md",
      text: "# Backups\n\nChanged on disk.",
      startLine: 1,
      endLine: 3,
      totalLines: 3,
      hash: expect.stringMatching(/^[0-9a-f]{64}$/),
      tags: [],
      aliases: [],
      supersededBy: [],
    });
  });

  it("refuses a path outside a folder, and one the index does not hold", async () => {
    const t = await serve();
    for (const path of PATHS_OUTSIDE) {
      expect(codeOf(await t.ask(READ, { path })), path).toBe(ErrorCode.BadUserInput);
    }
    await t.write("ops/notes.txt", "not markdown");
    await t.write("ops/.hidden/x.md", "# Hidden");
    await symlink(t.docsDir, join(t.docsDir, "ops/out"));
    for (const path of ["ops/notes.txt", "ops/.hidden/x.md", "ops/out/loose.md", "ops/x.md"]) {
      expect(codeOf(await t.ask(READ, { path })), path).toBe(ErrorCode.NotFound);
    }
  });

  it("says a document is not there when its file has just gone", async () => {
    const t = await serve();
    await rm(join(t.docsDir, "ops/backups.md"));
    const answer = await t.ask(READ, { path: "ops/backups.md" });
    expect(codeOf(answer)).toBe(ErrorCode.NotFound);
    expect(answer.errors?.[0]?.message).not.toContain(t.docsDir);
  });
});

const SEARCH = `query ($folder: String!, $query: String!, $tag: String, $topK: Int) {
  searchDocuments(folder: $folder, query: $query, tag: $tag, topK: $topK) {
    path title heading startLine endLine similarity text tags modifiedAt createdBy
  }
}`;

describe("searchDocuments", () => {
  it("searches one folder and logs the search", async () => {
    const t = await serve({ RAGDOWN_QUERY_LOG: "true" });
    const { data } = await t.ask(SEARCH, { folder: "ops", query: "pg_restore postgres" });
    expect(data.searchDocuments).toEqual([
      expect.objectContaining({
        path: "ops/backups.md",
        title: "Backups",
        startLine: expect.any(Number),
        similarity: expect.any(Number),
        text: expect.stringContaining("pg_restore"),
        modifiedAt: expect.stringMatching(/Z$/),
        createdBy: "",
      }),
    ]);

    await t.ask(SEARCH, { folder: "ops", query: "postgres", tag: "db" });
    const log = await readFile(join(t.config.dataDir, "query-log.jsonl"), "utf8");
    const records = log
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    expect(records).toEqual([
      expect.objectContaining({
        kind: "search",
        endpoint: "/api/search",
        scope: "ops",
        query: "pg_restore postgres",
        hits: [expect.objectContaining({ path: "ops/backups.md" })],
      }),
      expect.objectContaining({ filters: { tag: "db" }, hits: [] }),
    ]);
  });

  it("narrows a search to a tag and the tags under it", async () => {
    const t = await serve();
    await t.write("ops/pg.md", "---\ntags: [infra/postgres]\n---\n# Postgres\n\nVacuum postgres.");
    await t.rag.sync(false);
    const { data } = await t.ask(SEARCH, { folder: "ops", query: "postgres", tag: "infra" });
    expect(data.searchDocuments).toEqual([
      expect.objectContaining({ path: "ops/pg.md", tags: ["infra/postgres"] }),
    ]);
  });

  it("counts an empty tag as none", async () => {
    const t = await serve({ RAGDOWN_QUERY_LOG: "true" });
    const { data } = await t.ask(SEARCH, { folder: "ops", query: "postgres", tag: "" });
    expect(data.searchDocuments).toEqual([expect.objectContaining({ path: "ops/backups.md" })]);
    const log = await readFile(join(t.config.dataDir, "query-log.jsonl"), "utf8");
    expect(JSON.parse(log)).not.toHaveProperty("filters");
  });

  it("holds topK to its range, and refuses an unknown folder and an empty query", async () => {
    const t = await serve();
    await t.write("ops/two.md", "# Two\n\npostgres again");
    await t.rag.sync(false);
    const hits = async (topK: number) =>
      (await t.ask(SEARCH, { folder: "ops", query: "postgres", topK })).data.searchDocuments.length;
    expect(await hits(0)).toBe(1);
    expect(await hits(1000)).toBe(2);
    expect(codeOf(await t.ask(SEARCH, { folder: "nope", query: "x" }))).toBe(ErrorCode.NotFound);
    expect(codeOf(await t.ask(SEARCH, { folder: "../ops", query: "x" }))).toBe(ErrorCode.NotFound);
    expect(codeOf(await t.ask(SEARCH, { folder: "ops", query: " " }))).toBe(ErrorCode.BadUserInput);
  });
});

const CONTEXT = `query ($folder: String!, $prompt: String!, $minScore: Float, $minRatio: Float, $maxChars: Int) {
  documentContext(
    folder: $folder, prompt: $prompt, minScore: $minScore, minRatio: $minRatio, maxChars: $maxChars
  )
}`;

describe("documentContext", () => {
  it("answers what the hook would add, every time it is asked, and logs nothing", async () => {
    const t = await serve({ RAGDOWN_QUERY_LOG: "true" });
    const prompt = "how do I run pg_restore on postgres";
    const expected = await new Scope(t.rag, "ops").context(prompt, undefined, { minScore: 0 });
    expect(expected).toContain("<ragdown-context");
    for (let call = 0; call < 2; call++) {
      const { data } = await t.ask(CONTEXT, { folder: "ops", prompt, minScore: 0 });
      expect(data.documentContext).toBe(expected);
    }
    await expect(readFile(join(t.config.dataDir, "query-log.jsonl"), "utf8")).rejects.toThrow();
  });

  it("is null for nothing similar, and refuses a value out of range", async () => {
    const t = await serve();
    const ask = (variables: Record<string, unknown>) =>
      t.ask(CONTEXT, { folder: "ops", prompt: "what should we cook for dinner", ...variables });
    expect((await ask({ minScore: 1 })).data).toEqual({ documentContext: null });
    expect(codeOf(await ask({ minRatio: 2 }))).toBe(ErrorCode.BadUserInput);
    expect(codeOf(await ask({ maxChars: -1 }))).toBe(ErrorCode.BadUserInput);
    expect(codeOf(await ask({ folder: "nope" }))).toBe(ErrorCode.NotFound);
  });
});

const RESOLVE = `query ($from: String!, $link: String!) {
  resolveLink(from: $from, link: $link) { path anchor }
}`;
const BACKLINKS =
  "query ($path: String!) { backlinks(path: $path) { path title lines { line text } } }";

describe("resolveLink and backlinks", () => {
  it("resolves a link to a document or an attachment, and a broken one to null", async () => {
    const t = await serve();
    await t.write("ops/img/plan.png", "png");
    await t.write("ops/pg.md", "---\naliases: [Elephant]\n---\n# Postgres");
    await t.rag.sync(false);
    const resolve = async (link: string) =>
      (await t.ask(RESOLVE, { from: "ops/backups.md", link })).data.resolveLink;
    expect(await resolve("backups#Restore")).toEqual({ path: "ops/backups.md", anchor: "Restore" });
    expect(await resolve("plan.png")).toEqual({ path: "ops/img/plan.png", anchor: null });
    expect(await resolve("Elephant")).toEqual({ path: "ops/pg.md", anchor: null });
    // Within the folder only: human/pg.md is never a candidate.
    expect(await resolve("pg")).toEqual({ path: "ops/pg.md", anchor: null });
    expect(await resolve("nothing")).toBeNull();
    expect(await resolve("../human/pg")).toBeNull();
  });

  it("lists the documents that link to one", async () => {
    const t = await serve();
    await t.write("ops/index.md", "# Index\n\nSee [[backups]].");
    await t.write("human/i.md", "# Mine\n\nSee [[backups]].");
    await t.rag.sync(false);
    expect((await t.ask(BACKLINKS, { path: "ops/backups.md" })).data.backlinks).toEqual([
      { path: "ops/index.md", title: "Index", lines: [{ line: 3, text: "See [[backups]]." }] },
    ]);
  });

  it("refuses a path outside a folder", async () => {
    const t = await serve();
    for (const path of PATHS_OUTSIDE) {
      expect(codeOf(await t.ask(BACKLINKS, { path })), path).toBe(ErrorCode.BadUserInput);
      expect(codeOf(await t.ask(RESOLVE, { from: path, link: "backups" })), path).toBe(
        ErrorCode.BadUserInput,
      );
    }
    expect(codeOf(await t.ask(BACKLINKS, { path: "ops/none.md" }))).toBe(ErrorCode.NotFound);
  });
});

const WRITE = `mutation ($path: String!, $text: String!, $overwrite: Boolean, $baseHash: String) {
  writeDocument(path: $path, text: $text, overwrite: $overwrite, baseHash: $baseHash) {
    path created hash
  }
}`;
const DELETE = "mutation ($path: String!) { deleteDocument(path: $path) }";
const MOVE =
  "mutation ($from: String!, $to: String!) { moveDocument(from: $from, to: $to) { from to updated } }";

/** The code and the reason of an answer's first error. */
const refusalOf = (answer: Awaited<ReturnType<typeof askGraphQL>>) => {
  const { code, reason } = answer.errors?.[0]?.extensions ?? {};
  return { code, reason };
};
const CHANGED = { code: ErrorCode.Conflict, reason: "changed" };
const EXISTS = { code: ErrorCode.Conflict, reason: "exists" };

describe("writing documents", () => {
  it("creates a document and indexes it before answering", async () => {
    const t = await serve();
    const { data } = await t.ask(WRITE, { path: "ops/new/deep.md", text: "# Deep\n\nkafka" });
    expect(data.writeDocument).toEqual({
      path: "ops/new/deep.md",
      created: true,
      hash: expect.stringMatching(/^[0-9a-f]{64}$/),
    });
    const found = await t.ask(SEARCH, { folder: "ops", query: "kafka" });
    expect(found.data.searchDocuments[0].path).toBe("ops/new/deep.md");
  });

  it("overwrites only when told to", async () => {
    const t = await serve();
    const write = { path: "ops/backups.md", text: "# Replaced" };
    expect(refusalOf(await t.ask(WRITE, write))).toEqual(EXISTS);
    expect(await readFile(join(t.docsDir, "ops/backups.md"), "utf8")).toBe(BACKUPS);
    const { data } = await t.ask(WRITE, { ...write, overwrite: true });
    expect(data.writeDocument.created).toBe(false);
    expect(await readFile(join(t.docsDir, "ops/backups.md"), "utf8")).toBe("# Replaced");
  });

  it("saves an edit only to the version it was made to", async () => {
    const t = await serve();
    const path = "ops/backups.md";
    const { hash } = (await t.ask(READ, { path })).data.document;
    const saved = (await t.ask(WRITE, { path, text: "# One", baseHash: hash })).data.writeDocument;
    expect(saved.created).toBe(false);

    await writeFile(join(t.docsDir, path), "# By an agent");
    const stale = { path, text: "# Two", baseHash: saved.hash };
    expect(refusalOf(await t.ask(WRITE, stale))).toEqual(CHANGED);
    expect(await readFile(join(t.docsDir, path), "utf8")).toBe("# By an agent");

    await rm(join(t.docsDir, path));
    expect(refusalOf(await t.ask(WRITE, stale))).toEqual(CHANGED);
    expect(codeOf(await t.ask(WRITE, { ...stale, baseHash: "nope" }))).toBe(ErrorCode.BadUserInput);
  });

  it("keeps the CRLF line endings of the version edited", async () => {
    const t = await serve();
    const path = "ops/backups.md";
    await writeFile(join(t.docsDir, path), "# One\r\n\r\nTwo");
    const { hash } = (await t.ask(READ, { path })).data.document;
    await t.ask(WRITE, { path, text: "# One\n\nThree", baseHash: hash });
    expect(await readFile(join(t.docsDir, path), "utf8")).toBe("# One\r\n\r\nThree");
  });

  it("moves a document within its folder and rewrites the links to it", async () => {
    const t = await serve();
    await t.write("ops/index.md", "# Index\n\nSee [[backups]].");
    await t.rag.sync(false);
    const move = { from: "ops/backups.md", to: "ops/how/dumps.md" };
    expect((await t.ask(MOVE, move)).data.moveDocument).toEqual({
      ...move,
      updated: ["ops/index.md"],
    });
    expect(refusalOf(await t.ask(MOVE, { from: "ops/how/dumps.md", to: "ops/index.md" }))).toEqual(
      EXISTS,
    );
    expect(codeOf(await t.ask(MOVE, move))).toBe(ErrorCode.NotFound);
    const across = { from: "ops/index.md", to: "human/index.md" };
    expect(codeOf(await t.ask(MOVE, across))).toBe(ErrorCode.BadUserInput);
  });

  it("deletes a document", async () => {
    const t = await serve();
    const path = "ops/backups.md";
    expect((await t.ask(DELETE, { path })).data.deleteDocument).toBe(path);
    expect((await t.ask(PATHS, { folder: "ops" })).data.documents).toEqual([]);
    expect(codeOf(await t.ask(DELETE, { path }))).toBe(ErrorCode.NotFound);
  });

  it("refuses a path outside a folder, or one that would not be indexed", async () => {
    const t = await serve();
    const outside = await tempSetup();
    closers.push(outside.cleanup);
    await symlink(outside.docsDir, join(t.docsDir, "ops/out"));
    for (const path of [
      ...PATHS_OUTSIDE,
      "/ops/abs.md",
      "ops/.hidden/x.md",
      "ops/x.txt",
      "ops/out/x.md",
    ]) {
      const from = "ops/backups.md";
      expect(codeOf(await t.ask(WRITE, { path, text: "x", overwrite: true })), path).toBe(
        ErrorCode.BadUserInput,
      );
      expect(codeOf(await t.ask(DELETE, { path })), path).toBe(ErrorCode.BadUserInput);
      expect(codeOf(await t.ask(MOVE, { from, to: path })), path).toBe(ErrorCode.BadUserInput);
      expect(codeOf(await t.ask(MOVE, { from: path, to: "ops/y.md" })), path).toBe(
        ErrorCode.BadUserInput,
      );
    }
    expect(await readdir(outside.docsDir)).toEqual([]);
    expect(await readFile(join(t.docsDir, "loose.md"), "utf8")).toBe("# Loose");
  });

  it("refuses every write on a read-only server, and without the token", async () => {
    const readOnly = await serve({ RAGDOWN_READ_ONLY: "true" });
    const t = await serve();
    for (const [query, variables] of [
      [WRITE, { path: "ops/new.md", text: "x" }],
      [DELETE, { path: "ops/backups.md" }],
      [MOVE, { from: "ops/backups.md", to: "ops/b.md" }],
    ] as const) {
      expect(codeOf(await readOnly.ask(query, variables))).toBe(ErrorCode.Forbidden);
      expect(codeOf(await t.ask(query, variables, "wrong"))).toBe(ErrorCode.Unauthenticated);
    }
    for (const { docsDir } of [readOnly, t]) {
      expect(await readdir(join(docsDir, "ops"))).toEqual(["backups.md"]);
    }
  });
});

describe("the size of a document", () => {
  // JSON doubles every character of it. One long line, so that it is a handful of chunks.
  const largest = '"'.repeat(defaults.maxUploadBytes);

  it("takes maxUploadBytes of text, and not a byte more", async () => {
    const t = await serve();
    const path = "ops/big.md";
    expect(codeOf(await t.ask(WRITE, { path, text: `${largest}"` }))).toBe(ErrorCode.BadUserInput);
    const { data } = await t.ask(WRITE, { path, text: largest });
    expect(data.writeDocument.created).toBe(true);
  });

  it("keeps the smaller cap for a caller without the token", async () => {
    const t = await serve();
    const text = "x".repeat(defaults.maxBodyBytes);
    const answer = await t.ask(WRITE, { path: "ops/big.md", text }, "wrong");
    expect(answer.status).toBe(413);
  });
});
