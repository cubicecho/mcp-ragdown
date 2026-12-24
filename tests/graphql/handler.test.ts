import { once } from "node:events";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { ErrorCode, OPERATION_LIMIT_DEFAULTS } from "@cubicecho/server-kit/graphql";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import pkg from "../../package.json" with { type: "json" };
import { defaults } from "../../server/core/defaults.ts";
import { Folders } from "../../server/folders/folders.ts";
import { createGraphQLHandler } from "../../server/graphql/handler.ts";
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

const TOKEN = "secret";
const STATUS = "{ status { ready } }";
const SAVED_ROWS = "{ serverSettings { id } }";

/** The real app over an engine that never starts: what is tested here does not need one. */
async function serve(env: Record<string, string> = { RAGDOWN_TOKEN: TOKEN }) {
  const t = await tempSetup(env, "folders");
  closers.push(t.cleanup);
  const ready = new Promise<Ragdown>(() => undefined);
  const app = await serveApp({ ready, config: t.config, database });
  closers.push(app.close);
  return { ...t, url: app.url };
}

describe("status", () => {
  const FULL_STATUS = `{ status { name version ready authRequired index {
    docsDir dataDir role embedder readOnly files chunks syncing lastSync { at added updated removed }
  } } }`;

  it("answers without a token while the model loads", async () => {
    const t = await serve();
    const { data } = await askGraphQL(t.url, FULL_STATUS);
    expect(data.status).toMatchObject({
      name: "ragdown",
      // The released version, not a constant left behind in the source.
      version: pkg.version,
      ready: false,
      authRequired: true,
      index: null,
    });
  });

  it("says what the index holds once the server is ready, and nothing secret", async () => {
    const t = await tempSetup({ RAGDOWN_TOKEN: TOKEN }, "folders");
    closers.push(t.cleanup);
    await t.write("ops/backups.md", "# Backups\n\nRun pg_restore twice.");
    const rag = await Ragdown.start(t.config);
    closers.push(() => rag.close());
    await rag.sync(false);
    const app = await serveApp({ ready: Promise.resolve(rag), config: t.config, database });
    closers.push(app.close);

    const answer = await askGraphQL(app.url, FULL_STATUS);

    expect(answer.data.status).toMatchObject({
      ready: true,
      index: {
        docsDir: t.docsDir,
        role: "primary",
        embedder: "hash-384",
        readOnly: false,
        files: 1,
        chunks: 1,
        syncing: false,
        lastSync: { at: expect.stringMatching(/^\d{4}-.*Z$/) },
      },
    });
    expect(JSON.stringify(answer)).not.toContain(TOKEN);
  });
});

describe("permissions", () => {
  it("asks for the token for every query but status", async () => {
    const t = await serve();
    for (const token of [undefined, "wrong"]) {
      const answer = await askGraphQL(t.url, SAVED_ROWS, { token });
      expect(codeOf(answer), String(token)).toBe(ErrorCode.Unauthenticated);
    }
    expect((await askGraphQL(t.url, SAVED_ROWS, { token: TOKEN })).data).toEqual({
      serverSettings: [],
    });
  });

  it("refuses a generated mutation that is not on the whitelist, with the token too", async () => {
    const t = await serve();
    const create = "mutation { createServerSetting(values: { textLimit: 5 }) { id } }";
    const answer = await askGraphQL(t.url, create, { token: TOKEN });
    expect(codeOf(answer)).toBe(ErrorCode.Forbidden);
    expect((await askGraphQL(t.url, SAVED_ROWS, { token: TOKEN })).data.serverSettings).toEqual([]);
  });

  it("offers nothing generated from the folders' rows or the record of imports", async () => {
    const t = await serve();
    const introspect = "{ __schema { types { name } } }";

    const { data } = await askGraphQL(t.url, introspect, { token: TOKEN });

    const names = data.__schema.types.map((type: { name: string }) => type.name);
    expect(names).toContain("ServerSetting");
    expect(names.filter((name: string) => /FolderSetting|CompletedImport/.test(name))).toEqual([]);
  });

  it("offers no mutation but the ones written by hand and those of the server settings", async () => {
    const t = await serve();
    const introspect = "{ __schema { mutationType { fields { name } } } }";

    const { data } = await askGraphQL(t.url, introspect, { token: TOKEN });

    const names: string[] = data.__schema.mutationType.fields.map(
      (field: { name: string }) => field.name,
    );
    const generated = /^(create|update|delete)ServerSettings?/;
    expect(names.filter((name) => !generated.test(name)).sort()).toEqual([
      "clearQueryLog",
      "createFolder",
      "deleteDocument",
      "deleteFolder",
      "deleteLooseFile",
      "moveDocument",
      "saveServerSettings",
      "updateFolder",
      "writeDocument",
    ]);
  });

  it("lets only a caller with the token read the schema", async () => {
    const t = await serve();
    const introspect = "{ __schema { queryType { name } } }";
    const refused = await askGraphQL(t.url, introspect);
    expect(refused.data).toBeUndefined();
    expect(refused.errors?.[0]?.message).toContain("introspection");
    expect((await askGraphQL(t.url, introspect, { token: TOKEN })).data).toEqual({
      __schema: { queryType: { name: "Query" } },
    });
  });
});

