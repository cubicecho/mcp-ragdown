import { mkdir, readdir, readFile, symlink, writeFile } from "node:fs/promises";
import { createServer, type IncomingHttpHeaders, request } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import {
  cardConnection,
  parseAiCatalog,
  parseServerCard,
  SERVER_CARD_PATH,
} from "@cubicecho/mcp-discovery";
import { type CallToolResult, MODERN_PROTOCOL_VERSION } from "@cubicecho/mcp-host";
import { BOTH_ERAS } from "@cubicecho/mcp-host/testing";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import pkg from "../../package.json" with { type: "json" };
import { loadConfig } from "../../server/core/config.ts";
import { defaults } from "../../server/core/defaults.ts";
import { applySettings } from "../../server/core/server-settings.ts";
import type { DatabaseClient } from "../../server/db/client.ts";
import { insertRecords } from "../../server/db/query-log-rows.ts";
import { QueryLogTable } from "../../server/db/query-log-table.ts";
import { queryLog as queryLogTable } from "../../server/db/schema.ts";
import { findSavedSettings } from "../../server/db/settings-store.ts";
import type { AppDeps } from "../../server/serving/app.ts";
import { assertAuthConfigured } from "../../server/serving/bearer-auth.ts";
import { Ragdown } from "../../server/serving/engine.ts";
import {
  type LoggedHit,
  QueryLog,
  type QueryLogStore,
  type QueryRecord,
} from "../../server/usage/query-log.ts";
import { eventually, type TestDatabase, tempSetup, testDatabase } from "../helpers.ts";
import { serveApp } from "../serve-app.ts";

let database: TestDatabase;
beforeAll(async () => {
  database = await testDatabase();
});
afterAll(() => database.close());

const closers: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const close of closers.splice(0).reverse()) {
    await close();
  }
  await database.empty();
});

/** A server in folders mode over one folder, `ops`, with MCP on. */
async function serve(
  env: Record<string, string>,
  options: Partial<AppDeps> = {},
  store: QueryLogStore = new QueryLogTable(database.client),
) {
  const t = await tempSetup(env, "folders");
  closers.push(t.cleanup);
  await t.write("ops/backups.md", "# Backups\n\n## Restore\n\nRun pg_restore twice on postgres.");
  await t.write("ops/.ragdown.json", JSON.stringify({ title: "Operations", mcp: true }));
  const queryLog = new QueryLog(t.config, store);
  closers.push(() => queryLog.close());
  const rag = await Ragdown.start(t.config, queryLog);
  closers.push(() => rag.close());
  await rag.sync(false);
  const webDir = join(t.root, "web");
  await mkdir(join(webDir, "assets"), { recursive: true });
  await writeFile(join(webDir, "index.html"), "<!doctype html><title>ragdown</title>");
  await writeFile(join(webDir, "assets", "app-1.js"), "console.log(1)");
  const ready = Promise.resolve(rag);
  const app = await serveApp({ ready, config: t.config, database, webDir, ...options });
  closers.push(app.close);
  return { ...t, rag, url: app.url };
}

/** A document as the query log keeps it in a search's hits. */
const loggedDocument = (path: string, similarity: number): LoggedHit => ({
  path,
  lines: [1, 5],
  similarity,
  score: 0.0164,
  sources: ["dense", "lexical"],
});

/** What the gates of a logged hook call dropped: nothing. */
const NOTHING_DROPPED = {
  min_score: 0.5,
  seen: 0,
  below_min_score: 0,
  below_ratio: 0,
  over_top_k: 0,
  over_budget: 0,
};

/** A log with one of everything the summary counts, oldest first. */
const LOGGED_RECORDS: QueryRecord[] = [
  {
    kind: "search",
    time: "2026-01-01T00:00:00.000Z",
    endpoint: "ragdown_recall",
    scope: "*",
    query: "Rotate keys",
    filters: { folder: "ops", tag: "db" },
    hits: [],
    ms: 3,
  },
  {
    kind: "search",
    time: "2026-01-01T00:01:00.000Z",
    endpoint: "ragdown_context",
    scope: "ops",
    query: "how do I restore postgres?",
    hits: [loggedDocument("ops/backups.md", 0.9), loggedDocument("ops/keys.md", 0.4)],
    ms: 12,
    hook: {
      ...NOTHING_DROPPED,
      below_min_score: 1,
      injected: [loggedDocument("ops/backups.md", 0.9)],
    },
  },
  {
    kind: "search",
    time: "2026-01-01T00:01:30.000Z",
    endpoint: "ragdown_context",
    scope: "ops",
    query: "ok",
    hits: [],
    ms: 0,
    hook: { ...NOTHING_DROPPED, skipped: "short", injected: [] },
  },
  {
    kind: "search",
    time: "2026-01-01T00:02:00.000Z",
    endpoint: "/api/search",
    scope: "ops",
    query: "rotate keys",
    hits: [loggedDocument("ops/keys.md", 0.1)],
    ms: 2,
  },
  { kind: "read", time: "2026-01-01T00:03:00.000Z", scope: "ops", path: "ops/backups.md" },
  { kind: "read", time: "2026-01-01T00:04:00.000Z", scope: "ops", path: "ops/other.md" },
];

const auth = (token: string) => ({ authorization: `Bearer ${token}` });

/** How a test reaches the server: on one protocol era. */
type Via = (typeof BOTH_ERAS)[number][1];

/** Sends the test client's requests to the real port, so auth and routing are on the path. */
const overHttp = { fetch: (request: Request) => fetch(request) };

/**
 * A client on one era, at a URL of a server `serve` started, closed after the test.
 *
 * @param via - The era's connect.
 * @param url - The MCP endpoint.
 * @param headers - Headers on every request, such as the token.
 * @returns The connected client.
 */
async function mcpClient(via: Via, url: string, headers?: Record<string, string>) {
  const client = await via(overHttp, { url, headers });
  closers.push(() => client.close());
  return client;
}

/**
 * A GET with the `Host` header a client on another address would send, which `fetch` cannot set.
 *
 * @param url - What to fetch.
 * @param host - The `Host` header.
 * @returns The status and the parsed JSON body.
 */
function getAs(url: string, host: string): Promise<{ status: number; body: unknown }> {
  return new Promise((done, fail) => {
    const req = request(url, { headers: { host } }, (res) => {
      let text = "";
      res.setEncoding("utf8");
      res.on("data", (chunk: string) => {
        text += chunk;
      });
      res.on("end", () => done({ status: res.statusCode ?? 0, body: JSON.parse(text) }));
    });
    req.on("error", fail);
    req.end();
  });
}

