import { mkdir, mkdtemp, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { Refusal } from "../../server/core/refusal.ts";
import { resolvePath } from "../../server/documents/resolve-path.ts";

const BAD_REQUEST = 400;
const READ = { create: false, markdownOnly: false };
const WRITE = { create: true, markdownOnly: true };

const roots: string[] = [];
afterEach(async () => {
  for (const root of roots.splice(0)) {
    await rm(root, { recursive: true, force: true });
  }
});

/**
 * A fresh folder in a temp dir, removed after the test.
 *
 * @returns the folder's path.
 */
async function folder(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "ragdown-resolve-"));
  roots.push(root);
  return root;
}

describe("resolvePath", () => {
  it.each([
    { path: "", reason: "empty" },
    { path: "/etc/x.md", reason: "absolute" },
    { path: "C:\\x.md", reason: "a drive letter" },
    { path: "a/../../x.md", reason: "outside the folder" },
    { path: "..", reason: "the parent" },
    { path: ".git/x.md", reason: "under a dot-folder" },
    { path: "node_modules/x.md", reason: "under node_modules" },
  ])("refuses a path that is $reason", async ({ path }) => {
    const root = await folder();

    const resolving = resolvePath(root, path, READ);

    await expect(resolving).rejects.toThrow(Refusal);
    await expect(resolving).rejects.toMatchObject({ status: BAD_REQUEST });
  });

  it("refuses a file that is not Markdown when only Markdown is written", async () => {
    const root = await folder();

    const resolving = resolvePath(root, "x.txt", WRITE);

    await expect(resolving).rejects.toMatchObject({ status: BAD_REQUEST });
  });

  it("accepts a file that is not Markdown otherwise", async () => {
    const root = await folder();

    const resolved = await resolvePath(root, "x.txt", READ);

    expect(resolved.relPath).toBe("x.txt");
  });

  it("refuses a path through a folder that is a file", async () => {
    const root = await folder();
    await writeFile(join(root, "a"), "not a folder");

    const resolving = resolvePath(root, "a/x.md", READ);

    await expect(resolving).rejects.toMatchObject({ status: BAD_REQUEST });
  });

  it("refuses a path through a folder that is a symlink", async () => {
    const root = await folder();
    const outside = await folder();
    await symlink(outside, join(root, "link"));

    const resolving = resolvePath(root, "link/x.md", WRITE);

    await expect(resolving).rejects.toMatchObject({ status: BAD_REQUEST });
  });

  it("makes the missing folders when asked to create them", async () => {
    const root = await folder();

    await resolvePath(root, "a/b/x.md", WRITE);

    expect((await stat(join(root, "a", "b"))).isDirectory()).toBe(true);
  });

  it("resolves a path through a missing folder without making it", async () => {
    const root = await folder();

    const resolved = await resolvePath(root, "a/b/x.md", READ);

    expect(resolved.relPath).toBe("a/b/x.md");
    await expect(stat(join(root, "a"))).rejects.toThrow();
  });

  it("resolves through a folder that exists", async () => {
    const root = await folder();
    await mkdir(join(root, "a"));

    const resolved = await resolvePath(root, "a/x.md", READ);

    expect(resolved.full).toBe(join(root, "a", "x.md"));
  });

  it("writes backslashes and dot-segments as a plain relative path", async () => {
    const root = await folder();

    const resolved = await resolvePath(root, "a\\.\\b\\x.md", READ);

    expect(resolved.relPath).toBe("a/b/x.md");
  });
});