describe("limits", () => {
  it("refuses a page over the maximum", async () => {
    const t = await serve();
    const limit = OPERATION_LIMIT_DEFAULTS.maxPageSize + 1;
    const answer = await askGraphQL(t.url, `{ serverSettings(limit: ${limit}) { id } }`, {
      token: TOKEN,
    });
    expect(codeOf(answer)).toBe("DRIZZLE_LIMIT_EXCEEDED");
  });

  it("refuses a query that costs too much", async () => {
    const t = await serve();
    const { maxAliases, maxPageSize } = OPERATION_LIMIT_DEFAULTS;
    const page = `serverSettings(limit: ${maxPageSize}) { id embedder textLimit }`;
    const pages = Array.from({ length: maxAliases }, (_, n) => `page${n}: ${page}`);
    const answer = await askGraphQL(t.url, `{ ${pages.join(" ")} }`, { token: TOKEN });
    expect(answer.status).toBe(400);
    expect(codeOf(answer)).toBe(ErrorCode.QueryTooComplex);
    expect(answer.errors?.[0]?.message).toMatch(/cost/i);
  });

  it("refuses a query that is too deep", async () => {
    const t = await tempSetup({ RAGDOWN_TOKEN: TOKEN }, "folders");
    closers.push(t.cleanup);
    // The schema has no cycle yet, so no valid query is as deep as the real limit.
    const handler = createGraphQLHandler(
      {
        ready: new Promise(() => undefined),
        config: t.config,
        changeSettings: async () => undefined,
        folders: new Folders(t.docsDir, database.client),
        onEndpointsChange: () => undefined,
        client: database.client,
      },
      { maxDepth: 2 },
    );
    const server = createServer((req, res) => void handler(req, res)).listen(0, "127.0.0.1");
    await once(server, "listening");
    closers.push(() => new Promise((done) => server.close(done)));
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

    expect((await askGraphQL(url, STATUS)).data).toEqual({ status: { ready: false } });
    const answer = await askGraphQL(url, "{ status { index { files } } }");
    expect(codeOf(answer)).toBe(ErrorCode.QueryTooComplex);
    expect(answer.errors?.[0]?.message).toMatch(/deep/i);
  });

  it("refuses a body over the cap", async () => {
    const t = await serve();
    const answer = await askGraphQL(t.url, `${STATUS} #${"x".repeat(defaults.maxBodyBytes)}`);
    expect(answer.status).toBe(413);
    expect(codeOf(answer)).toBe(ErrorCode.BadUserInput);
  });
});

describe("errors", () => {
  it("masks an unexpected one, and logs its cause", async () => {
    const t = await serve();
    const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
    closers.push(async () => log.mockRestore());
    const select = vi.spyOn(database.client.query.serverSettings, "findMany");
    select.mockImplementation(() => {
      throw new Error("db.internal is down");
    });
    closers.push(async () => select.mockRestore());

    const answer = await askGraphQL(t.url, SAVED_ROWS, { token: TOKEN });

    expect(codeOf(answer)).toBe(ErrorCode.Internal);
    expect(JSON.stringify(answer)).not.toContain("db.internal");
    expect(JSON.stringify(log.mock.calls)).toContain("db.internal");
  });
});

describe("a page on another origin", () => {
  const FOREIGN = { origin: "https://evil.example" };

  /** Every request a browser sends across origins without asking the server first. */
  const simpleRequests: [string, RequestInit][] = [
    ["a GET", {}],
    ["text", { method: "POST", headers: { "content-type": "text/plain" } }],
    ["no content type", { method: "POST" }],
    [
      "a form",
      { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" } },
    ],
    [
      "a multipart form",
      { method: "POST", headers: { "content-type": "multipart/form-data; boundary=x" } },
    ],
    [
      "a type that only mentions JSON",
      { method: "POST", headers: { "content-type": "text/plain; application/json" } },
    ],
  ];

  it.each(simpleRequests)("gets no answer to %s", async (name, init) => {
    const t = await serve({ SECURE_LOCAL_NET: "true" });
    const isGet = init.method === undefined;
    const response = await fetch(
      `${t.url}/graphql${isGet ? `?query=${encodeURIComponent(STATUS)}` : ""}`,
      {
        ...init,
        headers: { ...init.headers, ...FOREIGN },
        // Bytes, since `fetch` gives a string a content type.
        ...(isGet ? {} : { body: Buffer.from(JSON.stringify({ query: STATUS })) }),
      },
    );
    expect(response.status, name).toBe(isGet ? 405 : 415);
    const body = await response.json();
    expect(body).not.toHaveProperty("data");
    expect(body).toMatchObject({ errors: [{ extensions: { code: ErrorCode.BadUserInput } }] });
  });

  it("is not allowed the preflight a JSON request needs, nor to read an answer", async () => {
    const t = await serve({ SECURE_LOCAL_NET: "true" });
    const preflight = await fetch(`${t.url}/graphql`, {
      method: "OPTIONS",
      headers: {
        ...FOREIGN,
        "access-control-request-method": "POST",
        "access-control-request-headers": "content-type",
      },
    });
    expect(preflight.ok).toBe(false);
    const posted = await fetch(`${t.url}/graphql`, {
      method: "POST",
      headers: { ...FOREIGN, "content-type": "application/json" },
      body: JSON.stringify({ query: STATUS }),
    });
    for (const response of [preflight, posted]) {
      expect(response.headers.get("access-control-allow-origin")).toBeNull();
    }
  });
});