describe("HTTP server", () => {
  it("refuses to start with no token and no SECURE_LOCAL_NET", async () => {
    const t = await tempSetup();
    closers.push(t.cleanup);
    expect(() => assertAuthConfigured(t.config)).toThrow(/RAGDOWN_TOKEN/);
  });

  it("tells clients it keeps an idle connection for 75 s, or for as long as it is told to", async () => {
    const t = await serve({ SECURE_LOCAL_NET: "true" });
    expect((await fetch(`${t.url}/api/status`)).headers.get("keep-alive")).toBe("timeout=75");
    const longer = await serve({ SECURE_LOCAL_NET: "true", HTTP_KEEP_ALIVE_TIMEOUT_MS: "120000" });
    expect((await fetch(`${longer.url}/api/status`)).headers.get("keep-alive")).toBe("timeout=120");
  });

  it("answers /healthz without a token: 200 while the database does, and 503 when it does not", async () => {
    const t = await serve({ RAGDOWN_TOKEN: "secret" });

    const healthy = await fetch(`${t.url}/healthz`);
    expect(healthy.status).toBe(200);
    expect(await healthy.json()).toEqual({ ok: true, version: pkg.version });

    const ping = vi.spyOn(database, "ping").mockRejectedValue(new Error("db.internal is down"));
    closers.push(async () => ping.mockRestore());
    const down = await fetch(`${t.url}/healthz`);
    expect(down.status).toBe(503);
    // Anyone may ask, so the reason stays in the log.
    expect(await down.json()).toEqual({ ok: false, version: pkg.version });
    expect((await fetch(`${t.url}/healthz`, { method: "HEAD" })).status).toBe(503);
  });

  it("serves status openly and guards /mcp with the token", async () => {
    const t = await serve({ RAGDOWN_TOKEN: "secret" });
    const status = (await (await fetch(`${t.url}/api/status`)).json()) as {
      auth_required: boolean;
    };
    expect(status).toMatchObject({ name: "ragdown", ready: true, files: 1, chunks: 1 });
    // The released version, not a constant left behind in the source.
    expect(status).toMatchObject({ version: pkg.version });
    expect(status).toMatchObject({
      settings: {
        watch: false,
        text_limit: 2000,
        max_per_document: 0,
        // The hash embedder has no measured scale, so there is no unrelated score to warn against.
        hook: { top_k: 4, min_score: 0.2, min_ratio: 0, max_chars: 6000, unrelated_score: null },
      },
    });
    // Open to anyone who can reach the port, so nothing secret may ride along.
    expect(JSON.stringify(status)).not.toContain("secret");

    const post = (path: string, token?: string) =>
      fetch(`${t.url}${path}`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          ...(token ? { authorization: `Bearer ${token}` } : {}),
        },
        body: "{}",
      });
    expect((await post("/mcp/ops")).status).toBe(401);
    expect((await post("/mcp/ops", "wrong")).status).toBe(401);
    // The hook route is gone: hooks call ragdown_context over /mcp.
    expect((await post("/api/context", "secret")).status).toBe(404);
    expect((await fetch(`${t.url}/api/nope`)).status).toBe(404);
  });

  it("lists indexed docs and reads one, behind the token", async () => {
    const t = await serve({ RAGDOWN_TOKEN: "secret" });
    await t.write("stray.txt", "not markdown");
    const get = (path: string, token = "secret") =>
      fetch(`${t.url}${path}`, { headers: { authorization: `Bearer ${token}` } });

    expect((await get("/api/docs", "wrong")).status).toBe(401);
    expect(await (await get("/api/docs")).json()).toMatchObject({
      docs: [{ path: "ops/backups.md", folder: "ops", title: "Backups", chunks: 1, tags: [] }],
    });

    const doc = (await (await get("/api/doc?path=ops%2Fbackups.md")).json()) as { text: string };
    expect(doc).toMatchObject({ path: "ops/backups.md", total_lines: 5 });
    expect(doc.text).toContain("pg_restore");

    expect((await get("/api/doc?path=stray.txt")).status).toBe(404);
    expect((await get("/api/doc?path=..%2F..%2Fetc%2Fpasswd")).status).toBe(404);
    expect((await get("/api/doc")).status).toBe(400);
  });

  it("uploads a Markdown file and indexes it before answering", async () => {
    const t = await serve({ RAGDOWN_TOKEN: "secret" });
    const auth = { authorization: "Bearer secret" };
    const upload = (body: unknown, token = "secret") =>
      fetch(`${t.url}/api/doc`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
        body: JSON.stringify(body),
      });
    const docs = async () =>
      (
        (await (await fetch(`${t.url}/api/docs`, { headers: auth })).json()) as {
          docs: { path: string }[];
        }
      ).docs.map((doc) => doc.path);

    expect((await upload({ path: "ops/kafka.md", text: "# Kafka" }, "wrong")).status).toBe(401);

    const created = await upload({ path: "ops/deep/kafka.md", text: "# Kafka\n\nSeven days." });
    expect(created.status).toBe(201);
    expect(await created.json()).toMatchObject({
      path: "ops/deep/kafka.md",
      created: true,
      sync: { added: 1 },
    });
    expect(await docs()).toContain("ops/deep/kafka.md");
    expect(await readFile(join(t.docsDir, "ops/deep/kafka.md"), "utf8")).toBe(
      "# Kafka\n\nSeven days.",
    );

    const conflict = await upload({ path: "ops/deep/kafka.md", text: "# Other" });
    expect(conflict.status).toBe(409);
    expect(await readFile(join(t.docsDir, "ops/deep/kafka.md"), "utf8")).toContain("Seven");

    const replaced = await upload({
      path: "ops/deep/kafka.md",
      text: "# Kafka\n\nTwo weeks.",
      overwrite: true,
    });
    expect(replaced.status).toBe(200);
    expect(await replaced.json()).toMatchObject({ created: false, sync: { updated: 1 } });
    const doc = await fetch(`${t.url}/api/doc?path=ops%2Fdeep%2Fkafka.md`, { headers: auth });
    const opened = (await doc.json()) as { text: string; hash: string };
    expect(opened.text).toContain("Two weeks");

    // An edit: saved against the hash it was opened at, refused once the file moves on.
    const edited = await upload({
      path: "ops/deep/kafka.md",
      text: "# Kafka\n\nThree weeks.",
      base_hash: opened.hash,
    });
    expect(edited.status).toBe(200);
    const saved = (await edited.json()) as { hash: string };
    expect(saved.hash).not.toBe(opened.hash);
    const stale = await upload({ path: "ops/deep/kafka.md", text: "# x", base_hash: opened.hash });
    expect(stale.status).toBe(409);
    expect(await stale.json()).toMatchObject({ code: "changed" });
    expect(await readFile(join(t.docsDir, "ops/deep/kafka.md"), "utf8")).toContain("Three");

    // Outside every folder, absolute, somewhere the indexer skips, or not Markdown.
    await symlink(t.root, join(t.docsDir, "out"));
    await symlink(t.root, join(t.docsDir, "ops", "out"));
    for (const path of [
      "../escape.md",
      "ops/../../escape.md",
      "/etc/escape.md",
      "out/escape.md",
      "ops/out/escape.md",
      "ops/.hidden/x.md",
      "ops/node_modules/x.md",
      "ops/notes.txt",
      "ops/script.js",
      "loose.md",
      "nofolder/x.md",
      "",
    ]) {
      expect((await upload({ path, text: "# x" })).status, path).toBe(400);
    }
    expect((await upload({ path: "ops/x.md" })).status).toBe(400);
    expect(await readFile(join(t.root, "escape.md"), "utf8").catch(() => "none")).toBe("none");

    const put = await fetch(`${t.url}/api/doc`, { method: "PUT", headers: auth });
    expect(put.status).toBe(405);
  });

  it("deletes a Markdown file and drops it from the index", async () => {
    const t = await serve({ RAGDOWN_TOKEN: "secret" });
    const auth = { authorization: "Bearer secret" };
    const remove = (path: string, token = "secret") =>
      fetch(`${t.url}/api/doc?path=${encodeURIComponent(path)}`, {
        method: "DELETE",
        headers: { authorization: `Bearer ${token}` },
      });

    expect((await remove("ops/backups.md", "wrong")).status).toBe(401);
    const removed = await remove("ops/backups.md");
    expect(removed.status).toBe(200);
    expect(await removed.json()).toMatchObject({ path: "ops/backups.md", sync: { removed: 1 } });
    expect(await (await fetch(`${t.url}/api/docs`, { headers: auth })).json()).toEqual({
      docs: [],
    });

    expect((await remove("ops/backups.md")).status).toBe(404);
    expect((await remove("../../etc/passwd.md")).status).toBe(400);
    await t.write("keep.txt", "not markdown");
    expect((await remove("keep.txt")).status).toBe(400);
    const noPath = await fetch(`${t.url}/api/doc`, { method: "DELETE", headers: auth });
    expect(noPath.status).toBe(400);
  });

  it("refuses uploads and deletes when read-only", async () => {
    const t = await serve({ SECURE_LOCAL_NET: "true", RAGDOWN_READ_ONLY: "true" });
    const upload = await fetch(`${t.url}/api/doc`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ path: "ops/x.md", text: "# x" }),
    });
    expect(upload.status).toBe(403);
    const create = await fetch(`${t.url}/api/folders`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: "new" }),
    });
    expect(create.status).toBe(403);
    // A folder's settings are not documents: a read-only server can still turn MCP on and off.
    const toggle = await fetch(`${t.url}/api/folders/ops`, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ mcp: false }),
    });
    expect(toggle.status).toBe(200);
    const rename = await fetch(`${t.url}/api/folders/ops`, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: "operations" }),
    });
    expect(rename.status).toBe(403);
    const remove = await fetch(`${t.url}/api/doc?path=ops%2Fbackups.md`, { method: "DELETE" });
    expect(remove.status).toBe(403);
    await t.write("loose.md", "# Loose");
    const removeLoose = await fetch(`${t.url}/api/loose?name=loose.md`, { method: "DELETE" });
    expect(removeLoose.status).toBe(403);
    const settings = await fetch(`${t.url}/api/settings`, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ watch: false }),
    });
    expect(settings.status).toBe(403);
    expect(await readFile(join(t.docsDir, "loose.md"), "utf8")).toBe("# Loose");
    expect(await readFile(join(t.docsDir, "ops/backups.md"), "utf8")).toContain("pg_restore");
  });

  it("serves the web UI, falling back to index.html for app routes", async () => {
    const t = await serve({ SECURE_LOCAL_NET: "true" });
    const status = (await (await fetch(`${t.url}/api/status`)).json()) as {
      auth_required: boolean;
    };
    expect(status.auth_required).toBe(false);

    const asset = await fetch(`${t.url}/assets/app-1.js`);
    expect(asset.headers.get("content-type")).toContain("text/javascript");
    expect(asset.headers.get("cache-control")).toContain("immutable");

    for (const path of ["/", "/docs/somewhere", "/%E0", "/../../etc/passwd"]) {
      const page = await fetch(`${t.url}${path}`);
      expect(page.status).toBe(200);
      expect(await page.text()).toContain("<title>ragdown</title>");
    }
    expect((await fetch(`${t.url}/api/nope`)).status).toBe(404);
  });

  it.each(BOTH_ERAS)("answers MCP tool calls over Streamable HTTP, %s era", async (_era, via) => {
    const t = await serve({ RAGDOWN_TOKEN: "secret" });
    const client = await mcpClient(via, `${t.url}/mcp/ops`, { authorization: "Bearer secret" });
    // Named after its folder, so a client holding several can tell them apart.
    expect(client.getServerVersion()?.name).toBe("ragdown-ops");
    expect(client.getInstructions()).toContain('"Operations"');
    const result = (await client.callTool({
      name: "ragdown_recall",
      arguments: { query: "pg_restore", format: "json" },
    })) as CallToolResult;
    const first = result.content[0];
    const hits = JSON.parse(first?.type === "text" ? first.text : "{}").hits;
    expect(hits[0]).toMatchObject({ path: "backups.md", heading: "Backups › Restore" });
  });

  it.each(BOTH_ERAS)(
    "serves each MCP-enabled folder at /mcp/<folder>, and nothing of a human-only one, %s era",
    async (_era, via) => {
      const t = await serve({ SECURE_LOCAL_NET: "true" });
      await t.write("ops/db/pg.md", "# Postgres\n\nVacuum postgres nightly.");
      // No settings file: a new folder is human-only.
      await t.write("private/kafka.md", "# Kafka\n\nRetention on postgres is seven days.");
      await t.rag.sync(false);
      const recall = async (path: string) => {
        const client = await mcpClient(via, `${t.url}${path}`);
        const result = (await client.callTool({
          name: "ragdown_recall",
          arguments: { query: "postgres", format: "json" },
        })) as CallToolResult;
        const first = result.content[0];
        return JSON.parse(first?.type === "text" ? first.text : "{}")
          .hits.map((hit: { path: string }) => hit.path)
          .sort();
      };
      expect(await recall("/mcp/ops")).toEqual(["backups.md", "db/pg.md"]);
      expect(await recall("/mcp/ops/db/")).toEqual(["pg.md"]);

      const post = (path: string) =>
        fetch(`${t.url}${path}`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: "{}",
        });
      const bare = await post("/mcp");
      expect(bare.status).toBe(404);
      expect(await bare.json()).toEqual({ error: "Pick a folder: /mcp/<folder>" });
      // A human-only folder answers exactly as a missing one does.
      const hidden = await post("/mcp/private");
      const missing = await post("/mcp/nope");
      expect(hidden.status).toBe(404);
      expect(await hidden.json()).toEqual(await missing.json());
      for (const path of ["/mcp/private/", "/mcp/ops/backups.md", "/mcp/%2E%2E", "/mcp/%E0"]) {
        expect((await post(path)).status, path).toBe(404);
      }

      const toggle = await fetch(`${t.url}/api/folders/private`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ mcp: true }),
      });
      expect(toggle.status).toBe(200);
      expect(await recall("/mcp/private")).toEqual(["kafka.md"]);
    },
  );

  it.each(BOTH_ERAS)(
    "serves every MCP-enabled folder at /mcp once the root is turned on, %s era",
    async (_era, via) => {
      const t = await serve({ SECURE_LOCAL_NET: "true" });
      await t.write("private/kafka.md", "# Kafka\n\nRetention on postgres is seven days.");
      await t.rag.sync(false);
      const patch = (body: unknown) =>
        fetch(`${t.url}/api/settings`, {
          method: "PATCH",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(body),
        });
      expect((await patch({ root_mcp: "yes" })).status).toBe(400);
      const saved = (await (await patch({ root_mcp: true })).json()) as { settings: unknown };
      expect(saved.settings).toMatchObject({
        root_mcp: true,
        saved: { root_mcp: true },
        env: { root_mcp: false },
      });

      const client = await mcpClient(via, `${t.url}/mcp`);
      expect(client.getServerVersion()?.name).toBe("ragdown");
      const result = (await client.callTool({
        name: "ragdown_recall",
        arguments: { query: "postgres", format: "json" },
      })) as CallToolResult;
      const first = result.content[0];
      const hits = JSON.parse(first?.type === "text" ? first.text : "{}").hits;
      expect(hits.map((hit: { folder: string; path: string }) => [hit.folder, hit.path])).toEqual([
        ["ops", "backups.md"],
      ]);
      // A folder's own endpoint is as it was.
      const post = (path: string) =>
        fetch(`${t.url}${path}`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: "{}",
        });
      expect((await post("/mcp/private")).status).toBe(404);

      // Given back to its variable, which leaves it off.
      await patch({ root_mcp: null });
      const off = await post("/mcp");
      expect(off.status).toBe(404);
      expect(await off.json()).toEqual({ error: "Pick a folder: /mcp/<folder>" });
    },
  );

  it.each(BOTH_ERAS)(
    "starts with the root served when RAGDOWN_ROOT_MCP says so, %s era",
    async (_era, via) => {
      const t = await serve({ SECURE_LOCAL_NET: "true", RAGDOWN_ROOT_MCP: "true" });
      const client = await mcpClient(via, `${t.url}/mcp`);
      expect((await client.listTools()).tools.map((tool) => tool.name)).toContain(
        "ragdown_folders",
      );
    },
  );

  it("lists, creates, renames and deletes folders, and never indexes loose files", async () => {
    const t = await serve({ SECURE_LOCAL_NET: "true" });
    await t.write("loose.md", "# Loose\n\nAt the top, in no folder.");
    await t.write("human/one.md", "# One");
    await t.rag.sync(false);
    const call = async (method: string, path: string, body?: unknown) => {
      const res = await fetch(`${t.url}${path}`, {
        method,
        headers: { "content-type": "application/json" },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
      return { status: res.status, body: (await res.json()) as Record<string, unknown> };
    };

    expect((await call("GET", "/api/folders")).body).toEqual({
      folders: [
        {
          name: "human",
          title: "human",
          mcp: false,
          hook: {},
          mcp_path: "/mcp/human",
          files: 1,
          chunks: 1,
        },
        {
          name: "ops",
          title: "Operations",
          mcp: true,
          hook: {},
          mcp_path: "/mcp/ops",
          files: 1,
          chunks: 1,
        },
      ],
      loose_files: ["loose.md"],
    });
    const docs = (await call("GET", "/api/docs")).body.docs as { path: string }[];
    expect(docs.map((doc) => doc.path)).not.toContain("loose.md");
    const humanDocs = (await call("GET", "/api/docs?folder=human")).body.docs as { path: string }[];
    expect(humanDocs.map((doc) => doc.path)).toEqual(["human/one.md"]);
    expect((await call("GET", "/api/docs?folder=nope")).status).toBe(404);

    const created = await call("POST", "/api/folders", { name: "Work notes", title: "Work" });
    expect(created).toEqual({
      status: 201,
      body: {
        folder: {
          name: "Work notes",
          title: "Work",
          mcp: false,
          hook: {},
          mcp_path: "/mcp/Work%20notes",
          files: 0,
          chunks: 0,
        },
      },
    });
    expect(JSON.parse(await readFile(join(t.docsDir, "Work notes/.ragdown.json"), "utf8"))).toEqual(
      { title: "Work", mcp: false },
    );
    expect((await call("POST", "/api/folders", { name: "ops" })).status).toBe(409);
    for (const name of [".hidden", "-dash", "a/b", "..", "", "node_modules"]) {
      expect((await call("POST", "/api/folders", { name })).status, name).toBe(400);
    }

    // Unknown keys in the settings file survive an edit.
    await writeFile(
      join(t.docsDir, "human/.ragdown.json"),
      JSON.stringify({ mcp: false, extra: 1 }),
    );
    const renamed = await call("PATCH", "/api/folders/human", {
      name: "people",
      title: "People",
      mcp: true,
    });
    expect(renamed.body).toMatchObject({
      folder: { name: "people", title: "People", mcp: true, files: 1 },
    });
    expect(JSON.parse(await readFile(join(t.docsDir, "people/.ragdown.json"), "utf8"))).toEqual({
      mcp: true,
      extra: 1,
      title: "People",
    });
    expect((await call("PATCH", "/api/folders/people", { name: "ops" })).status).toBe(409);
    expect((await call("PATCH", "/api/folders/nope", { mcp: true })).status).toBe(404);
    expect((await call("PATCH", "/api/folders/people", { mcp: "yes" })).status).toBe(400);

    // A folder's own hook defaults: set, kept beside the rest, and taken away with null.
    const tuned = await call("PATCH", "/api/folders/people", {
      hook: { top_k: 6, min_score: 0.5 },
    });
    expect(tuned.body).toMatchObject({ folder: { hook: { top_k: 6, min_score: 0.5 } } });
    const cleared = await call("PATCH", "/api/folders/people", { hook: { top_k: null } });
    expect(cleared.body).toMatchObject({ folder: { hook: { min_score: 0.5 } } });
    expect(JSON.parse(await readFile(join(t.docsDir, "people/.ragdown.json"), "utf8"))).toEqual({
      mcp: true,
      extra: 1,
      title: "People",
      hook: { min_score: 0.5 },
    });
    await call("PATCH", "/api/folders/people", { hook: { min_score: null } });
    expect(
      JSON.parse(await readFile(join(t.docsDir, "people/.ragdown.json"), "utf8")),
    ).not.toHaveProperty("hook");
    for (const hook of [{ top_k: 1.5 }, { min_ratio: 2 }, { max_chars: "many" }, 4]) {
      expect((await call("PATCH", "/api/folders/people", { hook })).status).toBe(400);
    }

    expect((await call("DELETE", "/api/folders/people")).status).toBe(400);
    expect((await call("DELETE", "/api/folders/people?confirm=People")).status).toBe(400);
    const deleted = await call("DELETE", "/api/folders/people?confirm=people");
    expect(deleted).toMatchObject({ status: 200, body: { name: "people", sync: { removed: 1 } } });
    expect((await call("DELETE", "/api/folders/people?confirm=people")).status).toBe(404);
    const names = ((await call("GET", "/api/folders")).body.folders as { name: string }[]).map(
      (folder) => folder.name,
    );
    expect(names).toEqual(["ops", "Work notes"]);
  });

  it("saves server settings, applies them at once, and gives one back to its variable", async () => {
    const t = await serve({ RAGDOWN_TOKEN: "s3cret", RAGDOWN_WATCH: "true" });
    const patch = (body: unknown, token = "s3cret") =>
      fetch(`${t.url}/api/settings`, {
        method: "PATCH",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: JSON.stringify(body),
      });
    const settings = async () =>
      ((await (await fetch(`${t.url}/api/status`)).json()) as { settings: Record<string, unknown> })
        .settings;

    expect((await patch({ watch: false }, "wrong")).status).toBe(401);
    for (const bad of [
      { watch: "no" },
      { text_limit: -1 },
      { max_per_document: 1.5 },
      { hook: { top_k: 1.5 } },
      { hook: { min_ratio: 2 } },
      { hook: [] },
      { embedder: "" },
    ]) {
      expect((await patch(bad)).status).toBe(400);
    }
    expect((await fetch(`${t.url}/api/settings`, { headers: auth("s3cret") })).status).toBe(405);
    expect(await findSavedSettings(database.client)).toBeUndefined();

    const saved = await patch({
      watch: false,
      text_limit: 500,
      max_per_document: 2,
      hook: { top_k: 2, min_score: 0.5 },
    });
    expect(saved.status).toBe(200);
    expect(((await saved.json()) as { settings: unknown }).settings).toMatchObject({
      watch: false,
      text_limit: 500,
      max_per_document: 2,
      hook: { top_k: 2, min_score: 0.5, min_ratio: 0, max_chars: 6000 },
      saved: {
        watch: false,
        text_limit: 500,
        max_per_document: 2,
        hook: { top_k: 2, min_score: 0.5 },
      },
      // What the variables said is still there to go back to.
      env: {
        watch: true,
        text_limit: 2000,
        max_per_document: 0,
        hook: { top_k: 4, min_score: 0.2 },
      },
    });
    expect(await findSavedSettings(database.client)).toEqual({
      watch: false,
      text_limit: 500,
      max_per_document: 2,
      hook: { top_k: 2, min_score: 0.5 },
    });
    // In effect without a restart: the running config is what the tools read.
    expect(t.config.hook.topK).toBe(2);
    expect(t.config.textLimit).toBe(500);
    expect(t.config.maxPerDocument).toBe(2);

    // A later change keeps what it does not name, and a null gives the value back.
    await patch({ hook: { top_k: null, max_chars: 100 }, watch: null, max_per_document: null });
    expect(await settings()).toMatchObject({
      watch: true,
      hook: { top_k: 4, min_score: 0.5, max_chars: 100 },
      saved: { text_limit: 500, hook: { min_score: 0.5, max_chars: 100 } },
    });
    // A start reads the row back over the same environment.
    const restarted = loadConfig(
      { RAGDOWN_DOCS_DIR: t.docsDir, RAGDOWN_EMBEDDER: "hash", RAGDOWN_HOOK_MIN_SCORE: "0.2" },
      "folders",
    );
    applySettings(restarted, (await findSavedSettings(database.client)) ?? {});
    expect(restarted).toMatchObject({ textLimit: 500, hook: { minScore: 0.5, maxChars: 100 } });

    // Nothing left to save: the row stays, so a settings file from before is not imported again.
    await patch({ text_limit: null, hook: { min_score: null, max_chars: null } });
    expect(await findSavedSettings(database.client)).toEqual({});
    expect(await settings()).toMatchObject({ text_limit: 2000, saved: {} });
    // Saving puts nothing in the docs dir.
    const folders = (await (
      await fetch(`${t.url}/api/folders`, { headers: auth("s3cret") })
    ).json()) as { loose_files: string[] };
    expect(folders.loose_files).toEqual([]);
  });

  it("changes nothing when the database does not take the settings", async () => {
    const t = await serve({ SECURE_LOCAL_NET: "true" });
    const insert = vi.spyOn(database.client, "insert").mockImplementation(() => {
      throw new Error("db.internal is down");
    });
    closers.push(async () => insert.mockRestore());

    const refused = await fetch(`${t.url}/api/settings`, {
      method: "PATCH",
      body: JSON.stringify({ text_limit: 500 }),
    });

    expect(refused.status).toBe(500);
    expect(await refused.text()).not.toContain("db.internal");
    expect(t.config.textLimit).toBe(2000);
    expect(t.config.saved).toEqual({});
  });

  it("changes the embedder in place and rebuilds the index with it", async () => {
    // An embedding endpoint with vectors of its own size, so the old index cannot be reused.
    const endpoint = createServer((req, res) => {
      let body = "";
      req.on("data", (chunk) => {
        body += chunk;
      });
      req.on("end", () => {
        const { input } = JSON.parse(body) as { input: string[] };
        res.setHeader("content-type", "application/json");
        res.end(
          JSON.stringify({
            data: input.map((text, index) => ({
              index,
              embedding: [
                text.includes("pg_restore") || text.includes("restore") ? 1 : 0.2,
                0.5,
                1,
              ],
            })),
          }),
        );
      });
    });
    await new Promise<void>((done) => endpoint.listen(0, "127.0.0.1", done));
    closers.push(() => new Promise((done) => endpoint.close(() => done())));
    const embeddingUrl = `http://127.0.0.1:${(endpoint.address() as AddressInfo).port}/v1`;
    const t = await serve({ RAGDOWN_TOKEN: "s3cret", RAGDOWN_EMBEDDING_URL: embeddingUrl });
    const patch = (body: unknown) =>
      fetch(`${t.url}/api/settings`, {
        method: "PATCH",
        headers: { ...auth("s3cret"), "content-type": "application/json" },
        body: JSON.stringify(body),
      });
    const status = async () =>
      (await (await fetch(`${t.url}/api/status`)).json()) as {
        embedder: string;
        chunks: number;
        settings: { embedder: string; saved: unknown };
      };

    // A name nothing can load changes nothing, on disk or in the running server.
    const unknown = await patch({ embedder: "no-such-model" });
    expect(unknown.status).toBe(400);
    expect(await status()).toMatchObject({ embedder: "hash-384", settings: { saved: {} } });

    expect((await patch({ embedder: "openai:fake" })).status).toBe(200);
    expect(await status()).toMatchObject({
      embedder: "openai:fake@3",
      settings: { embedder: "openai:fake", saved: { embedder: "openai:fake" } },
    });
    // The rebuild runs behind the answer; the document is found again once it is done.
    await eventually(async () => (await status()).chunks === 1);
    const search = await fetch(`${t.url}/api/search?folder=ops&q=restore`, {
      headers: auth("s3cret"),
    });
    expect(JSON.stringify(await search.json())).toContain("ops/backups.md");

    // Back to what the environment says, with the index rebuilt once more.
    expect((await patch({ embedder: null })).status).toBe(200);
    expect(await status()).toMatchObject({ embedder: "hash-384", settings: { saved: {} } });
    await eventually(async () => (await status()).chunks === 1);
  });

  it("deletes a loose file, and nothing else, through /api/loose", async () => {
    const t = await serve({ RAGDOWN_TOKEN: "secret" });
    await t.write("loose.md", "# Loose\n\nAt the top, in no folder.");
    await t.write("keep.txt", "not markdown");
    const remove = (name: string, token = "secret") =>
      fetch(`${t.url}/api/loose?name=${encodeURIComponent(name)}`, {
        method: "DELETE",
        headers: { authorization: `Bearer ${token}` },
      });
    const loose = async () =>
      (
        (await (
          await fetch(`${t.url}/api/folders`, { headers: { authorization: "Bearer secret" } })
        ).json()) as { loose_files: string[] }
      ).loose_files;

    expect(await loose()).toEqual(["loose.md"]);
    expect((await remove("loose.md", "wrong")).status).toBe(401);
    // Only a name the listing gives: not a document in a folder, a folder, a path out or another file.
    for (const name of ["ops/backups.md", "ops", "../loose.md", "keep.txt", "missing.md"]) {
      expect((await remove(name)).status).toBe(404);
    }
    expect(
      (
        await fetch(`${t.url}/api/loose`, {
          method: "DELETE",
          headers: { authorization: "Bearer secret" },
        })
      ).status,
    ).toBe(400);
    expect(
      (
        await fetch(`${t.url}/api/loose?name=loose.md`, {
          headers: { authorization: "Bearer secret" },
        })
      ).status,
    ).toBe(405);

    const removed = await remove("loose.md");
    expect(removed.status).toBe(200);
    expect(await removed.json()).toEqual({ name: "loose.md" });
    expect(await loose()).toEqual([]);
    expect((await remove("loose.md")).status).toBe(404);
    expect(await readFile(join(t.docsDir, "ops/backups.md"), "utf8")).toContain("pg_restore");
    expect(await readFile(join(t.docsDir, "keep.txt"), "utf8")).toBe("not markdown");
  });

  it("searches a folder, resolves wikilinks and serves attachments", async () => {
    const t = await serve({ SECURE_LOCAL_NET: "true" });
    await t.write(
      "ops/db/pg.md",
      "---\ntags: [db, infra/postgres]\naliases: [Elephant]\n---\n# Postgres\n\nVacuum postgres nightly. See [[backups#Restore]] and ![[diagram.png]].",
    );
    await t.write("ops/img/diagram.png", "PNGDATA");
    await t.write("ops/.obsidian/app.json", "{}");
    await t.write("other/pg.md", "# Postgres elsewhere");
    await t.rag.sync(false);
    const get = async (path: string) => fetch(`${t.url}${path}`);

    const search = (await (await get("/api/search?folder=ops&q=postgres")).json()) as {
      hits: { path: string; tags: string[] }[];
    };
    expect(search.hits.map((hit) => hit.path).sort()).toEqual(["ops/backups.md", "ops/db/pg.md"]);
    const tagged = (await (await get("/api/search?folder=ops&q=postgres&tag=infra")).json()) as {
      hits: { path: string; tags: string[] }[];
    };
    expect(tagged.hits).toEqual([
      expect.objectContaining({
        path: "ops/db/pg.md",
        tags: ["db", "infra/postgres"],
        mtime_ms: expect.any(Number),
        created_by: "",
      }),
    ]);
    expect((await get("/api/search?folder=ops")).status).toBe(400);
    expect((await get("/api/search?folder=nope&q=x")).status).toBe(404);

    const resolve = (link: string) =>
      get(`/api/resolve?from=ops%2Fdb%2Fpg.md&link=${encodeURIComponent(link)}`);
    expect(await (await resolve("backups#Restore")).json()).toEqual({
      path: "ops/backups.md",
      anchor: "Restore",
    });
    expect(await (await resolve("diagram.png")).json()).toEqual({ path: "ops/img/diagram.png" });
    expect(await (await resolve("Elephant")).json()).toEqual({ path: "ops/db/pg.md" });
    // Within the folder only: other/pg.md is never a candidate.
    expect(await (await resolve("pg")).json()).toEqual({ path: "ops/db/pg.md" });
    expect((await resolve("nothing")).status).toBe(404);

    const backlinks = await (await get("/api/backlinks?path=ops%2Fbackups.md")).json();
    expect(backlinks).toEqual({
      path: "ops/backups.md",
      backlinks: [
        {
          path: "ops/db/pg.md",
          title: "Postgres",
          lines: [{ line: 7, text: expect.stringContaining("[[backups#Restore]]") }],
        },
      ],
    });
    expect((await get("/api/backlinks?path=ops%2Fnope.md")).status).toBe(404);

    const move = (body: unknown) =>
      fetch(`${t.url}/api/move`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      });
    expect((await move({ from: "ops/backups.md", to: "other/backups.md" })).status).toBe(400);
    const moved = await move({ from: "ops/backups.md", to: "ops/runbooks/backups-v2.md" });
    expect(await moved.json()).toMatchObject({
      from: "ops/backups.md",
      to: "ops/runbooks/backups-v2.md",
      updated: ["ops/db/pg.md"],
    });
    expect(await readFile(join(t.docsDir, "ops/db/pg.md"), "utf8")).toContain(
      "See [[backups-v2#Restore]]",
    );
    expect((await get("/api/move")).status).toBe(405);

    const file = await get("/api/file?path=ops%2Fimg%2Fdiagram.png");
    expect(file.status).toBe(200);
    expect(file.headers.get("content-type")).toBe("image/png");
    expect(file.headers.get("x-content-type-options")).toBe("nosniff");
    expect(await file.text()).toBe("PNGDATA");
    await symlink(join(t.root, "web", "index.html"), join(t.docsDir, "ops", "link.png"));
    for (const path of [
      "ops/.obsidian/app.json",
      "ops/link.png",
      "../web/index.html",
      "ops/../../web/index.html",
      "ops/missing.png",
      "loose.md",
    ]) {
      expect(
        (await get(`/api/file?path=${encodeURIComponent(path)}`)).status,
        path,
      ).toBeGreaterThanOrEqual(400);
    }
  });

  it.each(BOTH_ERAS)(
    "keeps ragdown_context's per-session memory across stateless HTTP requests, %s era",
    async (_era, via) => {
      const t = await serve({ SECURE_LOCAL_NET: "true" });
      const contextFor = async () => {
        // A fresh client per call, as a hook runner would reconnect; the server keeps no MCP session.
        const client = await mcpClient(via, `${t.url}/mcp/ops`);
        const result = (await client.callTool({
          name: "ragdown_context",
          arguments: { prompt: "how do I restore postgres?", session_id: "min-agent:1" },
        })) as CallToolResult;
        const first = result.content[0];
        return first?.type === "text" ? first.text : "";
      };
      expect(await contextFor()).toContain("backups.md");
      expect(await contextFor()).toBe("");
    },
  );

  it.each(BOTH_ERAS)(
    "logs searches, hook calls and reads once the query log is on, and clears it, %s era",
    async (_era, via) => {
      const t = await serve({ RAGDOWN_TOKEN: "secret" });
      const headers = { ...auth("secret"), "content-type": "application/json" };
      const usage = async (method = "GET") =>
        (await (await fetch(`${t.url}/api/query-log`, { method, headers })).json()) as {
          enabled: boolean;
          summary: { searches: number; hook: { calls: number }; reads: Record<string, number> };
        };
      const client = await mcpClient(via, `${t.url}/mcp/ops`, auth("secret"));
      const useTools = async (session: string) => {
        await client.callTool({ name: "ragdown_recall", arguments: { query: "pg_restore" } });
        await client.callTool({
          name: "ragdown_context",
          arguments: { prompt: "how do I restore postgres?", session_id: session },
        });
        await client.callTool({ name: "ragdown_read_doc", arguments: { path: "backups.md" } });
        await fetch(`${t.url}/api/search?folder=ops&q=restore`, { headers });
      };

      expect((await fetch(`${t.url}/api/query-log`)).status).toBe(401);
      // Off by default: nothing is written.
      await useTools("log:off");
      expect(await usage()).toMatchObject({ enabled: false, summary: { searches: 0 } });

      const patch = await fetch(`${t.url}/api/settings`, {
        method: "PATCH",
        headers,
        body: JSON.stringify({ query_log: true }),
      });
      expect(patch.status).toBe(200);
      await useTools("log:on");
      const on = await usage();
      expect(on).toMatchObject({
        enabled: true,
        summary: { searches: 3, hook: { calls: 1 }, reads: { total: 1, after_search: 1 } },
      });
      const rows = await database.client
        .select()
        .from(queryLogTable)
        .orderBy(queryLogTable.at, queryLogTable.id);
      expect(rows.map((row) => row.endpoint ?? row.kind)).toEqual([
        "ragdown_recall",
        "ragdown_context",
        "read",
        "/api/search",
      ]);
      // Paths are the docs dir's, whichever endpoint answered, so reads match searches across them.
      expect(rows[0]?.hits?.[0]).toMatchObject({ path: "ops/backups.md" });
      expect(rows[2]).toMatchObject({ scope: "ops", path: "ops/backups.md" });
      expect(rows[3]?.hits?.[0]).toMatchObject({ path: "ops/backups.md" });
      expect(rows[1]?.hook?.injected[0]).toMatchObject({ path: "ops/backups.md" });
      // The text of the document that every one of them returned.
      expect(JSON.stringify(rows)).not.toContain("twice on postgres");
      expect(await readdir(t.config.dataDir)).not.toContain("query-log.jsonl");

      expect(await usage("DELETE")).toMatchObject({ enabled: true, summary: { searches: 0 } });
      expect((await fetch(`${t.url}/api/query-log`, { method: "PUT", headers })).status).toBe(405);
    },
  );

  it.each(
    BOTH_ERAS.flatMap(([era, via]) => [
      { era, via, fault: "fails", insert: () => Promise.reject(new Error("disk full")) },
      { era, via, fault: "never answers", insert: () => new Promise<never>(() => undefined) },
    ]),
  )(
    "answers searches and hook calls while a write to the log $fault, $era era",
    async ({ via, insert }) => {
      const client = { insert: () => ({ values: insert }) } as unknown as DatabaseClient;
      const t = await serve(
        { RAGDOWN_TOKEN: "secret", RAGDOWN_QUERY_LOG: "true" },
        {},
        new QueryLogTable(client, { flushMs: 0, pendingRows: 2, closeMs: 50 }),
      );
      const errors = vi.spyOn(console, "error").mockImplementation(() => undefined);
      closers.push(async () => errors.mockRestore());
      const mcp = await mcpClient(via, `${t.url}/mcp/ops`, auth("secret"));

      for (let turn = 0; turn < 5; turn++) {
        for (const call of [
          { name: "ragdown_recall", arguments: { query: "pg_restore" } },
          { name: "ragdown_context", arguments: { prompt: "how do I restore postgres?" } },
        ]) {
          const { content, isError } = (await mcp.callTool(call)) as CallToolResult;
          expect(isError).toBeFalsy();
          expect(JSON.stringify(content)).toContain("backups.md");
        }
      }

      const complaints = errors.mock.calls.filter(([line]) =>
        String(line).startsWith("[db] cannot write the query log"),
      );
      expect(complaints).toHaveLength(1);
    },
  );

  it("sums a log up, and clears it on a read-only server", async () => {
    const t = await serve({ RAGDOWN_TOKEN: "secret", RAGDOWN_READ_ONLY: "true" });
    await insertRecords(database.client, LOGGED_RECORDS);
    const usage = async (method: string) => {
      const response = await fetch(`${t.url}/api/query-log`, { method, headers: auth("secret") });
      return { status: response.status, body: await response.json() };
    };

    expect(await usage("GET")).toEqual({
      status: 200,
      body: {
        enabled: false,
        summary: {
          since: "2026-01-01T00:00:00.000Z",
          searches: 4,
          gaps: [
            {
              query: "rotate keys",
              endpoint: "/api/search",
              scope: "ops",
              best: 0.1,
              count: 2,
              last: "2026-01-01T00:02:00.000Z",
            },
          ],
          hook: { calls: 1, injected: 1, chunks_per_call: 1, skipped: 1 },
          reads: { total: 2, after_search: 1 },
          documents: [
            { path: "ops/backups.md", reads: 1, returned: 1 },
            { path: "ops/other.md", reads: 1, returned: 0 },
          ],
        },
      },
    });
    expect(await usage("DELETE")).toEqual({
      status: 200,
      body: {
        enabled: false,
        summary: {
          since: null,
          searches: 0,
          gaps: [],
          hook: { calls: 0, injected: 0, chunks_per_call: 0, skipped: 0 },
          reads: { total: 0, after_search: 0 },
          documents: [],
        },
      },
    });
  });
});

