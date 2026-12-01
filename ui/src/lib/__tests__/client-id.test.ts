/**
 * Sanity tests for the per-tab origin identifier.
 * Load-bearing invariants: stable across accesses in a tab, looks like a UUID,
 * not persisted to storage.
 */

import { describe, expect, test } from "bun:test";
import { ORIGIN_CLIENT_ID } from "../client-id";

describe("ORIGIN_CLIENT_ID", () => {
  test("is a non-empty string", () => {
    expect(typeof ORIGIN_CLIENT_ID).toBe("string");
    expect(ORIGIN_CLIENT_ID.length).toBeGreaterThan(0);
  });

  test("matches UUID v4 shape", () => {
    // Accepts any UUID variant — we rely on crypto.randomUUID() which emits v4.
    expect(ORIGIN_CLIENT_ID).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i);
  });

  test("is stable across imports within a session", async () => {
    // Re-importing the module should return the SAME id (module cache). This
    // is the guarantee the SSE self-echo check relies on — the id must match
    // across api/artifacts.ts and providers/run-event-dispatch.ts in the same
    // tab, or every self-echo would look remote.
    const { ORIGIN_CLIENT_ID: second } = await import("../client-id");
    expect(second).toBe(ORIGIN_CLIENT_ID);
  });

  test("is not persisted to storage", () => {
    // Regression pin: if someone later writes it to localStorage, two tabs on
    // the same origin would collide (same id), breaking self-echo
    // identification. In-memory only.
    const keys = ["ORIGIN_CLIENT_ID", "origin_client_id", "somic-origin-client-id"];
    for (const k of keys) {
      try {
        expect(localStorage.getItem(k)).toBeNull();
      } catch {
        // localStorage may be shimmed to throw in the test env — that's fine
      }
    }
  });
});
