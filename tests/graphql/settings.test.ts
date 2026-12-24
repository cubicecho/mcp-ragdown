import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { ErrorCode } from "@cubicecho/server-kit/graphql";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { loadConfig } from "../../server/core/config.ts";
import { applySettings } from "../../server/core/server-settings.ts";
import { findSavedSettings } from "../../server/db/settings-store.ts";
import type { AppDeps } from "../../server/serving/app.ts";
import { Ragdown } from "../../server/serving/engine.ts";
import { askGraphQL, codeOf } from "../ask-graphql.ts";
import { eventually, type TestDatabase, tempSetup, testDatabase } from "../helpers.ts";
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

const SETTINGS = `
  embedder watch rootMcp textLimit maxPerDocument followLinks queryLog lanAdvertise publicUrl
  hook { topK minScore minRatio maxChars unrelatedScore }
  saved {
    embedder watch rootMcp textLimit maxPerDocument followLinks queryLog lanAdvertise publicUrl
    hook { topK minScore minRatio maxChars }
  }
  env {
    embedder watch rootMcp textLimit maxPerDocument followLinks queryLog lanAdvertise publicUrl
    hook { topK minScore minRatio maxChars }
  }
  embedders { name minScore unrelatedScore }
`;
const READ = `{ effectiveServerSettings { ${SETTINGS} } }`;
const SAVE = `mutation ($changes: ServerSettingsChanges!) {
  saveServerSettings(changes: $changes) { ${SETTINGS} }
}`;

/** The saved layer when nothing is in it. */
const NOTHING_SAVED = {
  embedder: null,
  watch: null,
  rootMcp: null,
  textLimit: null,
  maxPerDocument: null,
  followLinks: null,
  queryLog: null,
  lanAdvertise: null,
  publicUrl: null,
  hook: { topK: null, minScore: null, minRatio: null, maxChars: null },
};

/** The real app over an engine with one document, behind a token. */
async function serve(env: Record<string, string> = {}, options: Partial<AppDeps> = {}) {
  const t = await tempSetup({ RAGDOWN_TOKEN: TOKEN, ...env }, "folders");
  closers.push(t.cleanup);
  await t.write("ops/backups.md", "# Backups\n\nRun pg_restore twice.");
  const rag = await Ragdown.start(t.config);
  closers.push(() => rag.close());
  await rag.sync(false);
  const app = await serveApp({
    ready: Promise.resolve(rag),
    config: t.config,
    database,
    ...options,
  });
  closers.push(app.close);
  return {
    ...t,
    url: app.url,
    save: (changes: unknown, token = TOKEN) =>
      askGraphQL(app.url, SAVE, { variables: { changes }, token }),
    read: async () =>
      (await askGraphQL(app.url, READ, { token: TOKEN })).data.effectiveServerSettings,
  };
}

/**
 * An embedding endpoint whose vectors are not the hash embedder's size, so no index is reused.
 *
 * @param onRequest - Awaited before each answer.
 * @returns Its URL.
 */
async function embeddingEndpoint(onRequest: () => Promise<void> = async () => undefined) {
  const endpoint = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) {
      chunks.push(chunk);
    }
    const { input } = JSON.parse(Buffer.concat(chunks).toString()) as { input: string[] };
    await onRequest();
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ data: input.map((_, index) => ({ index, embedding: [1, 0.5, 1] })) }));
  });
  await new Promise<void>((done) => endpoint.listen(0, "127.0.0.1", done));
  closers.push(() => new Promise<void>((done) => endpoint.close(() => done())));
  return `http://127.0.0.1:${(endpoint.address() as AddressInfo).port}/v1`;
}

describe("effectiveServerSettings", () => {
  it("needs the token", async () => {
    const t = await serve();
    expect(codeOf(await askGraphQL(t.url, READ))).toBe(ErrorCode.Unauthenticated);
  });

  it("says what is in effect, what is saved and what the environment says", async () => {
    const t = await serve({
      RAGDOWN_TEXT_LIMIT: "900",
      RAGDOWN_LAN_ADVERTISE: "true",
      RAGDOWN_EMBEDDING_API_KEY: "sk-hidden",
    });
    const settings = await t.read();
    expect(settings).toMatchObject({
      embedder: "hash",
      textLimit: 900,
      lanAdvertise: true,
      publicUrl: null,
      hook: { topK: 4, minScore: 0.2, unrelatedScore: null },
      saved: NOTHING_SAVED,
      env: { embedder: "hash", textLimit: 900, hook: { minScore: 0.2 } },
    });
    expect(settings.embedders).toContainEqual({
      name: "granite-small",
      minScore: expect.any(Number),
      unrelatedScore: expect.any(Number),
    });
    expect(settings.embedders).toContainEqual({
      name: "hash",
      minScore: null,
      unrelatedScore: null,
    });
    expect(JSON.stringify(settings)).not.toMatch(/s3cret|sk-hidden/);
  });
});