describe("GET /healthz", () => {
  it("answers while the model is still loading", async () => {
    const t = await tempSetup({ RAGDOWN_TOKEN: "secret" }, "folders");
    closers.push(t.cleanup);
    const app = await serveApp({ ready: new Promise(() => undefined), config: t.config, database });
    closers.push(app.close);

    const answer = await fetch(`${app.url}/healthz`);

    expect(answer.status).toBe(200);
    expect(await answer.json()).toEqual({ ok: true, version: pkg.version });
    const status = await (await fetch(`${app.url}/api/status`)).json();
    expect(status).toMatchObject({ ready: false });
  });
});

describe("routing edges", () => {
  /** An answer as it came over the wire. */
  interface RawAnswer {
    status: number;
    headers: IncomingHttpHeaders;
    text: string;
  }

  /**
   * A request whose path is sent as it is written, where `fetch` would resolve `..` first.
   *
   * @param url - The server.
   * @param method - The HTTP method.
   * @param path - The request target.
   * @param [headers] - Its headers.
   * @returns The answer.
   */
  const send = (
    url: string,
    method: string,
    path: string,
    headers: Record<string, string> = {},
  ): Promise<RawAnswer> =>
    new Promise((done, fail) => {
      const req = request(url, { method, path, headers }, (res) => {
        let text = "";
        res.setEncoding("utf8");
        res.on("data", (chunk: string) => {
          text += chunk;
        });
        res.on("end", () => done({ status: res.statusCode ?? 0, headers: res.headers, text }));
      });
      req.on("error", fail);
      req.end();
    });

  const JSON_TYPE = "application/json";
  const HTML_TYPE = "text/html; charset=utf-8";

  it.each([
    { method: "HEAD", path: "/healthz", status: 200, type: JSON_TYPE },
    { method: "HEAD", path: "/api/status", status: 404, type: JSON_TYPE },
    { method: "OPTIONS", path: "/api/status", status: 404, type: JSON_TYPE },
    { method: "POST", path: "/api/status", status: 404, type: JSON_TYPE },
    { method: "GET", path: "/api/status/", status: 404, type: JSON_TYPE },
    { method: "GET", path: "/api/docs/", status: 404, type: JSON_TYPE },
    { method: "GET", path: "/api/%", status: 404, type: JSON_TYPE },
    { method: "OPTIONS", path: "/api/docs", status: 401, type: JSON_TYPE },
    { method: "HEAD", path: "/api/docs", status: 401, type: JSON_TYPE },
    { method: "GET", path: "/api/folders/", status: 401, type: JSON_TYPE },
    { method: "GET", path: "/api/folders/%", status: 401, type: JSON_TYPE },
    { method: "GET", path: "/api/folders/a/b", status: 401, type: JSON_TYPE },
    { method: "OPTIONS", path: "/mcp/ops", status: 401, type: JSON_TYPE },
    { method: "PUT", path: "/mcp/nope", status: 401, type: JSON_TYPE },
    { method: "GET", path: "/mcp/", status: 401, type: JSON_TYPE },
    { method: "GET", path: "/mcp/%", status: 401, type: JSON_TYPE },
    { method: "GET", path: "/a/../mcp/ops", status: 401, type: JSON_TYPE },
    { method: "GET", path: "/a/%2E%2E/api/docs", status: 401, type: JSON_TYPE },
    { method: "GET", path: "/API/STATUS", status: 200, type: HTML_TYPE },
    { method: "GET", path: "/MCP/ops", status: 200, type: HTML_TYPE },
    { method: "GET", path: "/mcpx", status: 200, type: HTML_TYPE },
    { method: "GET", path: "/api", status: 200, type: HTML_TYPE },
    { method: "HEAD", path: "/docs/", status: 200, type: HTML_TYPE },
    { method: "GET", path: "/..//", status: 200, type: HTML_TYPE },
    { method: "OPTIONS", path: "/", status: 404, type: JSON_TYPE },
    { method: "POST", path: "/", status: 404, type: JSON_TYPE },
  ])("answers $method $path without the token with $status", async (expected) => {
    const t = await serve({ RAGDOWN_TOKEN: "secret" });
    const answer = await send(t.url, expected.method, expected.path);
    expect(answer.status).toBe(expected.status);
    expect(answer.headers["content-type"]).toBe(expected.type);
  });

  it.each([
    { method: "GET", path: "/mcp/", status: 404, error: "Pick a folder: /mcp/<folder>" },
    { method: "GET", path: "/api/folders/", status: 405, error: "Method not allowed" },
    { method: "GET", path: "/api/folders/%", status: 405, error: "Method not allowed" },
    { method: "OPTIONS", path: "/api/docs", status: 405, error: "Method not allowed" },
    { method: "GET", path: "/mcp/ops/../../api/nope", status: 404, error: "Not found" },
  ])("answers $method $path with the token with $status", async (expected) => {
    const t = await serve({ RAGDOWN_TOKEN: "secret" });
    const answer = await send(t.url, expected.method, expected.path, auth("secret"));
    expect(answer.status).toBe(expected.status);
    expect(JSON.parse(answer.text)).toEqual({ error: expected.error });
  });

  it("never reaches a human-only folder through a dot segment", async () => {
    const t = await serve({ RAGDOWN_TOKEN: "secret" });
    await t.write("private/a.md", "# A");
    for (const path of ["/mcp/ops/../private", "/mcp/ops/%2E%2E/private"]) {
      expect((await send(t.url, "GET", path, auth("secret"))).status, path).toBe(404);
    }
  });

  it("sends the headers it always has, and no others", async () => {
    const t = await serve({ RAGDOWN_TOKEN: "secret" });
    const names = async (path: string) =>
      Object.keys((await send(t.url, "GET", path)).headers).sort();
    const always = ["connection", "content-type", "date", "keep-alive", "transfer-encoding"];
    expect(await names("/api/status")).toEqual(always);
    expect(await names("/api/docs")).toEqual(always);
    expect(await names("/")).toEqual(["cache-control", ...always]);
  });

  it("refuses a body past each route's cap with a 413", async () => {
    const t = await serve({ RAGDOWN_TOKEN: "secret" });
    const post = (path: string, padBytes: number) =>
      fetch(`${t.url}${path}`, {
        method: "POST",
        headers: { ...auth("secret"), "content-type": "application/json" },
        body: JSON.stringify({ path: "ops/a.md", text: "# A", pad: "x".repeat(padBytes) }),
      });

    const folder = await post("/api/folders", defaults.maxBodyBytes);
    expect(folder.status).toBe(413);
    expect(await folder.json()).toEqual({ error: "Body too large" });
    expect((await post("/mcp/ops", defaults.maxBodyBytes)).status).toBe(413);
    // An upload may be larger than that, up to a cap of its own.
    expect((await post("/api/doc", defaults.maxBodyBytes)).status).toBe(201);
    expect((await post("/api/doc", defaults.maxUploadBytes)).status).toBe(413);
  });
});

