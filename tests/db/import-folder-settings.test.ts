import { chmod, mkdir, readdir, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { importFolderSettings } from "../../server/db/import-folder-settings.ts";
import { Folders } from "../../server/folders/folders.ts";
import { type TestDatabase, tempSetup, testDatabase } from "../helpers.ts";

const FILE = ".ragdown.json";
const IMPORTED = `${FILE}.imported`;
/** Root writes whatever the mode says. */
const IS_ROOT = process.getuid?.() === 0;

/** The settings files of a docs dir an older version served, as people and agents left them. */
const FILES: Record<string, string> = {
  work: '{\n  "title": "Work notes",\n  "mcp": true,\n  "hook": { "top_k": 6, "min_score": 0.55 },\n  "color": "blue"\n}\n',
  research: '{\n  "mcp": true,\n  "created_by": "ragdown_create_folder"\n}\n',
  people: '{\n  "mcp": false\n}\n',
  "My recipes":
    '{ "title": "  Recipes  ", "mcp": "yes", "hook": { "min_ratio": 7, "max_chars": 900 } }',
  broken: '{ "mcp": true,',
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

/** A docs dir with those files, a folder with none and a loose file, and what the import logs. */
async function setup(files: Record<string, string> = FILES) {
  const t = await tempSetup({}, "folders");
  closers.push(t.cleanup);
  for (const [folder, text] of Object.entries(files)) {
    await t.write(`${folder}/${FILE}`, text);
    await t.write(`${folder}/notes/a.md`, "# A");
  }
  await t.write("plain/b.md", "# B");
  await t.write("loose.md", "# Loose");
  const lines: string[] = [];
  vi.spyOn(console, "error").mockImplementation((line: string) => {
    lines.push(line);
  });
  return {
    ...t,
    lines,
    run: () => importFolderSettings(database.client, t.docsDir),
    folders: new Folders(t.docsDir, database.client),
  };
}

describe("importFolderSettings", () => {
  it("imports every folder's settings, renames the files and logs one line", async () => {
    const t = await setup();

    await t.run();

    const plain = { mcp: false, createdBy: "", hook: {} };
    expect(await t.folders.list()).toEqual([
      { ...plain, name: "broken", title: "broken" },
      { ...plain, name: "My recipes", title: "Recipes", hook: { max_chars: 900 } },
      { ...plain, name: "people", title: "people" },
      { ...plain, name: "plain", title: "plain" },
      {
        name: "research",
        title: "research",
        mcp: true,
        createdBy: "ragdown_create_folder",
        hook: {},
      },
      {
        name: "work",
        title: "Work notes",
        mcp: true,
        createdBy: "",
        hook: { top_k: 6, min_score: 0.55 },
      },
    ]);
    // The renamed file is the one there was, with the keys nothing reads.
    expect(await readdir(join(t.docsDir, "work"))).toEqual([IMPORTED, "notes"]);
    expect(await readFile(join(t.docsDir, "work", IMPORTED), "utf8")).toBe(FILES.work);
    expect(await readdir(join(t.docsDir, "broken"))).toEqual([FILE, "notes"]);
    expect(t.lines).toEqual([
      expect.stringMatching(/^\[ragdown\] ignoring .*broken/),
      expect.stringMatching(/^\[db\] imported the settings of 4 folder\(s\)/),
    ]);
  });

  it("runs once: a file that turns up later is not read", async () => {
    const t = await setup();
    await t.run();
    await t.write(`plain/${FILE}`, '{ "mcp": true }');

    await t.run();

    expect((await t.folders.find("plain"))?.mcp).toBe(false);
    expect(await readdir(join(t.docsDir, "plain"))).toContain(FILE);
  });

  it("is done when no folder has a file, without a word", async () => {
    const t = await setup({});
    await t.run();
    await t.write(`plain/${FILE}`, '{ "mcp": true }');
    await t.run();
    expect((await t.folders.find("plain"))?.mcp).toBe(false);
    expect(t.lines).toEqual([]);
  });

  it("waits for a docs dir that is not there, or shows no folders", async () => {
    const t = await setup();
    const elsewhere = join(t.root, "not-mounted");
    await importFolderSettings(database.client, elsewhere);
    await mkdir(elsewhere);
    await importFolderSettings(database.client, elsewhere);
    expect(t.lines).toEqual([]);

    await t.run();
    expect((await t.folders.find("work"))?.mcp).toBe(true);
  });

  it("keeps what is already saved for a folder", async () => {
    const t = await setup();
    await t.folders.update("work", { title: "Saved" });
    await t.run();
    expect(await t.folders.find("work")).toMatchObject({ title: "Saved", mcp: false });
  });

  it("keeps the file of an earlier import", async () => {
    const t = await setup();
    await t.write(`work/${IMPORTED}`, "earlier");
    await t.run();
    expect(await readFile(join(t.docsDir, "work", IMPORTED), "utf8")).toBe("earlier");
    expect((await t.folders.find("work"))?.mcp).toBe(true);
    expect(t.lines.at(-1)).toMatch(/not read again: work \(there is already/);
  });

  it.skipIf(IS_ROOT)("imports from a docs dir it cannot write to, and only once", async () => {
    const t = await setup();
    const dirs = [t.docsDir, ...Object.keys(FILES).map((folder) => join(t.docsDir, folder))];
    for (const dir of dirs) {
      await chmod(dir, 0o555);
      closers.push(() => chmod(dir, 0o755));
    }
    await t.run();
    expect(await readdir(join(t.docsDir, "work"))).toContain(FILE);
    await t.folders.update("work", { mcp: false });

    await t.run();

    expect((await t.folders.find("work"))?.mcp).toBe(false);
    expect(t.lines.filter((line) => line.startsWith("[db]"))).toHaveLength(1);
  });

  it("imports nothing when the database does not take all of it", async () => {
    const t = await setup();
    await database.client.execute(
      "alter table folder_settings add constraint ck_test check (name <> 'work')",
    );
    closers.push(() =>
      database.client.execute("alter table folder_settings drop constraint ck_test"),
    );
    await expect(t.run()).rejects.toThrow();
    expect((await t.folders.find("research"))?.mcp).toBe(false);
    expect(await readdir(join(t.docsDir, "research"))).toContain(FILE);
    await rm(join(t.docsDir, "work"), { recursive: true });

    await t.run();
    expect((await t.folders.find("research"))?.mcp).toBe(true);
  });
});