describe("saveServerSettings", () => {
  it("applies a change at once, and gives a value back to its variable", async () => {
    const t = await serve({ RAGDOWN_WATCH: "true" });

    const saved = await t.save({
      watch: false,
      textLimit: 500,
      maxPerDocument: 2,
      hook: { topK: 2, minScore: 0.5 },
    });
    expect(saved.errors).toBeUndefined();
    expect(saved.data.saveServerSettings).toMatchObject({
      watch: false,
      textLimit: 500,
      maxPerDocument: 2,
      hook: { topK: 2, minScore: 0.5, minRatio: 0, maxChars: 6000 },
      saved: {
        ...NOTHING_SAVED,
        watch: false,
        textLimit: 500,
        maxPerDocument: 2,
        hook: { ...NOTHING_SAVED.hook, topK: 2, minScore: 0.5 },
      },
      // What the variables said is still there to go back to.
      env: { watch: true, textLimit: 2000, maxPerDocument: 0, hook: { topK: 4, minScore: 0.2 } },
    });
    expect(await findSavedSettings(database.client)).toEqual({
      watch: false,
      text_limit: 500,
      max_per_document: 2,
      hook: { top_k: 2, min_score: 0.5 },
    });
    // The running config is what the tools read.
    expect(t.config).toMatchObject({ textLimit: 500, maxPerDocument: 2, hook: { topK: 2 } });

    // A later change keeps what it does not name, and a null gives the value back.
    await t.save({ hook: { topK: null, maxChars: 100 }, watch: null, maxPerDocument: null });
    expect(await t.read()).toMatchObject({
      watch: true,
      hook: { topK: 4, minScore: 0.5, maxChars: 100 },
      saved: { watch: null, textLimit: 500, hook: { topK: null, minScore: 0.5, maxChars: 100 } },
    });
    // A start reads the row back over the same environment.
    const restarted = loadConfig(
      { RAGDOWN_DOCS_DIR: t.docsDir, RAGDOWN_EMBEDDER: "hash", RAGDOWN_HOOK_MIN_SCORE: "0.2" },
      "folders",
    );
    applySettings(restarted, (await findSavedSettings(database.client)) ?? {});
    expect(restarted).toMatchObject({ textLimit: 500, hook: { minScore: 0.5, maxChars: 100 } });

    // Nothing left to save: the row stays, so a settings file from before is not imported again.
    await t.save({ textLimit: null, hook: { minScore: null, maxChars: null } });
    expect(await findSavedSettings(database.client)).toEqual({});
    expect(await t.read()).toMatchObject({ textLimit: 2000, saved: NOTHING_SAVED });
  });

  it("saves every setting under its stored key", async () => {
    const t = await serve();
    const { errors } = await t.save({
      embedder: "hash",
      watch: false,
      rootMcp: true,
      textLimit: 801,
      maxPerDocument: 2,
      followLinks: 3,
      queryLog: true,
      lanAdvertise: false,
      publicUrl: "https://docs.example.org",
      hook: { topK: 5, minScore: 0.4, minRatio: 0.6, maxChars: 802 },
    });
    expect(errors).toBeUndefined();
    expect(await findSavedSettings(database.client)).toEqual({
      embedder: "hash",
      watch: false,
      root_mcp: true,
      text_limit: 801,
      max_per_document: 2,
      follow_links: 3,
      query_log: true,
      lan_advertise: false,
      public_url: "https://docs.example.org",
      hook: { top_k: 5, min_score: 0.4, min_ratio: 0.6, max_chars: 802 },
    });
  });

  it("refuses a caller without the token", async () => {
    const t = await serve();
    expect(codeOf(await t.save({ watch: true }, "wrong"))).toBe(ErrorCode.Unauthenticated);
    expect(await findSavedSettings(database.client)).toBeUndefined();
  });

  it.each([
    { changes: { textLimit: -1 }, field: "textLimit" },
    { changes: { maxPerDocument: 1.5 }, field: "maxPerDocument" },
    { changes: { followLinks: -1 }, field: "followLinks" },
    { changes: { hook: { topK: 1.5 } }, field: "topK" },
    { changes: { hook: { minRatio: 2 } }, field: "minRatio" },
    { changes: { hook: { maxChars: -1 } }, field: "maxChars" },
    { changes: { hook: null }, field: "hook" },
    { changes: { embedder: "" }, field: "embedder" },
    { changes: { embedder: "no-such-model" }, field: "embedder" },
    { changes: { publicUrl: "ragdown.lan" }, field: "publicUrl" },
    { changes: { publicUrl: "ftp://ragdown.lan" }, field: "publicUrl" },
    { changes: { publicUrl: "http://ragdown.lan/?x=1" }, field: "publicUrl" },
  ])("refuses $changes by the name $field, and changes nothing", async ({ changes, field }) => {
    let applied = 0;
    const t = await serve(
      {},
      {
        onEndpointsChange: () => {
          applied += 1;
        },
      },
    );
    const answer = await t.save({ rootMcp: true, ...changes });
    expect(codeOf(answer)).toBe(ErrorCode.BadUserInput);
    expect(answer.errors?.[0]?.message).toMatch(new RegExp(`^${field} must be `));
    expect(await findSavedSettings(database.client)).toBeUndefined();
    expect(t.config).toMatchObject({ embedder: "hash", rootMcp: false, saved: {} });
    expect(applied).toBe(0);
  });

  it.each([
    { changes: { watch: "no" }, what: "a value of another type" },
    { changes: { noSuchSetting: 1 }, what: "a setting there is not" },
    { changes: undefined, what: "no changes at all" },
  ])("refuses $what", async ({ changes }) => {
    const t = await serve();
    expect(codeOf(await t.save(changes))).toBe(ErrorCode.BadUserInput);
    expect(await findSavedSettings(database.client)).toBeUndefined();
  });

  it("refuses every change on a read-only server", async () => {
    const t = await serve({ RAGDOWN_READ_ONLY: "true" });
    expect(codeOf(await t.save({ textLimit: 500 }))).toBe(ErrorCode.Forbidden);
    expect(await findSavedSettings(database.client)).toBeUndefined();
  });

  it("masks why the database did not take a change, and changes nothing", async () => {
    const t = await serve();
    const insert = vi.spyOn(database.client, "insert").mockImplementation(() => {
      throw new Error("db.internal is down");
    });
    closers.push(async () => insert.mockRestore());

    const refused = await t.save({ textLimit: 500 });

    expect(codeOf(refused)).toBe(ErrorCode.Internal);
    expect(JSON.stringify(refused)).not.toContain("db.internal");
    expect(t.config).toMatchObject({ textLimit: 2000, saved: {} });
  });

  it("tells the server when a change is applied, and an empty address gives the variable back", async () => {
    let applied = 0;
    const t = await serve(
      { RAGDOWN_PUBLIC_URL: "http://nas.local:8080" },
      {
        onEndpointsChange: () => {
          applied += 1;
        },
      },
    );
    const { data } = await t.save({
      lanAdvertise: true,
      publicUrl: "https://docs.example.org/ragdown/",
    });
    expect(data.saveServerSettings).toMatchObject({
      lanAdvertise: true,
      publicUrl: "https://docs.example.org/ragdown",
      env: { lanAdvertise: false, publicUrl: "http://nas.local:8080" },
    });
    expect(applied).toBe(1);

    await t.save({ lanAdvertise: null, publicUrl: "" });
    expect(t.config).toMatchObject({
      lanAdvertise: false,
      publicUrl: "http://nas.local:8080",
      saved: {},
    });
    expect(applied).toBe(2);
  });

  it("changes the embedder in place and rebuilds the index with it", async () => {
    const t = await serve({ RAGDOWN_EMBEDDING_URL: await embeddingEndpoint() });
    const index = async () =>
      (await askGraphQL(t.url, "{ status { index { embedder chunks } } }")).data.status.index;

    const { data } = await t.save({ embedder: "openai:fake" });
    expect(data.saveServerSettings).toMatchObject({
      embedder: "openai:fake",
      saved: { embedder: "openai:fake" },
    });
    expect(await index()).toMatchObject({ embedder: "openai:fake@3" });
    // The rebuild runs behind the answer; the document is found again once it is done.
    await eventually(async () => (await index()).chunks === 1);
    const search = `{ searchDocuments(folder: "ops", query: "restore") { path } }`;
    const found = await askGraphQL(t.url, search, { token: TOKEN });
    expect(found.data.searchDocuments).toEqual([{ path: "ops/backups.md" }]);

    // Back to what the environment says, with the index rebuilt once more.
    const back = await t.save({ embedder: null });
    expect(back.data.saveServerSettings).toMatchObject({
      embedder: "hash",
      saved: { embedder: null },
    });
    expect(await index()).toMatchObject({ embedder: "hash-384" });
    await eventually(async () => (await index()).chunks === 1);
  });

  it("makes one change at a time, so neither is lost", async () => {
    let load = (): void => undefined;
    const loading = new Promise<void>((done) => {
      load = done;
    });
    let isAsked = false;
    const url = await embeddingEndpoint(async () => {
      isAsked = true;
      await loading;
    });
    const t = await serve({ RAGDOWN_EMBEDDING_URL: url });

    const slow = t.save({ embedder: "openai:fake" });
    await eventually(async () => isAsked);
    const quick = t.save({ textLimit: 500 });
    load();
    await Promise.all([slow, quick]);

    expect(await findSavedSettings(database.client)).toEqual({
      embedder: "openai:fake",
      text_limit: 500,
    });
  });

  it("refuses a new embedder in a process that only reads the index", async () => {
    const primary = await serve();
    const reader = await Ragdown.start(primary.config);
    closers.push(() => reader.close());
    const app = await serveApp({
      ready: Promise.resolve(reader),
      config: primary.config,
      database,
    });
    closers.push(app.close);
    const answer = await askGraphQL(app.url, SAVE, {
      variables: { changes: { embedder: "openai:fake" } },
      token: TOKEN,
    });
    expect(codeOf(answer)).toBe(ErrorCode.Conflict);
    expect(await findSavedSettings(database.client)).toBeUndefined();
  });
});