describe("key-less server/discover", () => {
  const DISCOVER = "server/discover";
  /** Where a 2026-07-28 discover result names the server. */
  const SERVER_INFO = "io.modelcontextprotocol/serverInfo";
  /** A 2026-07-28 request's headers, naming `method`. */
  const modernHeaders = (method: string) => ({
    "content-type": "application/json",
    accept: "application/json, text/event-stream",
    "mcp-protocol-version": MODERN_PROTOCOL_VERSION,
    "mcp-method": method,
  });
  /** A 2026-07-28 JSON-RPC request to `method`. */
  const modernBody = (method: string) => ({
    jsonrpc: "2.0",
    id: 1,
    method,
    params: {
      _meta: {
        "io.modelcontextprotocol/protocolVersion": MODERN_PROTOCOL_VERSION,
        "io.modelcontextprotocol/clientInfo": { name: "watcher", version: "1" },
        "io.modelcontextprotocol/clientCapabilities": {},
      },
    },
  });

  /**
   * POSTs a 2026-07-28 request, with no token unless `headers` carries one.
   *
   * @param url - The endpoint.
   * @param method - The JSON-RPC method, also sent as `mcp-method`.
   * @param init - What differs: the body as text, or more headers.
   * @returns The response.
   */
  const post = (
    url: string,
    method: string,
    init: { body?: string; headers?: Record<string, string> } = {},
  ) =>
    fetch(url, {
      method: "POST",
      headers: { ...modernHeaders(method), ...init.headers },
      body: init.body ?? JSON.stringify(modernBody(method)),
    });

  /**
   * The JSON-RPC result a response carries, as JSON or as one SSE event.
   *
   * @param response - The door's response.
   * @returns Its `result`.
   */
  const resultOf = async (response: Response) => {
    const text = await response.text();
    const data = text.startsWith("{")
      ? text
      : (text
          .split("\n")
          .find((line) => line.startsWith("data:"))
          ?.slice("data:".length) ?? "{}");
    return (JSON.parse(data) as { result?: Record<string, unknown> }).result;
  };

  it("answers discover at /mcp/<folder> and /mcp without the token, and nothing else", async () => {
    const t = await serve({ RAGDOWN_TOKEN: "secret", RAGDOWN_ROOT_MCP: "true" });
    await t.write("people/a.md", "# A");
    await t.write("ops/runbooks/a.md", "# A");

    const folder = await post(`${t.url}/mcp/ops`, DISCOVER);
    expect(folder.status).toBe(200);
    const result = await resultOf(folder);
    expect(result).toMatchObject({
      _meta: { [SERVER_INFO]: { name: "ragdown-ops" } },
      capabilities: { tools: {} },
    });
    expect(JSON.stringify(result)).not.toContain("secret");
    const root = await post(`${t.url}/mcp`, DISCOVER);
    expect(root.status).toBe(200);
    expect(await resultOf(root)).toMatchObject({ _meta: { [SERVER_INFO]: { name: "ragdown" } } });

    // Any other path is the same 401, so a stranger cannot tell which folders exist.
    for (const path of ["/mcp/nope", "/mcp/people", "/mcp/ops/runbooks", "/mcp/ops/x", "/mcp/%"]) {
      const refused = await post(`${t.url}${path}`, DISCOVER);
      expect(refused.status, path).toBe(401);
      expect(await refused.json(), path).toEqual({ error: "Unauthorized" });
    }

    const at = `${t.url}/mcp/ops`;
    const big = JSON.stringify({ ...modernBody(DISCOVER), pad: "x".repeat(70 * 1024) });
    const refusals: [string, () => Promise<Response>][] = [
      ["tools/list", () => post(at, "tools/list")],
      ["a batch", () => post(at, DISCOVER, { body: JSON.stringify([modernBody(DISCOVER)]) })],
      ["invalid JSON", () => post(at, DISCOVER, { body: "{not json" })],
      ["an oversized body", () => post(at, DISCOVER, { body: big })],
      [
        "a 2025-era request",
        () =>
          fetch(at, {
            method: "POST",
            headers: { "content-type": "application/json", accept: "application/json" },
            body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: DISCOVER }),
          }),
      ],
      ["a GET", () => fetch(at, { headers: { accept: "text/event-stream" } })],
      ["a DELETE", () => fetch(at, { method: "DELETE" })],
      ["a wrong token", () => post(at, "tools/list", { headers: auth("wrong") })],
    ];
    for (const [name, send] of refusals) {
      expect((await send()).status, name).toBe(401);
    }

    // With the token, everything else still works.
    const listed = await post(at, "tools/list", { headers: auth("secret") });
    expect(listed.status).toBe(200);
    expect(JSON.stringify(await resultOf(listed))).toContain("ragdown_recall");
  });

  it("is a 401 at bare /mcp while the root is not served", async () => {
    const t = await serve({ RAGDOWN_TOKEN: "secret" });
    expect((await post(`${t.url}/mcp`, DISCOVER)).status).toBe(401);
  });

  it("answers a folder's discover before the engine has started", async () => {
    const t = await tempSetup({ RAGDOWN_TOKEN: "secret" }, "folders");
    closers.push(t.cleanup);
    await t.write("ops/.ragdown.json", JSON.stringify({ mcp: true }));
    const app = await serveApp({ ready: new Promise(() => undefined), config: t.config, database });
    closers.push(app.close);
    const answer = await post(`${app.url}/mcp/ops`, DISCOVER);
    expect(answer.status).toBe(200);
    expect(await resultOf(answer)).toMatchObject({
      _meta: { [SERVER_INFO]: { name: "ragdown-ops" } },
    });
  });
});

