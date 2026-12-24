import { mkdir, readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { ErrorCode } from "@cubicecho/server-kit/graphql";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { Folders } from "../../server/folders/folders.ts";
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
const FIELDS =
  "name title mcp hook { topK minScore minRatio maxChars } mcpPath files chunks createdBy";
const LIST = `{ folders { ${FIELDS} } looseFiles }`;
const CREATE = `mutation ($name: String!, $title: String, $mcp: Boolean, $hook: HookSettingsChanges) {
  createFolder(name: $name, title: $title, mcp: $mcp, hook: $hook) { ${FIELDS} }
}`;
const UPDATE = `mutation ($name: String!, $changes: FolderChanges!) {
  updateFolder(name: $name, changes: $changes) { ${FIELDS} }
}`;
const DELETE = `mutation ($name: String!, $confirm: String!) {
  deleteFolder(name: $name, confirm: $confirm)
}`;
const DELETE_LOOSE = "mutation ($name: String!) { deleteLooseFile(name: $name) }";

const NO_HOOK = { topK: null, minScore: null, minRatio: null, maxChars: null };

/** The real app over the folders `ops`, with MCP on, and `human`, and a file outside both. */
async function serve(env: Record<string, string> = {}) {
  const t = await tempSetup({ RAGDOWN_TOKEN: TOKEN, ...env }, "folders");
  closers.push(t.cleanup);
  await t.write("ops/backups.md", "# Backups\n\nRun pg_restore twice.");
  await t.write("human/one.md", "# One");
  await t.write("loose.md", "# Loose");
  const folders = new Folders(t.docsDir, database.client);
  await folders.update("ops", { title: "Operations", mcp: true });
  const rag = await Ragdown.start(t.config);
  closers.push(() => rag.close());
  await rag.sync(false);
  let endpointChanges = 0;
  const app = await serveApp({
    ready: Promise.resolve(rag),
    config: t.config,
    database,
    onEndpointsChange: () => {
      endpointChanges += 1;
    },
  });
  closers.push(app.close);
  const ask = (query: string, variables?: Record<string, unknown>, token = TOKEN) =>
    askGraphQL(app.url, query, { variables, token });
  return {
    ...t,
    rag,
    folders,
    ask,
    update: (name: string, changes: unknown) => ask(UPDATE, { name, changes }),
    names: async () =>
      (await ask("{ folders { name } }")).data.folders.map((each: { name: string }) => each.name),
    endpointChanges: () => endpointChanges,
  };
}

describe("folders and looseFiles", () => {
  it("lists the folders with their settings and counts, and the files outside them", async () => {
    const t = await serve();
    await t.folders.create("agents", { createdBy: "ragdown_create_folder" });

    expect((await t.ask(LIST)).data).toEqual({
      folders: [
        {
          name: "agents",
          title: "agents",
          mcp: false,
          hook: NO_HOOK,
          mcpPath: "/mcp/agents",
          files: 0,
          chunks: 0,
          createdBy: "ragdown_create_folder",
        },
        {
          name: "human",
          title: "human",
          mcp: false,
          hook: NO_HOOK,
          mcpPath: "/mcp/human",
          files: 1,
          chunks: 1,
          createdBy: null,
        },
        {
          name: "ops",
          title: "Operations",
          mcp: true,
          hook: NO_HOOK,
          mcpPath: "/mcp/ops",
          files: 1,
          chunks: 1,
          createdBy: null,
        },
      ],
      looseFiles: ["loose.md"],
    });
    const indexed = (await t.rag.documents()).map((doc) => doc.path);
    expect(indexed).toEqual(["human/one.md", "ops/backups.md"]);
  });

  it("counts only a folder's own documents, whatever other folder its name begins", async () => {
    const t = await serve();
    await t.write("ops-old/a.md", "# A");
    await t.rag.sync(false);
    const { data } = await t.ask("{ folders { name files } }");
    expect(data.folders).toContainEqual({ name: "ops", files: 1 });
  });
});

describe("the token", () => {
  it.each([
    { field: "folders", query: "{ folders { name } }" },
    { field: "looseFiles", query: "{ looseFiles }" },
    { field: "createFolder", query: CREATE, variables: { name: "new" } },
    { field: "updateFolder", query: UPDATE, variables: { name: "ops", changes: { mcp: false } } },
    { field: "deleteFolder", query: DELETE, variables: { name: "ops", confirm: "ops" } },
    { field: "deleteLooseFile", query: DELETE_LOOSE, variables: { name: "loose.md" } },
  ])("is needed for $field", async ({ query, variables }) => {
    const t = await serve();
    expect(codeOf(await t.ask(query, variables, "wrong"))).toBe(ErrorCode.Unauthenticated);
    expect(await t.names()).toEqual(["human", "ops"]);
    expect(await t.folders.find("ops")).toMatchObject({ mcp: true });
    expect(await readdir(t.docsDir)).toContain("loose.md");
    expect(t.endpointChanges()).toBe(0);
  });
});

describe("createFolder", () => {
  it("makes the directory and saves the settings", async () => {
    const t = await serve();
    const { data } = await t.ask(CREATE, {
      name: "Work notes",
      title: "Work",
      mcp: true,
      hook: { topK: 2 },
    });
    expect(data.createFolder).toEqual({
      name: "Work notes",
      title: "Work",
      mcp: true,
      hook: { ...NO_HOOK, topK: 2 },
      mcpPath: "/mcp/Work%20notes",
      files: 0,
      chunks: 0,
      createdBy: null,
    });
    // No settings file is written.
    expect(await readdir(join(t.docsDir, "Work notes"))).toEqual([]);
  });

  it("is for people only until MCP is turned on", async () => {
    const t = await serve();
    const { data } = await t.ask(CREATE, { name: "new" });
    expect(data.createFolder).toMatchObject({ title: "new", mcp: false, hook: NO_HOOK });
  });

  it("refuses a name that is taken", async () => {
    const t = await serve();
    expect(codeOf(await t.ask(CREATE, { name: "ops" }))).toBe(ErrorCode.Conflict);
    expect(await t.folders.find("ops")).toMatchObject({ title: "Operations", mcp: true });
  });

  it.each([
    { name: ".hidden" },
    { name: "-dash" },
    { name: "a/b" },
    { name: ".." },
    { name: "" },
    { name: "node_modules" },
    { name: "new", title: null },
    { name: "new", mcp: null },
    { name: "new", mcp: "yes" },
    { name: "new", hook: null },
    { name: "new", hook: { minRatio: 2 } },
  ])("refuses $0", async (variables) => {
    const t = await serve();
    expect(codeOf(await t.ask(CREATE, variables))).toBe(ErrorCode.BadUserInput);
    expect(await t.names()).toEqual(["human", "ops"]);
  });

  it("gives a folder that reuses a deleted one's name nothing of its settings", async () => {
    const t = await serve();
    await t.ask(DELETE, { name: "ops", confirm: "ops" });
    const { data } = await t.ask(CREATE, { name: "ops" });
    expect(data.createFolder).toMatchObject({ title: "ops", mcp: false, files: 0 });
  });
});

describe("updateFolder", () => {
  it("renames a folder with its settings, and answers once the index has the new paths", async () => {
    const t = await serve();
    const { data } = await t.update("human", { name: "people", title: "People", mcp: true });
    expect(data.updateFolder).toMatchObject({
      name: "people",
      title: "People",
      mcp: true,
      mcpPath: "/mcp/people",
      files: 1,
      chunks: 1,
    });
    const indexed = (await t.rag.documents()).map((doc) => doc.path);
    expect(indexed).toEqual(["ops/backups.md", "people/one.md"]);
    expect(await t.names()).toEqual(["ops", "people"]);
  });

  it("changes only what it is given, and an empty title goes back to the name", async () => {
    const t = await serve();
    const off = await t.update("ops", { mcp: false });
    expect(off.data.updateFolder).toMatchObject({ title: "Operations", mcp: false });
    const untitled = await t.update("ops", { title: "" });
    expect(untitled.data.updateFolder).toMatchObject({ title: "ops", mcp: false });
  });

  it("sets a hook default, keeps the ones left out and removes a null one", async () => {
    const t = await serve();
    const tuned = await t.update("ops", { hook: { topK: 6, minScore: 0.5 } });
    expect(tuned.data.updateFolder.hook).toEqual({ ...NO_HOOK, topK: 6, minScore: 0.5 });
    const cleared = await t.update("ops", { hook: { topK: null } });
    expect(cleared.data.updateFolder.hook).toEqual({ ...NO_HOOK, minScore: 0.5 });
    expect(await t.folders.hookDefaults("ops")).toEqual({ min_score: 0.5 });
    const emptied = await t.update("ops", { hook: { minScore: null } });
    expect(emptied.data.updateFolder).toMatchObject({
      title: "Operations",
      mcp: true,
      hook: NO_HOOK,
    });
  });

  it("refuses a folder that is not there, and a name that is taken", async () => {
    const t = await serve();
    expect(codeOf(await t.update("nope", { mcp: true }))).toBe(ErrorCode.NotFound);
    expect(codeOf(await t.update("human", { name: "ops" }))).toBe(ErrorCode.Conflict);
    expect(await t.names()).toEqual(["human", "ops"]);
  });

  it.each([
    { name: null },
    { title: null },
    { mcp: null },
    { hook: null },
    { name: "../out" },
    { mcp: "yes" },
    { hook: { topK: 1.5 } },
    { hook: { minRatio: 2 } },
    { hook: { maxChars: "many" } },
    { hook: 4 },
  ])("refuses $0, and changes nothing", async (changes) => {
    const t = await serve();
    const answer = await t.update("ops", { title: "Changed", ...changes });
    expect(codeOf(answer)).toBe(ErrorCode.BadUserInput);
    expect(await t.folders.find("ops")).toMatchObject({ title: "Operations", mcp: true, hook: {} });
  });
});

describe("deleteFolder", () => {
  it("deletes the folder and its files, and answers once the index has let go of them", async () => {
    const t = await serve();
    expect((await t.ask(DELETE, { name: "ops", confirm: "ops" })).data).toEqual({
      deleteFolder: "ops",
    });
    expect((await t.rag.documents()).map((doc) => doc.path)).toEqual(["human/one.md"]);
    expect(await readdir(t.docsDir)).not.toContain("ops");
    expect(codeOf(await t.ask(DELETE, { name: "ops", confirm: "ops" }))).toBe(ErrorCode.NotFound);
  });

  it.each(["", "Ops", "ops ", "human"])("refuses %j as the repeated name", async (confirm) => {
    const t = await serve();
    const answer = await t.ask(DELETE, { name: "ops", confirm });
    expect(codeOf(answer)).toBe(ErrorCode.BadUserInput);
    expect(await readFile(join(t.docsDir, "ops/backups.md"), "utf8")).toContain("pg_restore");
  });

  it("refuses when the name is not repeated at all", async () => {
    const t = await serve();
    const unconfirmed = await t.ask('mutation { deleteFolder(name: "ops") }');
    expect(codeOf(unconfirmed)).toBe("GRAPHQL_VALIDATION_FAILED");
    expect(await readFile(join(t.docsDir, "ops/backups.md"), "utf8")).toContain("pg_restore");
  });
});

describe("deleteLooseFile", () => {
  it.each(["ops/backups.md", "ops", "../loose.md", "keep.txt", "missing.md", ""])(
    "refuses %j, which looseFiles does not list",
    async (name) => {
      const t = await serve();
      await t.write("keep.txt", "not markdown");
      expect(codeOf(await t.ask(DELETE_LOOSE, { name }))).toBe(ErrorCode.NotFound);
      expect((await readdir(t.docsDir)).sort()).toEqual(["human", "keep.txt", "loose.md", "ops"]);
      expect(await readdir(join(t.docsDir, "ops"))).toEqual(["backups.md"]);
    },
  );

  it("deletes a file looseFiles lists, and nothing else", async () => {
    const t = await serve();
    await t.write("keep.txt", "not markdown");
    expect((await t.ask(DELETE_LOOSE, { name: "loose.md" })).data).toEqual({
      deleteLooseFile: "loose.md",
    });
    expect((await t.ask("{ looseFiles }")).data.looseFiles).toEqual([]);
    expect((await readdir(t.docsDir)).sort()).toEqual(["human", "keep.txt", "ops"]);
  });
});

describe("a read-only server", () => {
  it.each([
    { change: "make a folder", query: CREATE, variables: { name: "new" } },
    {
      change: "rename a folder",
      query: UPDATE,
      variables: { name: "ops", changes: { name: "operations", mcp: false } },
    },
    { change: "delete a folder", query: DELETE, variables: { name: "ops", confirm: "ops" } },
    { change: "delete a loose file", query: DELETE_LOOSE, variables: { name: "loose.md" } },
  ])("refuses to $change", async ({ query, variables }) => {
    const t = await serve({ RAGDOWN_READ_ONLY: "true" });
    expect(codeOf(await t.ask(query, variables))).toBe(ErrorCode.Forbidden);
    expect((await readdir(t.docsDir)).sort()).toEqual(["human", "loose.md", "ops"]);
    // The refused rename did not turn MCP off either.
    expect(await t.folders.find("ops")).toMatchObject({ title: "Operations", mcp: true });
    expect(t.endpointChanges()).toBe(0);
  });

  it("still changes a folder's settings", async () => {
    const t = await serve({ RAGDOWN_READ_ONLY: "true" });
    const changes = { name: "ops", title: "Ops", mcp: false, hook: { topK: 2 } };
    const { data } = await t.update("ops", changes);
    expect(data.updateFolder).toMatchObject({ ...changes, hook: { ...NO_HOOK, topK: 2 } });
  });
});

describe("the endpoints", () => {
  it("are said to change when a folder does, and not when a change is refused", async () => {
    const t = await serve();
    await mkdir(join(t.docsDir, "taken"));
    await t.ask(CREATE, { name: "notes" });
    expect(t.endpointChanges()).toBe(1);
    await t.update("notes", { mcp: true });
    expect(t.endpointChanges()).toBe(2);
    await t.update("notes", { name: "journal" });
    expect(t.endpointChanges()).toBe(3);
    await t.ask(DELETE, { name: "journal", confirm: "journal" });
    expect(t.endpointChanges()).toBe(4);

    await t.ask(CREATE, { name: "taken" });
    await t.update("gone", { mcp: true });
    await t.update("ops", { name: "taken" });
    await t.ask(DELETE, { name: "ops", confirm: "no" });
    expect(t.endpointChanges()).toBe(4);
  });
});
