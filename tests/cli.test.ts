// `serve` and `stdio` as the processes they are: what they do to a data dir, and to each other.

import { type ChildProcess, spawn } from "node:child_process";
import { chmod, mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { createServer as createHttpServer } from "node:http";
import { type AddressInfo, createServer } from "node:net";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { askGraphQL } from "./ask-graphql.ts";
import { eventually, freePort, tempSetup, untilListening } from "./helpers.ts";

const CLI = join(import.meta.dirname, "../server/cli.ts");
const START_TIMEOUT_MS = 30_000;
/** Root writes whatever the mode says. */
const IS_ROOT = process.getuid?.() === 0;

const closers: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const close of closers.splice(0).reverse()) {
    await close();
  }
});

/**
 * A command of the CLI, running, with what it wrote and how it ended.
 * `start` in index.test.ts is its near copy: that one starts any entry with no auth set, on a docs
 * dir of its own, where this one has `SECURE_LOCAL_NET` on and the docs dir it is given.
 */
function run(command: "serve" | "stdio", env: Record<string, string>) {
  const child: ChildProcess = spawn(process.execPath, [CLI, command], {
    env: {
      PATH: process.env.PATH,
      HOME: process.env.HOME,
      RAGDOWN_EMBEDDER: "hash",
      RAGDOWN_WATCH: "false",
      SECURE_LOCAL_NET: "true",
      ...env,
    },
  });
  const out = { stdout: "", stderr: "" };
  child.stdout?.on("data", (chunk) => {
    out.stdout += chunk;
  });
  child.stderr?.on("data", (chunk) => {
    out.stderr += chunk;
  });
  const exited = new Promise<number | null>((done) => child.on("exit", done));
  const stop = async (signal: NodeJS.Signals = "SIGTERM") => {
    child.kill(signal);
    return exited;
  };
  closers.push(() => stop("SIGKILL"));
  return { child, out, exited, stop };
}

/** A docs dir as a server of an older version left it: folders, documents, and saved settings. */
async function olderInstall() {
  const t = await tempSetup({}, "folders");
  closers.push(t.cleanup);
  await t.write(
    "work/.ragdown.json",
    JSON.stringify({ title: "Work", mcp: true, hook: { min_score: 0.1 } }),
  );
  await t.write("work/runbooks/backups.md", "# Backups\n\n## Restore\n\nRun pg_restore twice.");
  await t.write("people/ada.md", "---\ntags: [team]\n---\n# Ada\n\nLikes tea.");
  await t.write("loose.md", "# Loose");
  await writeFile(
    join(t.docsDir, ".ragdown-server.json"),
    JSON.stringify({ root_mcp: true, text_limit: 500, hook: { top_k: 2 } }),
  );
  await mkdir(t.config.dataDir, { recursive: true });
  await writeFile(
    join(t.config.dataDir, "query-log.jsonl"),
    '{"kind":"read","time":"2026-01-01T00:00:00.000Z","scope":"work","path":"work/a.md"}\n',
  );
  const env = { RAGDOWN_DOCS_DIR: t.docsDir, RAGDOWN_DATA_DIR: t.config.dataDir };
  return { ...t, env };
}

/** `serve`, once it answers as ready. */
async function serve(env: Record<string, string>, givenPort?: number) {
  const port = givenPort ?? (await freePort());
  const server = run("serve", { ...env, PORT: String(port) });
  const url = `http://127.0.0.1:${port}`;
  const status = async () =>
    (await askGraphQL(url, "{ status { ready } }")).data.status as { ready: boolean };
  const settings = async () =>
    (
      await askGraphQL(
        url,
        "{ effectiveServerSettings { textLimit saved { textLimit rootMcp hook { topK } } } }",
      )
    ).data.effectiveServerSettings;
  await untilListening(server.child, () => server.out.stderr, port, START_TIMEOUT_MS);
  await eventually(async () => {
    if (server.child.exitCode !== null) {
      throw new Error(`serve ended: ${server.out.stderr}`);
    }
    return status().then(
      (answer) => answer.ready,
      () => false,
    );
  }, START_TIMEOUT_MS);
  const save = (changes: Record<string, unknown>) =>
    askGraphQL(
      url,
      `mutation ($changes: ServerSettingsChanges!) {
        saveServerSettings(changes: $changes) { embedder }
      }`,
      { variables: { changes } },
    );
  const folders = async () =>
    (await askGraphQL(url, "{ folders { name title mcp hook { minScore } } }")).data.folders;
  const dbLines = () => server.out.stderr.split("\n").filter((line) => line.startsWith("[db]"));
  return { ...server, url, status, settings, save, folders, dbLines };
}

