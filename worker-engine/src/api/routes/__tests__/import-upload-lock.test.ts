/**
 * Unit test for `withImportLock` — the per-import serialiser inside
 * `import-uploads.ts`. The DB-integration test in `import-uploads.test.ts`
 * (line 303 — "CONCURRENT PUTs to the same import never exceed the total cap")
 * verifies the END EFFECT against a real database; this file pins the
 * serialisation INVARIANT directly so a future refactor that breaks the
 * lock semantics fails here even when the DB-integration suite is skipped.
 *
 * Codex review #9 (2026-05-06): "the race itself is untested" — addressed
 * by asserting that no two `fn` invocations for the SAME importId observe
 * each other's critical section in flight.
 */

import { describe, expect, test } from "bun:test";
import { withImportLock } from "../import-uploads.ts";

describe("withImportLock", () => {
  test("serialises concurrent calls for the same importId", async () => {
    const importId = "imp-A";
    let active = 0;
    let maxActive = 0;
    const enter = () => {
      active += 1;
      maxActive = Math.max(maxActive, active);
    };
    const leave = () => {
      active -= 1;
    };

    async function critical(value: number): Promise<number> {
      enter();
      // Yield to let any concurrent caller race in if serialisation is broken.
      await new Promise((r) => setTimeout(r, 5));
      try {
        return value;
      } finally {
        leave();
      }
    }

    const N = 8;
    const results = await Promise.all(Array.from({ length: N }, (_, i) => withImportLock(importId, () => critical(i))));

    expect(results).toEqual([0, 1, 2, 3, 4, 5, 6, 7]);
    // The hard invariant: at no point did two `fn`s overlap for the same id.
    expect(maxActive).toBe(1);
    expect(active).toBe(0);
  });

  test("does NOT serialise calls for different importIds", async () => {
    let active = 0;
    let maxActive = 0;
    async function critical(): Promise<void> {
      active += 1;
      maxActive = Math.max(maxActive, active);
      await new Promise((r) => setTimeout(r, 5));
      active -= 1;
    }

    // Different ids must run in parallel — locking would otherwise serialise
    // the entire upload throughput across imports.
    await Promise.all([
      withImportLock("imp-X", critical),
      withImportLock("imp-Y", critical),
      withImportLock("imp-Z", critical),
    ]);

    expect(maxActive).toBeGreaterThanOrEqual(2);
  });

  test("propagates errors and still releases the lock for the next caller", async () => {
    const importId = "imp-err";
    let secondRan = false;

    const first = withImportLock(importId, async () => {
      throw new Error("boom");
    });
    const second = withImportLock(importId, async () => {
      secondRan = true;
      return "ok";
    });

    await expect(first).rejects.toThrow(/boom/);
    await expect(second).resolves.toBe("ok");
    expect(secondRan).toBe(true);
  });

  test("FIFO ordering: queued callers run in arrival order", async () => {
    const importId = "imp-fifo";
    const order: number[] = [];

    const tasks = [0, 1, 2, 3, 4].map((i) =>
      withImportLock(importId, async () => {
        await new Promise((r) => setTimeout(r, 1));
        order.push(i);
        return i;
      }),
    );

    await Promise.all(tasks);
    expect(order).toEqual([0, 1, 2, 3, 4]);
  });
});
