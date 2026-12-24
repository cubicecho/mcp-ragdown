/**
 * The protocol words every part of the server speaks. Imports nothing, so any module can read it.
 */

/** The HTTP statuses the server answers with, or refuses a request with. */
export const HttpStatus = {
  Ok: 200,
  Created: 201,
  BadRequest: 400,
  Unauthorized: 401,
  Forbidden: 403,
  NotFound: 404,
  MethodNotAllowed: 405,
  Conflict: 409,
  PayloadTooLarge: 413,
  UnsupportedMediaType: 415,
  InternalServerError: 500,
  ServiceUnavailable: 503,
} as const;
