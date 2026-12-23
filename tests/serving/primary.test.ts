import { mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { connect, type Server } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { claimSocket, type Handler, request } from "../../server/serving/primary.ts";

const OWNER_ONLY = 0o600;
const PERMISSION_BITS = 0o777;
const TIMEOUT_MS = 2000;
const SHORT_TIMEOUT_MS = 50;

const closers: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const close of closers.splice(0).reverse()) {
    await close();
  }
});

/**
 * A fresh socket path in a temp dir that is removed after the test.
 *
 * @returns the socket's path.
 */
async function socketPath(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "ragdown-primary-"));
  closers.push(() => rm(dir, { recursive: true, force: true }));
  return join(dir, "primary.sock");
}

/**
 * Close a server, resolving once it has stopped listening.
 *
 * @param server - the server to close.
 * @returns a promise that settles when the server is closed.
 */
function closeServer(server: Server): Promise<void> {
  return new Promise((done) => server.close(() => done()));
}

/**
 * Claim `path` with `handler`, closing the server after the test.
 *
 * @param path - the socket path.
 * @param handler - what the primary does with a request.
 * @returns the server, or undefined when a live primary already holds the path.
 */
async function claim(path: string, handler: Handler): Promise<Server | undefined> {
  const server = await claimSocket(path, handler);
  if (server) {
    closers.push(() => closeServer(server));
  }
  return server;
}

/**
 * Write one raw line to the socket and read the whole reply.
 *
 * @param path - the socket path.
 * @param line - the text sent, without its newline.
 * @returns the reply as it came back.
 */
function rawExchange(path: string, line: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const socket = connect(path);
    let reply = "";
    socket.setEncoding("utf8");
    socket.on("connect", () => socket.write(`${line}\n`));
    socket.on("data", (data) => {
      reply += data;
    });
    socket.on("end", () => resolve(reply));
    socket.on("error", reject);
  });
}

const echo: Handler = async (req) => ({ echoed: req.value });

describe("claimSocket", () => {
  it("claims a free path", async () => {
    const path = await socketPath();

    const server = await claim(path, echo);

    expect(server?.listening).toBe(true);
  });

  it("makes the socket readable by its owner only", async () => {
    const path = await socketPath();

    await claim(path, echo);

    expect((await stat(path)).mode & PERMISSION_BITS).toBe(OWNER_ONLY);
  });

  it("returns undefined while a live primary holds the path", async () => {
    const path = await socketPath();
    await claim(path, echo);

    const second = await claim(path, echo);

    expect(second).toBeUndefined();
  });

  it("takes over a stale path nothing listens on", async () => {
    const path = await socketPath();
    await writeFile(path, "left behind by a crashed primary");

    const server = await claim(path, echo);

    expect(server?.listening).toBe(true);
  });
});

describe("request", () => {
  it("resolves with the handler's result", async () => {
    const path = await socketPath();
    await claim(path, echo);

    const result = await request(path, { value: 42 }, TIMEOUT_MS);

    expect(result).toEqual({ echoed: 42 });
  });

  it("rejects with the handler's error message", async () => {
    const path = await socketPath();
    await claim(path, async () => {
      throw new Error("the index is busy");
    });

    const reply = request(path, {}, TIMEOUT_MS);

    await expect(reply).rejects.toThrow("the index is busy");
  });

  it("rejects when no primary is listening", async () => {
    const path = await socketPath();

    const reply = request(path, {}, TIMEOUT_MS);

    await expect(reply).rejects.toThrow("no primary is listening");
  });

  it("rejects when the primary does not answer in time", async () => {
    const path = await socketPath();
    await claim(path, () => new Promise(() => undefined));

    const reply = request(path, {}, SHORT_TIMEOUT_MS);

    await expect(reply).rejects.toThrow("did not answer");
  });
});

describe("the primary's protocol", () => {
  it("answers a line that is JSON but not an object with ok false", async () => {
    const path = await socketPath();
    await claim(path, echo);

    const reply = await rawExchange(path, "[1, 2]");

    expect(JSON.parse(reply)).toMatchObject({ ok: false });
  });

  it("answers a line that is not JSON with ok false", async () => {
    const path = await socketPath();
    await claim(path, echo);

    const reply = await rawExchange(path, "not json");

    expect(JSON.parse(reply)).toMatchObject({ ok: false });
  });
});
