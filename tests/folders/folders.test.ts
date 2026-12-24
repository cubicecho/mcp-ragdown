import { chmod, mkdir, readdir, rename, rm, symlink } from "node:fs/promises";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { DatabaseClient } from "../../server/db/client.ts";
import type { folderSettings } from "../../server/db/schema.ts";
import { Folders } from "../../server/folders/folders.ts";
import { type TestDatabase, tempSetup, testDatabase } from "../helpers.ts";

/** Root writes whatever the mode says. */
const IS_ROOT = process.getuid?.() === 0;
/** Everything there is to save about a folder. */
const SETTINGS = {
  title: "Operations",
  mcp: true,
  createdBy: "ragdown_create_folder",
  hook: { top_k: 0, min_score: 0.123456789012345, min_ratio: 0.5, max_chars: 999_999_999_999 },
};

let database: TestDatabase;
beforeAll(async () => {
  database = await testDatabase();
});
afterAll(() => database.close());

const closers: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const close of closers.splice(0).reverse()) {
    await close();
  }
  await database.empty();
});

/** The folders of a docs dir with one folder, `ops`, that has every setting. */
async function setup() {
  const t = await tempSetup({}, "folders");
  closers.push(t.cleanup);
  const lines: string[] = [];
  vi.spyOn(console, "error").mockImplementation((line: string) => {
    lines.push(line);
  });
  const folders = new Folders(t.docsDir, database.client);
  await folders.create("ops", SETTINGS);
  await t.write("ops/a.md", "# A");
  const names = async () => (await folders.list()).map((folder) => folder.name);
  return { ...t, folders, lines, names };
}

/** Makes the database refuse every row called `name` until the test ends. */
async function refuseRows(name: string) {
  await database.client.execute(
    `alter table folder_settings add constraint ck_test check (name <> '${name}')`,
  );
  closers.push(() =>
    database.client.execute("alter table folder_settings drop constraint ck_test"),
  );
}

/** Makes the database refuse a change only as its transaction commits, until the test ends. */
async function refuseCommits() {
  await database.client.execute(
    "alter table folder_settings add constraint uq_test unique (mcp) deferrable initially deferred",
  );
  closers.push(() =>
    database.client.execute("alter table folder_settings drop constraint uq_test"),
  );
}

/** The test's database, with `meanwhile` run between a read of every row and its answer. */
function clientWithChangeAfterRead(meanwhile: () => Promise<unknown>): DatabaseClient {
  const select = () => ({
    from: async (table: typeof folderSettings) => {
      const rows = await database.client.select().from(table);
      await meanwhile();
      return rows;
    },
  });
  return new Proxy(database.client, {
    get: (client, key) => (key === "select" ? select : Reflect.get(client, key)),
  });
}