describe("serve", () => {
  it("imports an older version's settings, and keeps later changes across a restart", {
    timeout: 60_000,
  }, async () => {
    const t = await olderInstall();

    const first = await serve(t.env);
    expect((await first.settings()).saved).toEqual({
      rootMcp: true,
      textLimit: 500,
      hook: { topK: 2 },
    });
    expect(first.dbLines()).toEqual([
      expect.stringContaining("imported 3 server settings"),
      expect.stringContaining("imported the settings of 1 folder(s)"),
      expect.stringContaining("imported 1 query log records"),
    ]);
    const work = { name: "work", title: "Work", mcp: true, hook: { minScore: 0.1 } };
    expect(await first.folders()).toMatchObject([{ name: "people", mcp: false }, work]);
    expect(await readdir(join(t.docsDir, "work"))).toEqual([".ragdown.json.imported", "runbooks"]);
    const names = await readdir(t.docsDir);
    expect(names).toContain(".ragdown-server.json.imported");
    expect(names).not.toContain(".ragdown-server.json");
    expect((await fetch(`${first.url}/healthz`)).status).toBe(200);
    await first.save({ textLimit: 700, queryLog: true });
    await askGraphQL(first.url, '{ searchDocuments(folder: "work", query: "restore") { path } }');
    // Stopped before the search's record is due to be saved.
    expect(await first.stop()).toBe(0);
    expect(await readdir(t.config.dataDir)).not.toContain("pg.lock");

    const second = await serve(t.env);
    expect((await second.settings()).textLimit).toBe(700);
    expect(await second.folders()).toMatchObject([{ name: "people", mcp: false }, work]);
    const logged = await askGraphQL(
      second.url,
      "{ usage { enabled since searches reads { total } } }",
    );
    expect(logged.data.usage).toEqual({
      enabled: true,
      since: "2026-01-01T00:00:00.000Z",
      searches: 1,
      reads: { total: 1 },
    });
    expect(second.dbLines()).toEqual([]);
  });

  it.skipIf(IS_ROOT)(
    "starts on a read-only docs dir, and imports its settings only once",
    {
      timeout: 90_000,
    },
    async () => {
      const t = await olderInstall();
      for (const dir of [t.docsDir, join(t.docsDir, "work")]) {
        await chmod(dir, 0o555);
        closers.push(() => chmod(dir, 0o755));
      }

      const first = await serve(t.env);
      expect(first.dbLines()).toEqual([
        expect.stringMatching(/server settings.*stays where it is/),
        expect.stringMatching(/imported the settings of 1 folder\(s\) .*not read again: work/),
        expect.stringContaining("imported 1 query log records"),
      ]);
      await first.save({ textLimit: 700 });
      // Settings are not documents: they can be changed whatever the docs dir allows.
      const off = await askGraphQL(
        first.url,
        'mutation { updateFolder(name: "work", changes: { mcp: false }) { mcp } }',
      );
      expect(off.data).toEqual({ updateFolder: { mcp: false } });
      await first.stop();

      const second = await serve(t.env);
      expect((await second.settings()).textLimit).toBe(700);
      expect(second.dbLines()).toEqual([]);
      expect((await second.folders())[1]).toMatchObject({ name: "work", mcp: false });
      await second.save({ textLimit: null, rootMcp: null, hook: { topK: null } });
      await second.stop();

      const third = await serve(t.env);
      expect((await third.settings()).saved).toEqual({
        textLimit: null,
        rootMcp: null,
        hook: { topK: null },
      });
    },
  );

  it("refuses a data dir another server has, and takes it once that one was killed", {
    timeout: 60_000,
  }, async () => {
    const t = await olderInstall();
    const first = await serve(t.env);

    const second = run("serve", { ...t.env, PORT: String(await freePort()) });
    expect(await second.exited).toBe(1);
    expect(second.out.stderr).toContain(`in use by process ${first.child.pid}`);
    expect((await first.status()).ready).toBe(true);

    await first.stop("SIGKILL");
    expect(await readdir(t.config.dataDir)).toContain("pg.lock");
    const third = await serve(t.env);
    expect((await third.settings()).textLimit).toBe(500);
  });

  it("stops at once while it waits for Postgres", { timeout: 60_000 }, async () => {
    const t = await olderInstall();
    const server = run("serve", {
      ...t.env,
      DATABASE_URL: `postgres://u:p@127.0.0.1:${await freePort()}/x`,
    });
    await eventually(
      async () => server.out.stderr.includes("waiting for Postgres"),
      START_TIMEOUT_MS,
    );

    const askedAtMs = Date.now();
    // An exit code: null would be the signal itself having ended it.
    expect(await server.stop()).toBe(0);
    expect(Date.now() - askedAtMs).toBeLessThan(3000);
  });

  it("stops at once while it waits on another server's lockfile, and leaves the file", {
    timeout: 60_000,
  }, async () => {
    const t = await olderInstall();
    const lockfile = join(t.config.dataDir, "pg.lock");
    const held = JSON.stringify({ pid: 1, host: "another-host", token: "theirs" });
    await writeFile(lockfile, held);
    const server = run("serve", { ...t.env, PORT: String(await freePort()) });
    // Long enough to be watching the file, and well under the 15 s it watches for.
    await new Promise((done) => setTimeout(done, 4000));

    expect(await server.stop()).toBe(0);
    expect(await readFile(lockfile, "utf8")).toBe(held);
    expect(await readdir(t.config.dataDir)).not.toContain("pg");
  });

  it("gives the data dir up when it cannot listen", { timeout: 60_000 }, async () => {
    const t = await olderInstall();
    const taken = createServer();
    await new Promise<void>((done) => taken.listen(0, done));
    closers.push(() => new Promise((done) => taken.close(done)));

    const server = run("serve", {
      ...t.env,
      PORT: String((taken.address() as AddressInfo).port),
    });

    expect(await server.exited).toBe(1);
    expect(server.out.stderr).toContain("EADDRINUSE");
    expect(await readdir(t.config.dataDir)).not.toContain("pg.lock");
  });
});

