import { getToken, requireAuth } from "@/lib/auth";

/** A non-2xx answer, carrying the server's `{ error }` message. */
export class ApiError extends Error {
  readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.name = "ApiError";
    this.status = status;
  }
}

/**
 * Reads a path with the token.
 *
 * @param path - The path, with its query.
 * @returns The response, which is a success.
 * @throws {@link ApiError} If the server refuses. A 401 opens the token form too.
 */
async function read(path: string): Promise<Response> {
  const token = getToken();
  const response = await fetch(path, {
    headers: token ? { authorization: `Bearer ${token}` } : {},
  });
  if (response.status === 401) {
    requireAuth();
  }
  if (!response.ok) {
    const body = (await response.json().catch(() => ({}))) as { error?: unknown };
    throw new ApiError(
      response.status,
      typeof body.error === "string" ? body.error : `${response.status} ${response.statusText}`,
    );
  }
  return response;
}

/**
 * Reads any file inside a folder.
 *
 * @param path - Its path, folder first.
 * @returns The file, as a blob.
 * @throws {@link ApiError} If the server refuses.
 *
 * @remarks
 * The route needs the bearer header, which an `<img src>` cannot send.
 */
export const getFile = async (path: string): Promise<Blob> =>
  (await read(`/api/file?path=${encodeURIComponent(path)}`)).blob();
