import { describe, expect, test } from "bun:test";
import { createHealthHandler } from "../health.ts";

describe("GET /health", () => {
  // The proxy health-checks /health to pick a worker slot; a draining worker
  // must drop out so new requests go to the slot that just started.
  test("answers 503 once the worker is shutting down, without probing dependencies", async () => {
    let pinged = false;
    const redis = {
      ping: async () => {
        pinged = true;
        return "PONG";
      },
    } as never;

    const response = await createHealthHandler(redis, () => true)();

    expect(response.status).toBe(503);
    expect(await response.json()).toMatchObject({ status: "shutting_down" });
    expect(pinged).toBe(false);
  });
});
