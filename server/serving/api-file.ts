import { createReadStream } from "node:fs";
import { stat } from "node:fs/promises";
import { extname } from "node:path";
import { pipeline } from "node:stream/promises";
import { hasCode } from "../core/errors.ts";
import { HttpStatus } from "../core/vocabulary.ts";
import { assertInFolder } from "../documents/resolve-path.ts";
import { Scope } from "../documents/scope.ts";
import { type ApiRequest, allow, required } from "./http-io.ts";
import { CONTENT_TYPES } from "./web-ui.ts";

/** What `/api/file` says a document's attachment is; anything else is a download. */
const FILE_TYPES: Record<string, string> = {
  ...CONTENT_TYPES,
  ".md": "text/markdown; charset=utf-8",
  ".markdown": "text/markdown; charset=utf-8",
  ".mdx": "text/markdown; charset=utf-8",
  ".txt": "text/plain; charset=utf-8",
  ".csv": "text/csv; charset=utf-8",
  ".html": "text/plain; charset=utf-8",
  ".js": "text/plain; charset=utf-8",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".avif": "image/avif",
  ".bmp": "image/bmp",
  ".pdf": "application/pdf",
  ".mp3": "audio/mpeg",
  ".wav": "audio/wav",
  ".ogg": "audio/ogg",
  ".m4a": "audio/mp4",
  ".flac": "audio/flac",
  ".mp4": "video/mp4",
  ".webm": "video/webm",
  ".mov": "video/quicktime",
};

/**
 * Answers `GET /api/file` with any file inside a folder, an attachment or a document, as raw bytes.
 *
 * @param request - The request. Its `path` is relative to the docs dir, folder first.
 * @throws {@link Refusal} If the method is another, or the path names no file the folder shows.
 */
export async function handleFile(request: ApiRequest): Promise<void> {
  allow(request, "GET");
  const { rag, config, res } = request;
  const path = required(request, "path");
  await assertInFolder(config.docsDir, path);
  const full = await new Scope(rag).fileFor(path);
  const type = FILE_TYPES[extname(full).toLowerCase()] ?? "application/octet-stream";
  const info = await stat(full);
  res.writeHead(HttpStatus.Ok, {
    "content-type": type,
    "content-length": info.size,
    "cache-control": "no-cache",
    "x-content-type-options": "nosniff",
    // A document's SVG or HTML is someone's file, not this app: opened directly, it runs nothing.
    "content-security-policy": "sandbox",
  });
  await pipeline(createReadStream(full), res).catch((error: unknown) => {
    // The client hung up, often right after the last byte and before `finish`: nothing to answer.
    if (!hasCode(error, "ERR_STREAM_PREMATURE_CLOSE")) {
      throw error;
    }
  });
}
