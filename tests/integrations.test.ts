// The client integrations under `integrations/`: the Claude Code plugin's manifests checked against the tools a real
// endpoint lists and the README's hook JSON, and the OpenCode plugin driven against a real `serve`.
import { readFile } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { Ragdown } from "../server/serving/engine.ts";
import { createHttpServer } from "../server/serving/http.ts";
import { type TestDatabase, tempSetup, testDatabase } from "./helpers.ts";

const repo = join(import.meta.dirname, "..");
const pluginDir = join(repo, "integrations/claude-code/ragdown");
const readJson = async (path: string) => JSON.parse(await readFile(join(repo, path), "utf8"));

type HookEntry = {
  matcher?: string;
  hooks: { type: string; server: string; tool: string; input: Record<string, unknown> }[];
};
type Hooks = { hooks: Record<string, HookEntry[]> };

let database: TestDatabase;
beforeAll(async () => {
  database = await testDatabase();
});
afterAll(() => database.close());

const closers: (() => Promise<void>)[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const close of closers.splice(0).reverse()) {
    await close();
  }
  await database.empty();
});

/** `serve` over one folder, `ops`, with MCP on and a document about restoring backups. */
async function serve(env: Record<string, string> = {}) {
  const t = await tempSetup({ SECURE_LOCAL_NET: "true", ...env }, "folders");
  closers.push(t.cleanup);
  await t.write("ops/.ragdown.json", JSON.stringify({ mcp: true }));
  await t.write("ops/backups.md", "# Backups\n\n## Restore\n\nRun pg_restore twice on postgres.");
  const rag = await Ragdown.start(t.config);
  closers.push(() => rag.close());
  await rag.sync(false);
  const server = createHttpServer(Promise.resolve(rag), t.config, database);
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  closers.push(() => new Promise((done) => server.close(() => done())));
  closers.push(() => server.closeMcp());
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp/ops`;
}

/** The tools an endpoint lists, with their input schemas, over plain JSON-RPC. */
async function listTools(url: string) {
  const headers = {
    "content-type": "application/json",
    accept: "application/json, text/event-stream",
    "mcp-protocol-version": "2025-06-18",
  };
  const post = async (body: Record<string, unknown>, extra: Record<string, string> = {}) =>
    fetch(url, { method: "POST", headers: { ...headers, ...extra }, body: JSON.stringify(body) });
  const init = await post({
    jsonrpc: "2.0",
    id: 1,
    method: "initialize",
    params: {
      protocolVersion: "2025-06-18",
      capabilities: {},
      clientInfo: { name: "t", version: "1" },
    },
  });
  const session = init.headers.get("mcp-session-id");
  await init.text();
  const extra: Record<string, string> = session ? { "mcp-session-id": session } : {};
  await (await post({ jsonrpc: "2.0", method: "notifications/initialized" }, extra)).text();
  const response = await post({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} }, extra);
  const text = await response.text();
  const line = text.split("\n").find((l) => l.startsWith("data:"));
  const answer = JSON.parse(line ? line.slice("data:".length) : text);
  return answer.result.tools as {
    name: string;
    inputSchema: { properties: Record<string, unknown> };
  }[];
}

describe("Claude Code plugin", () => {
  it("names its own server in every hook, and a tool and arguments that server takes", async () => {
    const plugin = await readJson("integrations/claude-code/ragdown/.claude-plugin/plugin.json");
    const mcp = await readJson("integrations/claude-code/ragdown/.mcp.json");
    const { hooks }: Hooks = await readJson("integrations/claude-code/ragdown/hooks/hooks.json");
    const [serverKey, ...more] = Object.keys(mcp.mcpServers);
    expect(more).toEqual([]);
    expect(mcp.mcpServers[serverKey ?? ""].url).toMatch(/^\$\{user_config\.url\}$/);

    const tools = await listTools(await serve());
    const handlers = Object.values(hooks).flatMap((entries) => entries.flatMap((e) => e.hooks));
    expect(handlers).toHaveLength(2);
    for (const hook of handlers) {
      expect(hook.type).toBe("mcp_tool");
      expect(hook.server).toBe(`plugin:${plugin.name}:${serverKey}`);
      const tool = tools.find((t) => t.name === hook.tool);
      expect(tool, hook.tool).toBeDefined();
      for (const key of Object.keys(hook.input)) {
        expect(Object.keys(tool?.inputSchema.properties ?? {})).toContain(key);
      }
    }

    const marketplace = await readJson(".claude-plugin/marketplace.json");
    expect(marketplace.plugins).toEqual([
      expect.objectContaining({ name: plugin.name, source: "./integrations/claude-code/ragdown" }),
    ]);
    expect(join(repo, marketplace.plugins[0].source)).toBe(pluginDir);
  });

  it("sends what the README's hand-written hooks send", async () => {
    const { hooks }: Hooks = await readJson("integrations/claude-code/ragdown/hooks/hooks.json");
    const readme = await readFile(join(repo, "README.md"), "utf8");
    const block = readme.match(/```json\n(\{\n {2}"hooks": [\s\S]*?)```/)?.[1];
    expect(block, "the README's mcp_tool hook JSON").toBeDefined();
    const manual: Hooks = JSON.parse(block ?? "{}");
    // The same events, matchers, tools and inputs; only the server's name differs.
    const strip = (h: Hooks) =>
      Object.fromEntries(
        Object.entries(h.hooks).map(([event, entries]) => [
          event,
          entries.map((e) => ({ ...e, hooks: e.hooks.map(({ server: _, ...rest }) => rest) })),
        ]),
      );
    expect(strip({ hooks })).toEqual(strip(manual));
  });
});

describe("OpenCode plugin", () => {
  const prompt = "how do I run pg_restore on backups?";

  async function load() {
    // @ts-expect-error: plain JavaScript with no types, as OpenCode loads it.
    const module = await import("../integrations/opencode/ragdown/index.js");
    return module.default as {
      setup(ctx: unknown): Promise<void>;
      server(
        input: unknown,
        options: Record<string, unknown>,
      ): Promise<Record<string, (input: unknown, output?: unknown) => Promise<void>>>;
    };
  }

  /** OpenCode 1's `chat.message` on one prompt: the text the model is sent. */
  async function chat(options: Record<string, unknown>, text: string, sessionID = "s1") {
    const hooks = await (await load()).server({}, options);
    const output = { parts: [{ type: "text", text }] };
    await hooks["chat.message"]?.({ sessionID }, output);
    return output.parts[0]?.text;
  }

  it("adds the related documents once a session, and again after a compaction", async () => {
    const url = await serve();
    const first = await chat({ url }, prompt);
    expect(first).toMatch(/^how do I run pg_restore on backups\?\n\n<ragdown-context /);
    expect(first).toContain("backups.md");
    expect(await chat({ url }, prompt)).toBe(prompt);
    expect(await chat({ url }, prompt, "s2")).toBe(first);
    expect(await chat({ url }, "ok")).toBe("ok");

    const hooks = await (await load()).server({}, { url });
    await hooks.event?.({ event: { type: "session.compacted", properties: { sessionID: "s1" } } });
    expect(await chat({ url }, prompt)).toBe(first);
  });

  it("passes its tuning options on to the tool", async () => {
    const url = await serve();
    // No name in it, so min_score decides (a named document is let through below it).
    const plain = "how do I restore the nightly backups?";
    expect(await chat({ url }, plain)).toContain("<ragdown-context ");
    expect(await chat({ url, min_score: 1 }, plain, "s2")).toBe(plain);
  });

  it("does the same through OpenCode 2's session hooks", async () => {
    const url = await serve();
    const registered: Record<string, (event: unknown) => Promise<void>> = {};
    await (await load()).setup({
      options: { url },
      session: {
        hook: async (name: string, callback: (event: unknown) => Promise<void>) => {
          registered[name] = callback;
        },
      },
    });
    const event = { sessionID: "v2", prompt: { text: prompt } };
    await registered.prompt?.(event);
    expect(event.prompt.text).toContain("<ragdown-context ");
    const again = { sessionID: "v2", prompt: { text: prompt } };
    await registered.prompt?.(again);
    expect(again.prompt.text).toBe(prompt);
    await registered.compaction?.({ sessionID: "v2" });
    await registered.prompt?.(again);
    expect(again.prompt.text).toBe(event.prompt.text);
  });

  it("keeps its prompt hook on an OpenCode 2 that has no compaction hook", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const url = await serve();
    const registered: Record<string, (event: unknown) => Promise<void>> = {};
    await (await load()).setup({
      options: { url },
      session: {
        hook: async (name: string, callback: (event: unknown) => Promise<void>) => {
          if (name !== "prompt") {
            throw new Error(`unknown hook ${name}`);
          }
          registered[name] = callback;
        },
      },
    });
    const event = { sessionID: "v2", prompt: { text: prompt } };
    await registered.prompt?.(event);
    expect(event.prompt.text).toContain("<ragdown-context ");
  });

  it("adds nothing, and does not throw, when the server refuses or is not there", async () => {
    const errors = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const url = await serve({ SECURE_LOCAL_NET: "false", RAGDOWN_TOKEN: "right" });
    expect(await chat({ url, token: "right" }, prompt)).toContain("<ragdown-context ");
    expect(await chat({ url, token: "wrong" }, prompt)).toBe(prompt);
    expect(await chat({ url: "http://127.0.0.1:9/mcp/ops", timeout: 500 }, prompt)).toBe(prompt);
    expect(errors).toHaveBeenCalledWith(
      expect.stringMatching(/^ragdown plugin: .*; nothing added$/),
    );
  });
});
