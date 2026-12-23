// How long a hook waits for `ragdown_context`: the whole HTTP request, against real `serve`
// processes with the bearer token on, one with the query log off and one with it on. The corpus
// questions are the prompts, each asked as a new session's first, so every call searches.
//
//   node scripts/bench/context-latency.ts                  # hash, then granite-small
//   node scripts/bench/context-latency.ts bge-small        # any other local embedder

import { type ChildProcess, spawn } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { type AddressInfo, createServer } from "node:net";
import { cpus, homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { connectLatest } from "@cubicecho/mcp-host/testing";
import { isRecord } from "../../src/shared/json.ts";
import { eventually } from "../../src/shared/testing.ts";
import { docs, questions, renderDoc } from "./gen.ts";
import { interleaved } from "./scale.ts";

/** Without arguments: the server's own overhead, then what a user of the default model waits. */
const DEFAULT_EMBEDDERS = ["hash", "granite-small"];
/** Timed calls per server. */
const ROUNDS = 500;
/** Untimed calls per server before them. */
const WARMUP_ROUNDS = 50;
/** How long a server may take to load its model, downloading it the first time, and index. */
const START_TIMEOUT_MS = 10 * 60_000;
const FOLDER = "runbooks";
const CLI = join(import.meta.dirname, "../../src/cli.ts");
const MODELS_DIR = join(homedir(), ".cache/ragdown-bench-models");
/** The hash embedder's cosines are below the hook's default gates, which would empty every block. */
const HASH_GATES = { RAGDOWN_HOOK_MIN_SCORE: "0.2", RAGDOWN_HOOK_MIN_RATIO: "0" };

interface Server {
  /** Calls `ragdown_context` once and returns the text of its answer. */
  context(prompt: string): Promise<string>;
  /** Ends the client and the process. */
  stop(): Promise<void>;
}

/** A port nothing listens on at the moment. */
async function freePort(): Promise<number> {
  const probe = createServer().listen(0, "127.0.0.1");
  await once(probe, "listening");
  const { port } = probe.address() as AddressInfo;
  probe.close();
  await once(probe, "close");
  return port;
}

/**
 * Whether a process has ended.
 *
 * @param child - The process.
 * @returns true once it exited by itself or a signal ended it.
 */
function hasExited(child: ChildProcess): boolean {
  return child.exitCode !== null || child.signalCode !== null;
}

/** Sends SIGTERM and waits for the process to end. */
async function stopProcess(server: ChildProcess): Promise<void> {
  if (hasExited(server)) {
    return;
  }
  const exited = once(server, "exit");
  server.kill("SIGTERM");
  await exited;
}

/**
 * Starts `serve` on its own copy of the corpus, waits until it is indexed, and connects a client.
 *
 * @param root - An empty directory for its documents and index.
 * @param embedder - What `RAGDOWN_EMBEDDER` is set to.
 * @param queryLog - Whether the query log is on.
 * @returns The running server.
 */
async function startServer(root: string, embedder: string, queryLog: boolean): Promise<Server> {
  const folder = join(root, "docs", FOLDER);
  await mkdir(folder, { recursive: true });
  await writeFile(join(folder, ".ragdown.json"), JSON.stringify({ mcp: true }));
  for (const doc of docs) {
    await writeFile(join(folder, `${doc.slug}.md`), renderDoc(doc, "md"));
  }

  const port = await freePort();
  const token = randomBytes(32).toString("hex");
  const child = spawn(process.execPath, [CLI, "serve"], {
    // Not the caller's whole environment: its RAGDOWN_* settings would change what is measured.
    env: {
      PATH: process.env.PATH,
      HOME: homedir(),
      PORT: String(port),
      RAGDOWN_TOKEN: token,
      RAGDOWN_DOCS_DIR: join(root, "docs"),
      RAGDOWN_DATA_DIR: join(root, "data"),
      RAGDOWN_MODELS: MODELS_DIR,
      RAGDOWN_EMBEDDER: embedder,
      RAGDOWN_QUERY_LOG: String(queryLog),
      ...(embedder === "hash" ? HASH_GATES : {}),
    },
    stdio: ["ignore", "ignore", "inherit"],
  });

  try {
    const url = `http://127.0.0.1:${port}`;
    await eventually(async () => {
      if (hasExited(child)) {
        const cause = child.signalCode ?? `code ${child.exitCode}`;
        throw new Error(`serve ended before it was ready (${cause}); its log is above`);
      }
      const response = await fetch(`${url}/api/status`).catch(() => undefined);
      const status: unknown = await response?.json();
      return isRecord(status) && status.files === docs.length && status.syncing === false;
    }, START_TIMEOUT_MS);

    const client = await connectLatest(
      { fetch: (request) => fetch(request) },
      { url: `${url}/mcp/${FOLDER}`, headers: { authorization: `Bearer ${token}` } },
    );
    return {
      async context(prompt) {
        const { content, isError } = await client.callTool({
          name: "ragdown_context",
          arguments: { prompt, session_id: randomUUID(), format: "claude-code" },
        });
        const [first] = content;
        const text = first?.type === "text" ? first.text : "";
        if (isError) {
          throw new Error(`ragdown_context failed: ${text}`);
        }
        return text;
      },
      async stop() {
        await client.close();
        await stopProcess(child);
      },
    };
  } catch (error) {
    await stopProcess(child);
    throw error;
  }
}

/** Times both servers with one embedder and prints a row for each. */
async function measure(embedder: string): Promise<void> {
  const root = await mkdtemp(join(tmpdir(), "ragdown-latency-"));
  const servers: Server[] = [];
  try {
    for (const queryLog of [false, true]) {
      servers.push(await startServer(join(root, `log-${queryLog}`), embedder, queryLog));
    }
    const { timings, outputs } = await interleaved(
      servers.map((server) => (i: number) => {
        const question = questions[i % questions.length];
        return server.context(question?.q ?? "");
      }),
      ROUNDS,
      WARMUP_ROUNDS,
    );
    for (const [i, queryLog] of ["off", "on"].entries()) {
      const answered = outputs[i]?.filter((text) => text !== "").length;
      const { n, p50, p95 } = timings[i] ?? {};
      console.log(
        [
          embedder.padEnd(16),
          queryLog.padEnd(9),
          String(n).padStart(5),
          String(answered).padStart(10),
          p50?.toFixed(2).padStart(10),
          p95?.toFixed(2).padStart(10),
        ].join(" "),
      );
    }
  } finally {
    await Promise.all(servers.map((server) => server.stop()));
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
}

const requested = process.argv.slice(2);
const embedders = requested.length > 0 ? requested : DEFAULT_EMBEDDERS;
console.log(`${cpus()[0]?.model}, ${cpus().length} threads, node ${process.version}`);
console.log("embedder         query log calls with block  median ms     p95 ms");
for (const embedder of embedders) {
  await measure(embedder);
}