describe("Folders", () => {
  it("keeps every setting, and writes nothing into the folder", async () => {
    const t = await setup();
    expect(await t.folders.find("ops")).toEqual({ name: "ops", ...SETTINGS });
    expect(await t.folders.list()).toEqual([{ name: "ops", ...SETTINGS }]);
    expect(await t.folders.hookDefaults("ops")).toEqual(SETTINGS.hook);
    expect(await readdir(join(t.docsDir, "ops"))).toEqual(["a.md"]);
  });

  it("lists the directories the indexer walks, with the defaults for one that has no row", async () => {
    const t = await setup();
    await mkdir(join(t.docsDir, "new"));
    await mkdir(join(t.docsDir, ".hidden"));
    await symlink(join(t.docsDir, "ops"), join(t.docsDir, "linked"));
    await t.write("loose.md", "# Loose");
    expect(await t.names()).toEqual(["new", "ops"]);
    const defaults = { title: "new", mcp: false, createdBy: "", hook: {} };
    expect(await t.folders.find("new")).toEqual({ name: "new", ...defaults });
    expect(await t.folders.hookDefaults("new")).toEqual({});
    for (const name of ["", ".hidden", "linked", "loose.md", "nope", "ops/..", "../docs"]) {
      expect(await t.folders.find(name), name).toBeUndefined();
    }
  });

  it("changes only what a change names", async () => {
    const t = await setup();
    const { folder } = await t.folders.update("ops", {
      title: " ",
      hook: { top_k: null, max_chars: 10 },
    });
    expect(folder).toEqual({
      name: "ops",
      ...SETTINGS,
      title: "ops",
      hook: { min_score: SETTINGS.hook.min_score, min_ratio: 0.5, max_chars: 10 },
    });
    expect((await t.folders.update("ops", {})).folder).toEqual(folder);
    await expect(t.folders.update("nope", { mcp: true })).rejects.toMatchObject({ status: 404 });
  });

  it("takes the settings along when a folder is renamed", async () => {
    const t = await setup();
    const { folder, renamed } = await t.folders.update("ops", { rename: "runbooks", mcp: false });
    expect(renamed).toBe(true);
    expect(folder).toEqual({ name: "runbooks", ...SETTINGS, mcp: false });
    expect(await t.names()).toEqual(["runbooks"]);
    expect(await readdir(join(t.docsDir, "runbooks"))).toEqual(["a.md"]);

    await t.folders.create("other");
    for (const [rename, status] of [
      ["other", 409],
      ["../up", 400],
      [".hidden", 400],
    ] as const) {
      await expect(t.folders.update("runbooks", { rename })).rejects.toMatchObject({ status });
    }
    expect(await t.folders.find("runbooks")).toMatchObject({ title: "Operations" });
  });

  it("gives a new folder nothing of a deleted one's, however either came about", async () => {
    const t = await setup();
    await t.folders.delete("ops");
    await mkdir(join(t.docsDir, "ops"));
    expect(await t.folders.find("ops")).toMatchObject({ title: "ops", mcp: false, hook: {} });

    // Deleted outside the server: what is saved goes with the next look at the folders.
    await t.folders.update("ops", { mcp: true });
    await t.folders.create("other");
    await rm(join(t.docsDir, "ops"), { recursive: true });
    await t.folders.forgetMissing();
    await mkdir(join(t.docsDir, "ops"));
    expect((await t.folders.find("ops"))?.mcp).toBe(false);
    expect(t.lines).toEqual(["[db] cleared the settings of folders that are gone: ops"]);

    // And before that look, when the server itself makes the new one, or renames one to it.
    for (const reuse of [
      () => t.folders.create("ops"),
      () => t.folders.update("other", { rename: "ops" }),
    ]) {
      await t.folders.update("ops", { mcp: true });
      await rm(join(t.docsDir, "ops"), { recursive: true });
      await reuse();
      expect((await t.folders.find("ops"))?.mcp).toBe(false);
    }
  });

  it("takes a folder renamed outside the server for a new one", async () => {
    const t = await setup();
    await rename(join(t.docsDir, "ops"), join(t.docsDir, "runbooks"));
    expect(await t.folders.list()).toEqual([
      { name: "runbooks", title: "runbooks", mcp: false, createdBy: "", hook: {} },
    ]);
  });

  it("keeps the settings of a folder renamed while the missing ones are looked for", async () => {
    const t = await setup();
    await t.folders.create("gone");
    await rm(join(t.docsDir, "gone"), { recursive: true });
    const client = clientWithChangeAfterRead(() => t.folders.update("ops", { rename: "runbooks" }));
    await new Folders(t.docsDir, client).forgetMissing();
    expect(await t.folders.find("runbooks")).toEqual({ name: "runbooks", ...SETTINGS });
    expect(t.lines).toEqual(["[db] cleared the settings of folders that are gone: gone"]);
  });

  it("clears nothing while the docs dir is gone or shows no folders", async () => {
    const t = await setup();
    const away = join(t.root, "away");
    await rename(t.docsDir, away);
    expect(await t.folders.list()).toEqual([]);
    await mkdir(t.docsDir);
    await t.folders.forgetMissing();
    await rm(t.docsDir, { recursive: true });
    await rename(away, t.docsDir);
    expect(await t.folders.find("ops")).toEqual({ name: "ops", ...SETTINGS });
    expect(t.lines).toEqual([]);
  });
});

describe("Folders, when one half of a change fails", () => {
  it("makes no directory the database has no room for, and saves nothing for one that is taken", async () => {
    const t = await setup();
    await refuseRows("new");
    await expect(t.folders.create("new", { mcp: true })).rejects.toThrow(
      "the folder's settings were not saved: the database did not take them",
    );
    expect(await t.names()).toEqual(["ops"]);
    expect(t.lines).toEqual([expect.stringMatching(/^\[db\] saving a folder's settings failed/)]);

    await t.write("taken", "a file");
    for (const name of ["ops", "taken"]) {
      await expect(t.folders.create(name, { mcp: false })).rejects.toMatchObject({ status: 409 });
    }
    expect((await t.folders.find("ops"))?.mcp).toBe(true);
  });

  it("puts the directory back when the commit fails", async () => {
    const t = await setup();
    await t.folders.create("private");
    await refuseCommits();
    await expect(t.folders.create("new", { mcp: true })).rejects.toThrow("were not saved");
    await expect(t.folders.update("private", { rename: "x", mcp: true })).rejects.toThrow(
      "were not saved",
    );
    expect(await t.names()).toEqual(["ops", "private"]);
    expect((await t.folders.find("private"))?.mcp).toBe(false);
  });

  it("leaves the directory when the new name is not saved", async () => {
    const t = await setup();
    await refuseRows("runbooks");
    await expect(t.folders.update("ops", { rename: "runbooks" })).rejects.toThrow("were not saved");
    expect(await t.folders.list()).toEqual([{ name: "ops", ...SETTINGS }]);
  });

  it.skipIf(IS_ROOT)("keeps the settings when the disk refuses", async () => {
    const t = await setup();
    await chmod(t.docsDir, 0o555);
    closers.push(() => chmod(t.docsDir, 0o755));
    await expect(t.folders.create("new")).rejects.toMatchObject({ code: "EACCES" });
    await expect(t.folders.update("ops", { rename: "x" })).rejects.toMatchObject({
      code: "EACCES",
    });
    await expect(t.folders.delete("ops")).rejects.toMatchObject({ code: "EACCES" });
    await chmod(t.docsDir, 0o755);
    expect(await t.folders.list()).toEqual([{ name: "ops", ...SETTINGS }]);
  });

  it("does not say what the database said", async () => {
    const t = await setup();
    const away = await testDatabase();
    await away.close();
    const folders = new Folders(t.docsDir, away.client);
    await expect(folders.find("ops")).rejects.toThrow(
      "the folders' settings could not be read: the database did not answer",
    );
    expect(t.lines).toEqual([
      expect.stringMatching(/^\[db\] reading the folders' settings failed/),
    ]);
  });
});
