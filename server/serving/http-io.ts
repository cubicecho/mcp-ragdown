import type { IncomingMessage, ServerResponse } from "node:http";
import type { Config } from "../core/config.ts";
import { defaults } from "../core/defaults.ts";
import { isRecord } from "../core/json.ts";
import { Refusal } from "../core/refusal.ts";
import { HttpStatus } from "../core/vocabulary.ts";
import type { Ragdown } from "./engine.ts";

/** One authorized `/api` request, as each resource's handler is given it. */
export interface ApiRequest {
  rag: Ragdown;
  config: Config;
  /** The URL's path, undecoded. */
  path: string;
  method: string;
  params: URLSearchParams;
  req: IncomingMessage;
  res: ServerResponse;
}

/**
 * A request's URL, with `.` and `..` segments resolved.
 *
 * @param req - The request.
 * @returns The URL, on a placeholder origin: the path and the query are the client's.
 * @throws If the request target is not a URL.
 */
export function urlOf(req: IncomingMessage): URL {
  return new URL(req.url ?? "/", "http://localhost");
}

/**
 * A query parameter that must be there.
 *
 * @throws with `status: 400` when it is missing or empty.
 */
export function required({ params }: ApiRequest, name: string): string {
  const value = params.get(name);
  if (!value) {
    throw new Refusal(HttpStatus.BadRequest, `${name} is required`);
  }
  return value;
}

/**
 * @throws with `status: 405` unless the request's method is one of `methods`.
 */
export function allow({ method }: ApiRequest, ...methods: string[]): void {
  if (!methods.includes(method)) {
    throw new Refusal(HttpStatus.MethodNotAllowed, "Method not allowed");
  }
}

/**
 * For a write to the documents or the folders. A folder's settings are not documents and skip
 * this: otherwise a read-only server could never turn MCP on.
 *
 * @throws with `status: 403` under `RAGDOWN_READ_ONLY`.
 */
export function assertWritable(config: Config): void {
  if (config.readOnly) {
    throw new Refusal(HttpStatus.Forbidden, "The server is read-only (RAGDOWN_READ_ONLY)");
  }
}

/**
 * A request's JSON body, whatever it holds; an empty body reads as `{}`.
 *
 * @throws with `status: 413` past `limit` bytes and `400` for a body that is not JSON.
 */
export async function readJson(
  req: IncomingMessage,
  limit: number = defaults.maxBodyBytes,
): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > limit) {
      throw new Refusal(HttpStatus.PayloadTooLarge, "Body too large");
    }
    chunks.push(chunk as Buffer);
  }
  const text = Buffer.concat(chunks).toString("utf8");
  if (!text) {
    return {};
  }
  try {
    return JSON.parse(text);
  } catch {
    throw new Refusal(HttpStatus.BadRequest, "Body is not valid JSON");
  }
}

/**
 * A request's JSON body where a route takes an object. Anything else — an array, a string, `null`
 * — reads as an object with no keys, so the route answers as it does for a missing field.
 */
export async function readJsonObject(
  req: IncomingMessage,
  limit: number = defaults.maxBodyBytes,
): Promise<Record<string, unknown>> {
  const body = await readJson(req, limit);
  return isRecord(body) ? body : {};
}

/** Answer with a JSON body. */
export function json(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));
}
