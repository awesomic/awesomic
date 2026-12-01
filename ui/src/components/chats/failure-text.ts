import { ApiError } from "../../api/client";

/** A refusal the server explains in plain words (4xx) is shown as is; anything else gets the fallback. */
export function failureText(error: unknown, fallback: string): string {
  return error instanceof ApiError && error.status >= 400 && error.status < 500 && error.message
    ? error.message
    : fallback;
}