describe("discovery documents", () => {
  /** The server's AI Catalog, read without a token, as the card URLs' paths. */
  const catalogPaths = async (url: string) => {
    const response = await fetch(`${url}/.well-known/ai-catalog.json`);
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toContain("application/ai-catalog+json");
    const catalog = parseAiCatalog(await response.json(), "test");
    return catalog.entries.map((entry) => new URL(entry.url ?? "").pathname);
  };

  it("serves the catalog without a token, while the MCP endpoints still ask for one", async () => {
    const t = await serve({ RAGDOWN_TOKEN: "secret" });
    expect(await catalogPaths(t.url)).toEqual([`/mcp/ops${SERVER_CARD_PATH}`]);
    const post = await fetch(`${t.url}/mcp/ops`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{}",
    });
    expect(post.status).toBe(401);
    // Nothing secret rides along on a public document.
    const card = await fetch(`${t.url}/mcp/ops${SERVER_CARD_PATH}`);
    expect(await card.text()).not.toContain("secret");
  });

  it("lists every folder with MCP on, and the root only while it is served", async () => {
    const t = await serve({ RAGDOWN_TOKEN: "secret" });
    await t.write("people/a.md", "# A");
    await t.write("My Notes/.ragdown.json", JSON.stringify({ mcp: true }));
    expect(await catalogPaths(t.url)).toEqual([
      `/mcp/My%20Notes${SERVER_CARD_PATH}`,
      `/mcp/ops${SERVER_CARD_PATH}`,
    ]);
    // A human-only folder has no card, and its path falls through to the guarded MCP route.
    expect((await fetch(`${t.url}/mcp/people${SERVER_CARD_PATH}`)).status).toBe(401);

    await fetch(`${t.url}/api/settings`, {
      method: "PATCH",
      headers: { ...auth("secret"), "content-type": "application/json" },
      body: JSON.stringify({ root_mcp: true }),
    });
    expect((await catalogPaths(t.url))[0]).toBe(`/mcp${SERVER_CARD_PATH}`);
  });

  it("names the URL the client came in on, and says a token is needed", async () => {
    const t = await serve({ RAGDOWN_TOKEN: "secret" });
    const { status, body } = await getAs(`${t.url}/mcp/ops${SERVER_CARD_PATH}`, "nas.local:4102");
    expect(status).toBe(200);
    const card = parseServerCard(body, "test");
    expect(card).toMatchObject({ title: "Operations", version: pkg.version });
    expect(card.name).toMatch(/^io\.github\.cubicecho\.ragdown\.[a-z0-9-]+\/f-ops$/);
    expect(cardConnection(card)).toEqual({
      url: "http://nas.local:4102/mcp/ops",
      requiredHeaders: ["Authorization"],
    });
  });

  it("asks for no token when SECURE_LOCAL_NET is on", async () => {
    const t = await serve({ SECURE_LOCAL_NET: "true" });
    const card = parseServerCard(
      await (await fetch(`${t.url}/mcp/ops${SERVER_CARD_PATH}`)).json(),
      "test",
    );
    expect(cardConnection(card)?.requiredHeaders).toEqual([]);
  });

  it("saves lan_advertise like any setting, and tells the server it changed", async () => {
    let changes = 0;
    const t = await serve(
      { RAGDOWN_TOKEN: "secret" },
      {
        onSettingsChange: () => {
          changes += 1;
        },
      },
    );
    const patch = (body: unknown) =>
      fetch(`${t.url}/api/settings`, {
        method: "PATCH",
        headers: { ...auth("secret"), "content-type": "application/json" },
        body: JSON.stringify(body),
      });
    expect((await patch({ lan_advertise: "yes" })).status).toBe(400);
    expect(changes).toBe(0);
    // Off unless asked for.
    expect(t.config.lanAdvertise).toBe(false);

    const saved = await patch({ lan_advertise: true });
    expect(((await saved.json()) as { settings: unknown }).settings).toMatchObject({
      lan_advertise: true,
      saved: { lan_advertise: true },
      env: { lan_advertise: false },
    });
    expect(t.config.lanAdvertise).toBe(true);
    expect(changes).toBe(1);
    expect(await findSavedSettings(database.client)).toEqual({ lan_advertise: true });

    await patch({ lan_advertise: null });
    expect(t.config.lanAdvertise).toBe(false);
    expect(changes).toBe(2);
  });

  it("saves public_url over RAGDOWN_PUBLIC_URL, and an empty one gives the variable back", async () => {
    const t = await serve({ RAGDOWN_TOKEN: "secret", RAGDOWN_PUBLIC_URL: "http://nas.local:8080" });
    const patch = (body: unknown) =>
      fetch(`${t.url}/api/settings`, {
        method: "PATCH",
        headers: { ...auth("secret"), "content-type": "application/json" },
        body: JSON.stringify(body),
      });
    for (const bad of ["ragdown.lan", "ftp://ragdown.lan", "http://ragdown.lan/?x=1", 8080]) {
      expect((await patch({ public_url: bad })).status, String(bad)).toBe(400);
    }
    expect(t.config.publicUrl).toBe("http://nas.local:8080");

    const saved = await patch({ public_url: "https://docs.example.org/ragdown/" });
    expect(((await saved.json()) as { settings: unknown }).settings).toMatchObject({
      public_url: "https://docs.example.org/ragdown",
      saved: { public_url: "https://docs.example.org/ragdown" },
      env: { public_url: "http://nas.local:8080" },
    });
    expect(t.config.publicUrl).toBe("https://docs.example.org/ragdown");

    await patch({ public_url: "" });
    expect(t.config.publicUrl).toBe("http://nas.local:8080");
    expect(t.config.saved).toEqual({});
  });

  it("starts with advertising on when RAGDOWN_LAN_ADVERTISE says so", async () => {
    const t = await serve({ SECURE_LOCAL_NET: "true", RAGDOWN_LAN_ADVERTISE: "true" });
    const status = (await (await fetch(`${t.url}/api/status`)).json()) as {
      settings: { lan_advertise: boolean };
    };
    expect(status.settings.lan_advertise).toBe(true);
  });
});