describe("the serve helper", () => {
  it("fails naming the port when another server, itself ready, has it", {
    timeout: 60_000,
  }, async () => {
    const t = await olderInstall();
    const other = createHttpServer((_request, response) => {
      response.end(JSON.stringify({ data: { status: { ready: true } } }));
    });
    await new Promise<void>((done) => other.listen(0, "127.0.0.1", done));
    closers.push(() => new Promise((done) => other.close(done)));
    const { port } = other.address() as AddressInfo;

    await expect(serve(t.env, port)).rejects.toThrow(`lost port ${port}`);
  });
});

describe("stdio", () => {
  it("works beside a serve on the same data dir, whatever DATABASE_URL says", {
    timeout: 60_000,
  }, async () => {
    const t = await olderInstall();
    const server = await serve(t.env);

    const stdio = run("stdio", { ...t.env, DATABASE_URL: "mysql://not-for-stdio" });
    const send = (message: Record<string, unknown>) =>
      stdio.child.stdin?.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
    send({
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: "2025-06-18",
        capabilities: {},
        clientInfo: { name: "test", version: "1" },
      },
    });
    send({ method: "notifications/initialized" });
    send({ id: 2, method: "tools/list" });
    await eventually(async () => stdio.out.stdout.includes("ragdown_recall"), START_TIMEOUT_MS);

    expect((await server.status()).ready).toBe(true);
    expect((await fetch(`${server.url}/healthz`)).status).toBe(200);
  });

  it("takes the title and the hook defaults from the folder's .ragdown.json", {
    timeout: 60_000,
  }, async () => {
    const t = await tempSetup();
    closers.push(t.cleanup);
    await t.write("backups.md", "# Backups\n\n## Restore\n\nRestore postgres from the dump twice.");
    const settings = (hook: Record<string, unknown>) =>
      t.write(".ragdown.json", JSON.stringify({ title: "Operations", hook }));
    await settings({ min_score: 2 });
    const stdio = run("stdio", {
      RAGDOWN_DOCS_DIR: t.docsDir,
      RAGDOWN_DATA_DIR: t.config.dataDir,
      RAGDOWN_HOOK_MIN_SCORE: "0.1",
      RAGDOWN_HOOK_MIN_RATIO: "0",
    });
    const send = (message: Record<string, unknown>) =>
      stdio.child.stdin?.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
    /** Calls a tool and returns the text it answers. */
    const call = async (id: number, name: string, args: Record<string, unknown>) => {
      send({ id, method: "tools/call", params: { name, arguments: args } });
      const answer = () =>
        stdio.out.stdout
          .split("\n")
          .filter(Boolean)
          .map((line) => JSON.parse(line))
          .find((message) => message.id === id);
      await eventually(async () => answer() !== undefined, START_TIMEOUT_MS);
      return answer().result.content[0]?.text as string;
    };
    send({
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: "2025-06-18",
        capabilities: {},
        clientInfo: { name: "test", version: "1" },
      },
    });
    send({ method: "notifications/initialized" });
    await call(2, "ragdown_reindex", {});
    expect(stdio.out.stdout).toContain('the \\"Operations\\" folder');

    const prompt = "how do I restore postgres from the dump?";
    // No similarity reaches 2, so the folder's own floor silences the hook; read on every call.
    expect(await call(3, "ragdown_context", { prompt })).toBe("");
    await settings({ min_score: "high" });
    expect(await call(4, "ragdown_context", { prompt })).toContain("backups.md");
  });
});
