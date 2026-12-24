import {
  appendFile,
  chmod,
  cp,
  mkdir,
  readdir,
  readFile,
  rmdir,
  writeFile,
} from "node:fs/promises";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { defaults } from "../../server/core/defaults.ts";
import { importQueryLog } from "../../server/db/import-query-log.ts";
import { insertRecords, recordsPage } from "../../server/db/query-log-rows.ts";
import { QueryLogFile } from "../../server/usage/query-log-file.ts";
import { type TestDatabase, tempSetup, testDatabase } from "../helpers.ts";

/** Both files of a log that 7.0.0 wrote; the newer ends in a line cut short. */
const FIXTURES = join(import.meta.dirname, "fixtures");
const CURRENT = "query-log.jsonl";
const ROTATED = `${CURRENT}.1`;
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

const read = (path: string) => ({
  kind: "read" as const,
  time: "2026-01-01T00:00:00.000Z",
  scope: "",
  path,
});
const jsonl = (...values: unknown[]) =>
  values.map((value) => `${JSON.stringify(value)}\n`).join("");

/** A data dir, and what the import logs. */
async function setup() {
  const t = await tempSetup({}, "folders");
  closers.push(t.cleanup);
  const { dataDir } = t.config;
  await mkdir(dataDir, { recursive: true });
  const lines: string[] = [];
  vi.spyOn(console, "error").mockImplementation((line: string) => {
    lines.push(line);
  });
  return {
    dataDir,
    lines,
    run: (keepRows?: number) => importQueryLog(database.client, dataDir, keepRows),
    saved: async () => (await recordsPage(database.client, defaults.queryLogRows)).records,
  };
}

describe("importQueryLog", () => {
  it("imports both files of a real log, renames them and logs one line", async () => {
    const t = await setup();
    await cp(FIXTURES, t.dataDir, { recursive: true });
    const inFiles = await new QueryLogFile(t.dataDir).records();

    await t.run();

    expect(inFiles).toHaveLength(10);
    expect(await t.saved()).toEqual(inFiles);
    expect((await readdir(t.dataDir)).sort()).toEqual(
      [`${ROTATED}.imported`, `${CURRENT}.imported`].sort(),
    );
    expect(await readFile(join(t.dataDir, `${ROTATED}.imported`), "utf8")).toBe(
      await readFile(join(FIXTURES, ROTATED), "utf8"),
    );
    expect(t.lines).toEqual([expect.stringMatching(/^\[db\] imported 10 query log records: /)]);
  });

  it("imports the newest records when there are more than the limit", async () => {
    const t = await setup();
    await writeFile(join(t.dataDir, ROTATED), jsonl(read("1"), read("2"), read("3")));
    await writeFile(join(t.dataDir, CURRENT), jsonl(read("4"), read("5")));

    await t.run(3);

    expect(await t.saved()).toEqual([read("3"), read("4"), read("5")]);
  });

  it("skips every line that is not a whole record", async () => {
    const t = await setup();
    const { path: _, ...withoutPath } = read("x");
    await writeFile(
      join(t.dataDir, CURRENT),
      `${jsonl(
        withoutPath,
        { ...read("x"), time: "yesterday" },
        { kind: "search", time: read("x").time, scope: "", query: "no hits" },
        { kind: "write" },
        null,
        7,
        read("kept\0"),
      )}not json\n\n`,
    );

    await t.run();

    expect(await t.saved()).toEqual([read("kept\uFFFD")]);
    expect(t.lines).toEqual([expect.stringContaining("imported 1 query log records")]);
  });

  it("never imports a second time, nor a file that appears after a start without one", async () => {
    const t = await setup();
    await t.run();
    expect(t.lines).toEqual([]);
    await appendFile(join(t.dataDir, CURRENT), jsonl(read("from stdio")));

    await t.run();

    expect(await t.saved()).toEqual([]);
    expect(await readdir(t.dataDir)).toEqual([CURRENT]);
    expect(t.lines).toEqual([]);
  });

  it.skipIf(IS_ROOT)("imports files it cannot rename, once", async () => {
    const t = await setup();
    await writeFile(join(t.dataDir, CURRENT), jsonl(read("1")));
    await chmod(t.dataDir, 0o555);
    closers.push(() => chmod(t.dataDir, 0o755));

    await t.run();
    await t.run();

    expect(await t.saved()).toEqual([read("1")]);
    expect(t.lines).toEqual([expect.stringMatching(/imported 1 .*stays where it is/)]);
  });

  it("does not stop a start when it fails, and imports at the next one", async () => {
    const t = await setup();
    // Reading a folder fails with EISDIR.
    await mkdir(join(t.dataDir, ROTATED));
    await writeFile(join(t.dataDir, CURRENT), jsonl(read("1")));

    await t.run();
    expect(await t.saved()).toEqual([]);
    expect(t.lines).toEqual([expect.stringMatching(/not imported, and the next start.*EISDIR/)]);

    await rmdir(join(t.dataDir, ROTATED));
    await t.run();
    expect(await t.saved()).toEqual([read("1")]);
  });

  it("puts what it imports before the records that are there", async () => {
    const t = await setup();
    await insertRecords(database.client, [{ ...read("newer"), time: "2026-02-01T00:00:00.000Z" }]);
    await writeFile(join(t.dataDir, CURRENT), jsonl(read("older")));

    await t.run();

    expect((await t.saved()).map((record) => record.kind === "read" && record.path)).toEqual([
      "older",
      "newer",
    ]);
  });
});
