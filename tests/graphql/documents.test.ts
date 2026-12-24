import { rm, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { ErrorCode } from "@cubicecho/server-kit/graphql";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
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
