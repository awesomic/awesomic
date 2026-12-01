import { afterAll, beforeEach, describe, expect, it, mock } from "bun:test";
import { installStoragePolyfills } from "../../test-utils/storage-polyfill";
import { createTask } from "../tasks";

installStoragePolyfills();

const originalFetch = globalThis.fetch;
const captures: Array<{ url: string; init?: RequestInit }> = [];
let respond: () => Promise<Response> = () => Promise.reject(new Error("unset"));

beforeEach(() => {
  captures.length = 0;
  globalThis.fetch = mock((url: string, init?: RequestInit) => {
    captures.push({ url, init });
    return respond();
  }) as unknown as typeof fetch;
});

afterAll(() => {
  globalThis.fetch = originalFetch;
});

const header = (init: RequestInit | undefined, name: string) =>
  (init?.headers as Record<string, string> | undefined)?.[name];

/**
 * A new chat whose `POST /tasks` stalled used to be re-sent three times by the
 * client, and every re-send became one more empty draft. One submit is one
 * request now; the user's own retry carries the same key and lands on the same draft.
 */
describe("createTask", () => {
  it("sends the submit attempt's idempotency key", async () => {
    respond = () =>
      Promise.resolve({
        ok: true,
        status: 201,
        json: () =>
          Promise.resolve({
            id: "00000000-0000-0000-0000-000000000001",
            title: null,
            brief: "hi",
            status: "draft",
            created_at: "2026-10-09T00:00:00Z",
            updated_at: "2026-10-09T00:00:00Z",
          }),
      } as Response);

    await createTask({ brief: "hi", projectId: "p1" }, { idempotencyKey: "submit-1" });

    expect(captures).toHaveLength(1);
    expect(header(captures[0]?.init, "Idempotency-Key")).toBe("submit-1");
  });

  it("does not re-send after a network failure", async () => {
    respond = () => Promise.reject(new TypeError("Failed to fetch"));

    await expect(createTask({ brief: "hi" })).rejects.toThrow("Failed to fetch");
    expect(captures).toHaveLength(1);
  });

  it("does not re-send after a server error", async () => {
    respond = () => Promise.resolve({ ok: false, status: 503, json: () => Promise.resolve({}) } as Response);

    await expect(createTask({ brief: "hi" })).rejects.toThrow();
    expect(captures).toHaveLength(1);
  });

  it("surfaces the server's busy message as the error", async () => {
    respond = () =>
      Promise.resolve({
        ok: false,
        status: 409,
        headers: new Headers(),
        json: () =>
          Promise.resolve({
            error: "WorkerError",
            code: "PROJECT_BUSY",
            message: "This project is busy right now, so the new chat could not be created. Try again in a moment.",
          }),
      } as Response);

    await expect(createTask({ brief: "hi" })).rejects.toThrow("This project is busy right now");
    expect(captures).toHaveLength(1);
  });
});
