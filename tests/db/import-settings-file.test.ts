import { chmod, readdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { ServerSettings } from "../../server/core/server-settings.ts";
import { importSettingsFile } from "../../server/db/import-settings-file.ts";
import { findSavedSettings, saveSettings } from "../../server/db/settings-store.ts";
import { type TestDatabase, tempSetup, testDatabase } from "../helpers.ts";

const FILE = ".ragdown-server.json";
/** Every setting the file can hold. */
const EVERY_SETTING: ServerSettings = {
  embedder: "hash",
  watch: false,
  root_mcp: true,
  text_limit: 999_999_999_999,
  max_per_document: 0,
  follow_links: 2,
  query_log: false,
  lan_advertise: false,
  public_url: "http://ragdown.lan:8080",
  hook: { top_k: 3, min_score: 0.123456789012345, min_ratio: 0.1, max_chars: 0 },
};
/** Root writes whatever the mode says. */
const IS_ROOT = process.getuid?.() === 0;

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

/** A docs dir whose settings file holds `text`, and what the import logs. */
async function setup(text: string) {
  const t = await tempSetup({}, "folders");
  closers.push(t.cleanup);
  await writeFile(join(t.docsDir, FILE), text);
  const lines: string[] = [];
  vi.spyOn(console, "error").mockImplementation((line: string) => {
    lines.push(line);
  });
  return {
    ...t,
    lines,
    run: () => importSettingsFile(database.client, t.docsDir),
    saved: () => findSavedSettings(database.client),
  };
}

describe("importSettingsFile", () => {
  it("imports every setting, renames the file and logs one line", async () => {
    const text = JSON.stringify(EVERY_SETTING);
    const t = await setup(text);

    await t.run();

    expect(await t.saved()).toEqual(EVERY_SETTING);
    expect(await readdir(t.docsDir)).toEqual([`${FILE}.imported`]);
    expect(await readFile(join(t.docsDir, `${FILE}.imported`), "utf8")).toBe(text);
    expect(t.lines).toEqual([expect.stringMatching(/^\[db\] imported 13 server settings/)]);
  });

  it("skips each value that is not valid, and says which", async () => {
    const t = await setup(
      JSON.stringify({
        watch: "no",
        text_limit: -1,
        follow_links: 2,
        hook: { top_k: 1.5, max_chars: 100 },
      }),
    );

    await t.run();

    expect(await t.saved()).toEqual({ follow_links: 2, hook: { max_chars: 100 } });
    expect(t.lines).toEqual([
      expect.stringMatching(/^\[ragdown\] skipping .*watch/),
      expect.stringMatching(/^\[ragdown\] skipping .*text_limit/),
      expect.stringMatching(/^\[ragdown\] skipping .*top_k/),
      expect.stringMatching(/^\[db\] imported 2 /),
    ]);
  });

  it.each(["{ not json", "[1]", "null"])("leaves a file that holds %s alone", async (text) => {
    const t = await setup(text);

    await t.run();

    expect(await t.saved()).toBeUndefined();
    expect(await readdir(t.docsDir)).toEqual([FILE]);
    expect(t.lines).toEqual([expect.stringMatching(/^\[ragdown\] ignoring /)]);
  });

  it("does nothing when there is no file", async () => {
    const t = await tempSetup({}, "folders");
    closers.push(t.cleanup);

    await importSettingsFile(database.client, t.docsDir);

    expect(await findSavedSettings(database.client)).toBeUndefined();
  });

  it.each([
    { change: "changed", later: { text_limit: 7 } },
    { change: "all cleared", later: {} },
  ])("never reads the file again once settings were $change", async ({ later }) => {
    const t = await setup(JSON.stringify({ text_limit: 500 }));
    await t.run();
    await saveSettings(database.client, later);
    await writeFile(join(t.docsDir, FILE), JSON.stringify({ text_limit: 500 }));

    await t.run();

    expect(await t.saved()).toEqual(later);
    expect(t.lines).toHaveLength(1);
  });

  it("keeps the file of an earlier import", async () => {
    const t = await setup(JSON.stringify({ text_limit: 500 }));
    await writeFile(join(t.docsDir, `${FILE}.imported`), "earlier");

    await t.run();

    expect(await t.saved()).toEqual({ text_limit: 500 });
    expect((await readdir(t.docsDir)).sort()).toEqual([FILE, `${FILE}.imported`]);
    expect(await readFile(join(t.docsDir, `${FILE}.imported`), "utf8")).toBe("earlier");
  });

  it.skipIf(IS_ROOT)("imports from a docs dir it cannot write to", async () => {
    const t = await setup(JSON.stringify({ text_limit: 500 }));
    await chmod(t.docsDir, 0o555);
    closers.push(() => chmod(t.docsDir, 0o755));

    await t.run();

    expect(await t.saved()).toEqual({ text_limit: 500 });
    expect(await readdir(t.docsDir)).toEqual([FILE]);
    expect(t.lines).toEqual([expect.stringMatching(/^\[db\] .*stays where it is/)]);
  });
});
