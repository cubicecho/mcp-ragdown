import { spawn } from "node:child_process";
import { once } from "node:events";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { freePort, tempSetup, untilListening } from "./helpers.ts";

const SERVER_DIR = join(import.meta.dirname, "../server");

const closers: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const close of closers.splice(0).reverse()) {
    await close();
  }
});

/**
 * Starts `node <args>` on a docs dir of its own, with only `env` configuring it.
 * `run` in cli.test.ts is its near copy: that one starts a CLI command with `SECURE_LOCAL_NET` on,
 * on the docs dir it is given, where this one starts any entry with no auth set.
 */
async function start(args: string[], env: Record<string, string>) {
  const t = await tempSetup();
  closers.push(t.cleanup);
  const child = spawn(process.execPath, args, {
    env: {
      PATH: process.env.PATH,
      TMPDIR: process.env.TMPDIR,
      RAGDOWN_DOCS_DIR: t.docsDir,
      RAGDOWN_DATA_DIR: join(t.root, "data"),
      RAGDOWN_EMBEDDER: "hash",
      ...env,
    },
    stdio: ["ignore", "ignore", "pipe"],
  });
  const log: string[] = [];
  child.stderr.setEncoding("utf8").on("data", (chunk: string) => log.push(chunk));
  const exited = once(child, "exit");
  closers.push(async () => {
    child.kill("SIGKILL");
    await exited;
  });
  return { child, exited, log: () => log.join("") };
}

describe("serve", () => {
  it.each([
    { entry: "index.ts", args: [join(SERVER_DIR, "index.ts")] },
    { entry: "cli.ts serve", args: [join(SERVER_DIR, "cli.ts"), "serve"] },
  ])("starts from $entry, answers, and exits cleanly on SIGTERM", async ({ args }) => {
    const port = await freePort();
    const server = await start(args, { PORT: String(port), RAGDOWN_TOKEN: "secret" });
    await untilListening(server.child, server.log, port, 15_000);
    expect((await fetch(`http://127.0.0.1:${port}/healthz`)).status).toBe(200);

    server.child.kill("SIGTERM");

    expect(await server.exited).toEqual([0, null]);
  });

  it("refuses to start with no token", async () => {
    const server = await start([join(SERVER_DIR, "index.ts")], {});

    expect(await server.exited).toEqual([1, null]);
    expect(server.log()).toContain("RAGDOWN_TOKEN");
  });
});
