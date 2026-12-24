import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { loadConfig } from "../../server/core/config.ts";

/** Long enough that `<data dir>/primary.sock` passes the 100-byte cap on a unix socket path. */
const LONG_NAME_LENGTH = 120;

const roots: string[] = [];
afterEach(async () => {
  for (const root of roots.splice(0)) {
    await rm(root, { recursive: true, force: true });
  }
});

/**
 * A temp dir holding a docs folder, with an env that points at it and keeps the cache inside it.
 *
 * @returns the temp dir, the docs folder and the env.
 */
async function setup() {
  const root = await mkdtemp(join(tmpdir(), "ragdown-config-"));
  roots.push(root);
  const docsDir = join(root, "docs");
  await mkdir(docsDir);
  const env = { RAGDOWN_DOCS_DIR: docsDir, XDG_CACHE_HOME: join(root, "cache") };
  return { root, docsDir, env };
}

describe("loadConfig", () => {
  it("refuses an env with no docs dir", () => {
    const load = () => loadConfig({});

    expect(load).toThrow("RAGDOWN_DOCS_DIR");
  });

  it("refuses a docs dir that is a file", async () => {
    const { root, env } = await setup();
    const file = join(root, "notes.md");
    await writeFile(file, "# Notes");

    const load = () => loadConfig({ ...env, RAGDOWN_DOCS_DIR: file });

    expect(load).toThrow("RAGDOWN_DOCS_DIR is not a directory");
  });

  it.each([
    { notesDir: "/abs/notes", reason: "an absolute path" },
    { notesDir: "..", reason: "the parent" },
    { notesDir: "../elsewhere", reason: "a path that climbs out" },
    { notesDir: ".hidden", reason: "a folder the index skips" },
  ])("refuses a notes dir that is $reason", async ({ notesDir }) => {
    const { env } = await setup();

    const load = () => loadConfig({ ...env, RAGDOWN_NOTES_DIR: notesDir });

    expect(load).toThrow("RAGDOWN_NOTES_DIR");
  });

  it.each([
    { name: "RAGDOWN_WATCH", value: "maybe" },
    { name: "RAGDOWN_TEXT_LIMIT", value: "-1" },
    { name: "RAGDOWN_TEXT_LIMIT", value: "1.5" },
    { name: "RAGDOWN_TEXT_LIMIT", value: "abc" },
    { name: "RAGDOWN_HOOK_MIN_RATIO", value: "2" },
    { name: "RAGDOWN_PUBLIC_URL", value: "ftp://docs.example" },
    { name: "RAGDOWN_PUBLIC_URL", value: "https://docs.example/?page=1" },
    { name: "RAGDOWN_PUBLIC_URL", value: "https://docs.example/#top" },
  ])("refuses $name=$value", async ({ name, value }) => {
    const { env } = await setup();

    const load = () => loadConfig({ ...env, [name]: value });

    expect(load).toThrow(name);
  });

  it.each([
    { value: "yes", expected: true },
    { value: "ON", expected: true },
    { value: "no", expected: false },
    { value: "off", expected: false },
  ])("reads $value as $expected for a true-or-false variable", async ({ value, expected }) => {
    const { env } = await setup();

    const config = loadConfig({ ...env, RAGDOWN_READ_ONLY: value });

    expect(config.readOnly).toBe(expected);
  });

  it("keeps the socket beside the index when the path is short", async () => {
    const { root, env } = await setup();
    const dataDir = join(root, "data");

    const config = loadConfig({ ...env, RAGDOWN_DATA_DIR: dataDir });

    expect(config.socketPath).toBe(join(dataDir, "primary.sock"));
  });

  it("moves the socket to the temp dir when the data dir is too long for one", async () => {
    const { root, env } = await setup();
    const dataDir = join(root, "d".repeat(LONG_NAME_LENGTH));

    const config = loadConfig({ ...env, RAGDOWN_DATA_DIR: dataDir });

    expect(dirname(config.socketPath)).toBe(tmpdir());
    expect(config.socketPath).toMatch(/ragdown-[0-9a-f]{16}\.sock$/);
  });

  it("counts an empty token as none", async () => {
    const { env } = await setup();

    const config = loadConfig({ ...env, RAGDOWN_TOKEN: "" });

    expect(config.http.token).toBeNull();
  });

  it("gives the two modes different data dirs for the same docs dir", async () => {
    const { env } = await setup();

    const single = loadConfig(env, "single");
    const folders = loadConfig(env, "folders");

    expect(single.dataDir).not.toBe(folders.dataDir);
  });

  it("puts the default data dir in the cache", async () => {
    const { root, env } = await setup();

    const config = loadConfig(env);

    expect(dirname(config.dataDir)).toBe(join(root, "cache", "ragdown"));
  });
});
