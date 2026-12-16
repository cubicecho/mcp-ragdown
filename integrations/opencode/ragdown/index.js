// An OpenCode plugin that does for OpenCode what the `mcp_tool` hooks in ragdown's README do for Claude Code: on
// every prompt it calls `ragdown_context` with the prompt and adds the block it answers to the message, so the model
// starts with the related documents in view. In opencode.json:
//
//   "plugins": [{ "package": "./path/to/ragdown", "options": { "url": "https://ragdown.lan/mcp/work", "token": "…" } }]
//
// Options: `url` (required), `token`, `timeout` (ms, default 3000), `tool`, `folder`, and `top_k`, `min_score`,
// `min_ratio`, `max_chars`, which go to `ragdown_context` as they are (left out, the folder's and server's apply).
//
// It calls the endpoint itself, over `fetch`, so it needs nothing on the host but OpenCode. The tool is found by
// listing: `ragdown_context`, or the one `<server>__ragdown_context` behind an aggregate such as mcp-router; `tool`
// names it when there are several. Each OpenCode session is a ragdown session (`opencode:<id>`), so a section is
// added once, and a compaction resets it so the section can be added again. Any failure adds nothing.

const TOOL = "ragdown_context";
/** What sits between a server's name and its tool's in an aggregate such as mcp-router. */
const NAMESPACE_SEPARATOR = "__";
/** The MCP version this client speaks: one ragdown and mcp-router take, with a session. */
const PROTOCOL_VERSION = "2025-06-18";
const DEFAULT_TIMEOUT_MS = 3000;
/** The options passed on to `ragdown_context` as arguments, when given. */
const PASSED_ON = ["folder", "top_k", "min_score", "min_ratio", "max_chars"];

/**
 * A minimal MCP client over Streamable HTTP: enough to list tools and call one, in a session.
 *
 * @param {string} url - The endpoint.
 * @param {string | undefined} token - A bearer token to send.
 * @param {AbortSignal} signal - Ends every request when the time is up.
 */
function mcpClient(url, token, signal) {
  const headers = {
    "content-type": "application/json",
    accept: "application/json, text/event-stream",
    "mcp-protocol-version": PROTOCOL_VERSION,
    ...(token ? { authorization: `Bearer ${token}` } : {}),
  };
  let nextId = 1;
  return {
    /**
     * Sends one request, or a notification when `isNotification`, and reads its answer from JSON or an event stream.
     *
     * @param {string} method - The JSON-RPC method.
     * @param {Record<string, unknown>} params - Its params.
     * @param {boolean} [isNotification] - Whether no answer is wanted.
     * @returns {Promise<any>} The result.
     */
    async send(method, params, isNotification = false) {
      const id = isNotification ? undefined : nextId++;
      const response = await fetch(url, {
        method: "POST",
        headers,
        signal,
        body: JSON.stringify({
          jsonrpc: "2.0",
          method,
          params,
          ...(id === undefined ? {} : { id }),
        }),
      });
      const session = response.headers.get("mcp-session-id");
      if (session !== null) {
        headers["mcp-session-id"] = session;
      }
      const text = await response.text();
      if (isNotification) {
        return undefined;
      }
      if (!response.ok) {
        throw new Error(`${method}: HTTP ${response.status}`);
      }
      const isStream = (response.headers.get("content-type") ?? "").includes("text/event-stream");
      const messages = isStream
        ? text
            .split("\n")
            .filter((line) => line.startsWith("data:"))
            .map((line) => JSON.parse(line.slice("data:".length)))
        : [JSON.parse(text)];
      const answer = messages.find((message) => message.id === id);
      if (answer === undefined || answer.error !== undefined) {
        throw new Error(answer?.error?.message ?? `${method}: HTTP ${response.status}`);
      }
      return answer.result;
    },
    /** Ends the session, when the server gave one. */
    async close() {
      if (headers["mcp-session-id"] !== undefined) {
        await fetch(url, { method: "DELETE", headers, signal }).catch(() => undefined);
      }
    },
  };
}

/**
 * The name the endpoint lists `ragdown_context` under.
 *
 * @param {{ name: string }[]} tools - What it lists.
 * @param {string | undefined} wanted - The name, when the options give one.
 * @returns {string} The tool to call.
 */
function findContextTool(tools, wanted) {
  const candidates = tools.filter((tool) =>
    wanted === undefined
      ? tool.name === TOOL || tool.name.endsWith(`${NAMESPACE_SEPARATOR}${TOOL}`)
      : tool.name === wanted,
  );
  const found =
    candidates.find((tool) => tool.name === TOOL) ??
    (candidates.length === 1 ? candidates[0] : undefined);
  if (found === undefined) {
    throw new Error(
      candidates.length === 0
        ? `no ${wanted ?? TOOL} tool`
        : "several ragdown_context tools; set the `tool` option",
    );
  }
  return found.name;
}

