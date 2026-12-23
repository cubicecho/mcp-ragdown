// Should ranking favour recently changed documents (#54)? Two corpora, the real `Store` and the
// shipped embedder:
//   stale  — the corpus plus an older copy of every other document under `archive/`, its numbers
//            changed and no `supersedes` in either: the case `supersedes` covers only when someone
//            writes it. Measures which of the two gold sections a search reaches first.
//   base   — the corpus alone, its documents changed at random over two years: what a boost costs
//            the questions that have nothing to do with age (recall@1 and @5).
// The boost is added where it would ship, to the RRF score of a query that names nothing, as
// `strength * 0.5^(age / halfLife) / (rrfK + 1)` (`recencyShare` at the shipped half-life); the
// alias boost is the same share at strength 1.
// The full fused pool is fetched (`limit` past the corpus size) and re-sorted, which is what the
// boost inside `Store.search` would return.
import { mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { chunkMarkdown, embeddingText } from "../../server/documents/chunk.ts";
import { createEmbedder } from "../../server/indexing/embedder.ts";
import { namesSomething } from "../../server/indexing/identifiers.ts";
import { type FileUpdate, type Hit, recencyShare, Store } from "../../server/indexing/store.ts";
import { defaults } from "../../server/shared/defaults.ts";
import { docs, headingPath, questions, renderDoc } from "./gen.ts";

const here = import.meta.dirname;
const DAY_MS = 86_400_000;
const NOW = Date.parse("2026-12-01");
const TOP_K = 5;
/** Past the chunk count of either corpus, so `search` returns its whole fused pool. */
const WHOLE_POOL = 1000;
const STRENGTHS = [0, 0.02, 0.05, 0.1, 0.25, 0.5, 1, 2];
const HALF_LIVES_DAYS = [30, 180];

let seed = 42;
const rnd = () => {
  seed = (seed * 1103515245 + 12345) % 2147483648;
  return seed / 2147483648;
};
const daysAgo = (lo: number, hi: number) => NOW - (lo + rnd() * (hi - lo)) * DAY_MS;

const embedder = await createEmbedder({
  embedder: "granite-small",
  modelsDir: join(process.env.HOME ?? "", ".cache/ragdown-bench-models"),
  threads: 0,
} as never);

async function update(path: string, markdown: string, mtimeMs: number): Promise<FileUpdate> {
  const chunks = chunkMarkdown(markdown, path);
  const vectors = await embedder.embed(chunks.map(embeddingText), "document");
  return { path, hash: path, mtimeMs, size: 0, chunks, vectors, supersedes: [] };
}

/** The document with every number in it changed, as an older version of the same facts. */
const staled = (markdown: string) =>
  markdown.replace(/\d+/g, (n) => String((Number(n) + 3) % 10 ** n.length).padStart(n.length, "0"));

async function storeOf(name: string, updates: FileUpdate[]): Promise<Store> {
  const store = await Store.open(mkdtempSync(join(here, `.recency-${name}-`)), embedder, true);
  await store.apply(updates, []);
  await store.compact();
  return store;
}

const paired = new Set(docs.filter((_, i) => i % 2 === 0).map((d) => d.slug));
const stale = await storeOf("stale", [
  ...(await Promise.all(
    docs.map((d) =>
      update(d.slug, renderDoc(d, "md"), paired.has(d.slug) ? daysAgo(0, 60) : daysAgo(0, 720)),
    ),
  )),
  ...(await Promise.all(
    docs
      .filter((d) => paired.has(d.slug))
      .map((d) => update(`archive/${d.slug}`, staled(renderDoc(d, "md")), daysAgo(180, 540))),
  )),
]);
const base = await storeOf(
  "base",
  await Promise.all(docs.map((d) => update(d.slug, renderDoc(d, "md"), daysAgo(0, 720)))),
);

const asked = questions.filter((q) => q.section);
/** Each question's whole fused pool, once per store; the boost re-sorts it. */
const pools = async (store: Store, qs: typeof asked) =>
  new Map(
    await Promise.all(qs.map(async (q) => [q.id, await store.search(q.q, WHOLE_POOL)] as const)),
  );
const stalePools = await pools(
  stale,
  asked.filter((q) => paired.has(q.doc)),
);
const basePools = await pools(base, asked);

/** The share `Store.search` adds, for any half-life; at the shipped one it must be `recencyShare`. */
const share = (mtimeMs: number, strength: number, halfLifeDays: number) =>
  (strength * 0.5 ** (Math.max(0, NOW - mtimeMs) / DAY_MS / halfLifeDays)) / (defaults.rrfK + 1);
const probe = NOW - 77 * DAY_MS;
if (
  Math.abs(
    share(probe, 0.3, defaults.recencyHalfLifeDays) -
      recencyShare(probe, { boost: 0.3, nowMs: NOW }),
  ) > 1e-12
) {
  throw new Error("the bench's boost no longer matches recencyShare");
}

function boosted(hits: Hit[], query: string, strength: number, halfLifeDays: number): Hit[] {
  if (strength === 0 || namesSomething(query)) {
    return hits;
  }
  return hits
    .map((hit) => ({ ...hit, score: hit.score + share(hit.mtimeMs, strength, halfLifeDays) }))
    .sort((a, b) => b.score - a.score);
}

const rows: Record<string, number | string>[] = [];
for (const halfLife of HALF_LIVES_DAYS) {
  for (const strength of STRENGTHS) {
    if (strength === 0 && halfLife !== HALF_LIVES_DAYS[0]) {
      continue;
    }
    let current = 0;
    let older = 0;
    for (const q of asked.filter((q) => paired.has(q.doc))) {
      const doc = docs.find((d) => d.slug === q.doc);
      const gold = doc && `${doc.title} › ${headingPath(doc, q.section ?? "")}`;
      const top = boosted(stalePools.get(q.id) ?? [], q.q, strength, halfLife).slice(0, TOP_K);
      const first = top.find(
        (hit) => hit.heading === gold && (hit.path === q.doc || hit.path === `archive/${q.doc}`),
      );
      if (first?.path === q.doc) {
        current++;
      } else if (first) {
        older++;
      }
    }
    const pairs = asked.filter((q) => paired.has(q.doc)).length;
    const recallAt = (k: number) =>
      asked.filter((q) => {
        const doc = docs.find((d) => d.slug === q.doc);
        const gold = doc && `${doc.title} › ${headingPath(doc, q.section ?? "")}`;
        return boosted(basePools.get(q.id) ?? [], q.q, strength, halfLife)
          .slice(0, k)
          .some((hit) => hit.path === q.doc && hit.heading === gold);
      }).length / asked.length;
    rows.push({
      strength,
      halfLife: strength === 0 ? "-" : halfLife,
      currentFirst: current / pairs,
      staleFirst: older / pairs,
      neither: (pairs - current - older) / pairs,
      recall1: recallAt(1),
      recall5: recallAt(TOP_K),
    });
  }
}

const pct = (x: number | string) => (typeof x === "number" ? `${(100 * x).toFixed(1)}` : x);
console.log(
  `stale pairs: ${asked.filter((q) => paired.has(q.doc)).length} questions; base: ${asked.length} questions; top ${TOP_K}`,
);
console.log("strength  half-life  current-first  stale-first  neither  recall@1  recall@5");
for (const r of rows) {
  console.log(
    [
      String(r.strength).padStart(8),
      String(r.halfLife).padStart(9),
      pct(r.currentFirst as number).padStart(13),
      pct(r.staleFirst as number).padStart(11),
      pct(r.neither as number).padStart(7),
      pct(r.recall1 as number).padStart(8),
      pct(r.recall5 as number).padStart(8),
    ].join("  "),
  );
}
writeFileSync(join(here, "recency.json"), JSON.stringify(rows, null, 2));
