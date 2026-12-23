import { rm, utimes } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { HashEmbedder } from "../../server/indexing/embedder.ts";
import { Indexer, narrowReport } from "../../server/indexing/indexer.ts";
import { Store } from "../../server/indexing/store.ts";
import { eventually, tempSetup } from "../helpers.ts";

let cleanup: (() => Promise<void>) | undefined;
afterEach(async () => {
  await cleanup?.();
  cleanup = undefined;
});

async function setup() {
  const t = await tempSetup();
  cleanup = t.cleanup;
  const embedder = new HashEmbedder();
  const store = await Store.open(t.config.dataDir, embedder, true);
  const indexer = new Indexer(t.docsDir, store, embedder);
  return { ...t, embedder, store, indexer };
}

describe("Indexer", () => {
  it("adds, updates and removes files incrementally", async () => {
    const t = await setup();
    await t.write("a.md", "# Alpha\n\nPostgres replication lag.");
    await t.write("sub/b.md", "# Beta\n\nRedis eviction policy.");
    await t.write(".git/c.md", "hidden");
    await t.write("node_modules/pkg/d.md", "vendored");

    expect(await t.indexer.sync()).toMatchObject({ added: 2, updated: 0, removed: 0, chunks: 2 });
    expect([...(await t.store.files()).keys()].sort()).toEqual(["a.md", "sub/b.md"]);

    expect(await t.indexer.sync()).toMatchObject({
      added: 0,
      updated: 0,
      removed: 0,
      unchanged: 2,
    });

    // A touched but unchanged file is read and hashed, not re-embedded.
    const later = new Date(Date.now() + 5000);
    await utimes(join(t.docsDir, "a.md"), later, later);
    expect(await t.indexer.sync()).toMatchObject({ updated: 0, unchanged: 2 });

    await t.write("a.md", "# Alpha\n\nPostgres replication lag.\n\n## More\n\nVacuum settings.");
    await rm(join(t.docsDir, "sub/b.md"));
    expect(await t.indexer.sync()).toMatchObject({ added: 0, updated: 1, removed: 1, chunks: 2 });
    expect(await t.store.count()).toBe(2);
  });

  it("narrows a sync's report to some folders, and rebuilds only theirs", async () => {
    const t = await setup();
    await t.write("a/one.md", "# One\n\nPostgres.");
    await t.write("a/two.md", "# Two\n\nRedis.\n\n## More\n\nEviction.");
    await t.write("ab/three.md", "# Three\n\nKafka.");
    await t.write("b/four.md", "# Four\n\nNginx.");
    const first = await t.indexer.sync();
    expect(narrowReport(first)).toEqual({
      added: 4,
      updated: 0,
      removed: 0,
      unchanged: 0,
      chunks: 5,
      ms: first.ms,
    });
    // `a/` is a folder, not a string prefix: `ab/` is not in it.
    expect(narrowReport(first, ["a/"])).toMatchObject({ added: 2, chunks: 3 });
    expect(narrowReport(first, ["a/", "b/"])).toMatchObject({ added: 3, chunks: 4 });
    expect(narrowReport(first, [])).toMatchObject({ added: 0, unchanged: 0, chunks: 0 });

    await rm(join(t.docsDir, "b/four.md"));
    const second = await t.indexer.sync();
    expect(narrowReport(second, ["b/"])).toMatchObject({ removed: 1, unchanged: 0 });
    expect(narrowReport(second, ["a/"])).toMatchObject({ removed: 0, unchanged: 2 });

    const rebuilt = await t.indexer.rebuild(["a/"]);
    expect(narrowReport(rebuilt)).toMatchObject({ added: 2, unchanged: 1, chunks: 3 });
    expect(t.indexer.lastSync?.files.get("ab/three.md")).toEqual({
      change: "unchanged",
      chunks: 0,
    });
    expect(await t.store.count()).toBe(4);
  });

  it("finds chunks by keyword and by vector, and filters by path prefix", async () => {
    const t = await setup();
    await t.write("ops/db.md", "# Database\n\nPostgres replication lag is monitored.");
    await t.write("ops/cache.md", "# Cache\n\nRedis eviction policy is allkeys-lru.");
    await t.write("dev/style.md", "# Style\n\nUse double quotes. Postgres names are snake_case.");
    await t.indexer.sync();

    const hits = await t.store.search("redis eviction", 3);
    expect(hits[0]).toMatchObject({ path: "ops/cache.md", heading: "Cache", lineStart: 3 });
    expect(hits[0]?.sources).toEqual(["dense", "lexical"]);
    expect(hits[0]?.similarity).toBeGreaterThan(0.3);

    const scoped = await t.store.search("postgres", 5, { pathPrefixes: ["dev/"] });
    expect(scoped.map((h) => h.path)).toEqual(["dev/style.md"]);
    expect(await t.store.search("postgres", 5, { pathPrefixes: ["it's/"] })).toEqual([]);
    const either = await t.store.search("postgres", 5, { pathPrefixes: ["dev/", "ops/db"] });
    expect(either.map((h) => h.path).sort()).toEqual(["dev/style.md", "ops/db.md"]);
    expect(await t.store.search("postgres", 5, { pathPrefixes: [] })).toEqual([]);
  });

  it("shares one follow-up sync between callers that arrive mid-sync", async () => {
    const t = await setup();
    await t.write("a.md", "one");
    const first = t.indexer.sync();
    const second = t.indexer.sync();
    const third = t.indexer.sync();
    expect(second).toBe(third);
    expect((await first).added).toBe(1);
    expect((await second).unchanged).toBe(1);
  });

  it("picks up changes through the watcher", async () => {
    const t = await setup();
    await t.indexer.sync();
    t.indexer.watch();
    try {
      await t.write("new.md", "# New\n\nKubernetes ingress notes.");
      await eventually(async () => (await t.store.files()).has("new.md"));
    } finally {
      t.indexer.close();
    }
  });

  it("matches a chunk lexically on words only its heading has", async () => {
    const t = await setup();
    // The table names no service and repeats no heading word: only the breadcrumb says what it is.
    await t.write(
      "kestrel.md",
      "# Kestrel Ingest\n\n## Configuration\n\n| Setting | Staging | Production |\n|---|---|---|\n| Replicas | 2 | 12 |\n",
    );
    await t.write(
      "other.md",
      "# Osprey Gateway\n\n## Configuration\n\n| Setting | Value |\n|---|---|\n| Replicas | 3 |\n",
    );
    await t.indexer.sync();

    const [hit] = await t.store.search("Kestrel Ingest configuration replicas", 5);
    expect(hit?.path).toBe("kestrel.md");
    expect(hit?.sources).toContain("lexical");
  });

  it("rebuilds the index when the embedder changes", async () => {
    const t = await setup();
    await t.write("a.md", "text");
    await t.indexer.sync();
    const other = {
      name: "other",
      dim: 8,
      embed: async (texts: string[]) => texts.map(() => new Float32Array(8)),
    };

    await expect(Store.open(t.config.dataDir, other, false)).rejects.toThrow(/needs a rebuild/);
    const reopened = await Store.open(t.config.dataDir, other, true);
    expect(reopened.rebuiltBecause).toMatch(/embedder changed from hash-384 to other/);
    expect(await reopened.count()).toBe(0);
  });
});