/**
 * Calls `ragdown_context` once.
 *
 * @param {Record<string, unknown>} options - The plugin's options.
 * @param {Record<string, unknown>} args - The call's prompt, session and reset.
 * @returns {Promise<string>} The block to add, or '' when there is none or the server failed.
 */
async function callContext(options, args) {
  const client = mcpClient(
    String(options.url),
    options.token === undefined ? undefined : String(options.token),
    AbortSignal.timeout(Number(options.timeout ?? DEFAULT_TIMEOUT_MS)),
  );
  try {
    await client.send("initialize", {
      protocolVersion: PROTOCOL_VERSION,
      capabilities: {},
      clientInfo: { name: "opencode-ragdown", version: "1" },
    });
    await client.send("notifications/initialized", {}, true);
    const tools = [];
    let cursor;
    do {
      const page = await client.send("tools/list", cursor === undefined ? {} : { cursor });
      tools.push(...page.tools);
      cursor = page.nextCursor;
    } while (cursor !== undefined);
    const name = findContextTool(
      tools,
      options.tool === undefined ? undefined : String(options.tool),
    );
    const passed = Object.fromEntries(
      PASSED_ON.filter((key) => options[key] !== undefined).map((key) => [key, options[key]]),
    );
    const result = await client.send("tools/call", {
      name,
      arguments: { ...passed, ...args, format: "text" },
    });
    if (result.isError === true) {
      throw new Error(
        result.content?.find((block) => block.type === "text")?.text ?? `${name} failed`,
      );
    }
    return (result.content ?? [])
      .filter((block) => block.type === "text")
      .map((block) => block.text)
      .join("")
      .trim();
  } catch (error) {
    console.error(
      `ragdown plugin: ${error instanceof Error ? error.message : String(error)}; nothing added`,
    );
    return "";
  } finally {
    await client.close();
  }
}

/**
 * The block of documents related to a prompt.
 *
 * @param {Record<string, unknown>} options - The plugin's options.
 * @param {string} prompt - What the person asked.
 * @param {unknown} sessionID - OpenCode's session, when the hook gives one.
 * @returns {Promise<string>} The block, or ''.
 */
export function contextFor(options, prompt, sessionID) {
  if (prompt.trim() === "") {
    return Promise.resolve("");
  }
  return callContext(options, {
    prompt,
    ...(typeof sessionID === "string" ? { session_id: `opencode:${sessionID}` } : {}),
  });
}

/**
 * Forgets what a session was given, after OpenCode compacted it away.
 *
 * @param {Record<string, unknown>} options - The plugin's options.
 * @param {unknown} sessionID - OpenCode's session.
 * @returns {Promise<void>}
 */
export async function resetSession(options, sessionID) {
  if (typeof sessionID === "string") {
    await callContext(options, { prompt: "", session_id: `opencode:${sessionID}`, reset: true });
  }
}

export default {
  id: "ragdown",
  // OpenCode 2: the prompt hook may edit the prompt before it is admitted to the session.
  async setup(ctx) {
    const options = ctx.options ?? {};
    if (typeof options.url !== "string") {
      console.error("ragdown plugin: no `url` option, so it adds nothing");
      return;
    }
    await ctx.session.hook("prompt", async (event) => {
      const text = event.prompt?.text;
      if (typeof text !== "string") {
        return;
      }
      const context = await contextFor(options, text, event.sessionID);
      if (context !== "") {
        event.prompt.text = `${text}\n\n${context}`;
      }
    });
    // A build without the compaction hook still gets the prompt hook: the session then never resets.
    try {
      await ctx.session.hook("compaction", async (event) => {
        await resetSession(options, event?.sessionID);
      });
    } catch (error) {
      console.error(
        `ragdown plugin: no compaction hook (${error instanceof Error ? error.message : String(error)}); sections are not added again after a compaction`,
      );
    }
  },
  // OpenCode 1, which calls `server()` and ignores `setup`: the same through `chat.message` and `event`.
  async server(_input, options = {}) {
    if (typeof options.url !== "string") {
      return {};
    }
    return {
      "chat.message": async (input, output) => {
        const part = output.parts.find((p) => p.type === "text" && p.synthetic !== true);
        if (part === undefined) {
          return;
        }
        const context = await contextFor(options, part.text, input?.sessionID);
        if (context !== "") {
          part.text = `${part.text}\n\n${context}`;
        }
      },
      event: async ({ event }) => {
        if (event?.type === "session.compacted") {
          await resetSession(options, event.properties?.sessionID);
        }
      },
    };
  },
};
