import { describe, expect, test } from "bun:test";
import { coalesceWithOneRerun } from "../coalesce-with-one-rerun.ts";

describe("coalesceWithOneRerun", () => {
  test("a later request is answered by a scan that starts after it, so it never misses a newer file", async () => {
    const order: string[] = [];
    const first = Promise.withResolvers<string>();
    const coalesce = coalesceWithOneRerun<string>({ timeoutMs: 10_000 });
    const a = coalesce("chat", () => {
      order.push("scan 1 starts");
      return first.promise;
    });
    const b = coalesce("chat", async () => {
      order.push("scan 2 starts");
      return "after the new file";
    });
    const c = coalesce("chat", async () => {
      order.push("never runs");
      return "unused";
    });
    first.resolve("before the new file");
    expect(await a).toBe("before the new file");
    expect(await b).toBe("after the new file");
    expect(await c).toBe("after the new file");
    expect(order).toEqual(["scan 1 starts", "scan 2 starts"]);
  });

  test("a failed scan reaches only its own callers, and the chat scans again next time", async () => {
    const coalesce = coalesceWithOneRerun<string>({ timeoutMs: 10_000 });
    await expect(coalesce("chat", async () => Promise.reject(new Error("db down")))).rejects.toThrow("db down");
    expect(await coalesce("chat", async () => "ok")).toBe("ok");
  });

  test("a queued rerun that fails reaches every caller waiting for it, and frees the chat", async () => {
    const coalesce = coalesceWithOneRerun<string>({ timeoutMs: 10_000 });
    const first = Promise.withResolvers<string>();
    const a = coalesce("chat", () => first.promise);
    const b = coalesce("chat", async () => Promise.reject(new Error("db down")));
    const c = coalesce("chat", async () => "unused");
    // Each caller is listening before the rerun fails, as a route handler is.
    const bError = b.catch((error: Error) => error.message);
    const cError = c.catch((error: Error) => error.message);
    first.resolve("ok");
    expect(await a).toBe("ok");
    expect(await bError).toBe("db down");
    expect(await cError).toBe("db down");
    expect(await coalesce("chat", async () => "fresh")).toBe("fresh");
  });

  test("a scan that throws before returning a promise fails its callers and frees the chat", async () => {
    const coalesce = coalesceWithOneRerun<string>({ timeoutMs: 10_000 });
    const first = Promise.withResolvers<string>();
    const a = coalesce("chat", () => first.promise);
    const b = coalesce("chat", () => {
      throw new Error("sync boom");
    });
    const bError = b.catch((error: Error) => error.message);
    first.resolve("ok");
    expect(await a).toBe("ok");
    expect(await bError).toBe("sync boom");
    expect(await coalesce("chat", async () => "fresh")).toBe("fresh");
  });

  test("a scan stuck past the deadline frees its chat: the next request starts a fresh scan at once", async () => {
    const timedOut: string[] = [];
    const coalesce = coalesceWithOneRerun<string>({ timeoutMs: 20, onTimeout: (key) => timedOut.push(key) });
    let started = 0;
    const stuck = Promise.withResolvers<string>();

    await expect(
      coalesce("chat", () => {
        started += 1;
        return stuck.promise;
      }),
    ).rejects.toThrow("gave up after 20 ms");

    // The stuck scan no longer holds the chat: this request gets a scan of its
    // own instead of waiting behind the stuck one, and is answered by it.
    expect(
      await coalesce("chat", async () => {
        started += 1;
        return "fresh";
      }),
    ).toBe("fresh");
    expect(started).toBe(2);
    expect(timedOut).toEqual(["chat"]);

    // The abandoned scan ending late changes nothing for the chat.
    stuck.resolve("stale");
    expect(await coalesce("chat", async () => "again")).toBe("again");
    expect(timedOut).toEqual(["chat"]);
  });

  test("a chat runs at most two scans: a second stuck scan holds the chat until one of the stuck scans ends", async () => {
    const coalesce = coalesceWithOneRerun<string>({ timeoutMs: 200 });
    let started = 0;
    const first = Promise.withResolvers<string>();
    const second = Promise.withResolvers<string>();
    const scanOf = (result: Promise<string>) => () => {
      started += 1;
      return result;
    };
    await expect(coalesce("chat", scanOf(first.promise))).rejects.toThrow("gave up after 200 ms");
    await expect(coalesce("chat", scanOf(second.promise))).rejects.toThrow("gave up after 200 ms");
    expect(started).toBe(2);

    // Both abandoned scans are still running, so the next request gets no third scan yet.
    const third = coalesce("chat", async () => {
      started += 1;
      return "fresh";
    });
    await Bun.sleep(10);
    expect(started).toBe(2);

    // One abandoned scan ends: the chat is freed and the waiting request gets its fresh scan.
    first.resolve("stale");
    expect(await third).toBe("fresh");
    expect(started).toBe(3);
  });

  test("callers queued behind a stuck scan get the fresh rerun once the stuck one passes its deadline", async () => {
    const coalesce = coalesceWithOneRerun<string>({ timeoutMs: 200 });
    const stuck = Promise.withResolvers<string>();
    const a = coalesce("chat", () => stuck.promise);
    const aError = a.catch((error: Error) => error.message);
    // They ask while the stuck scan is still inside its deadline.
    await Bun.sleep(20);
    const b = coalesce("chat", async () => "fresh");
    const c = coalesce("chat", async () => "unused");
    expect(await aError).toBe("gave up after 200 ms");
    expect(await b).toBe("fresh");
    expect(await c).toBe("fresh");
  });

  test("a caller queued behind a stuck scan waits one deadline, not the stuck scan plus its own rerun", async () => {
    const events: string[] = [];
    const coalesce = coalesceWithOneRerun<string>({ timeoutMs: 30, onTimeout: () => events.push("scan abandoned") });
    const stuck = new Promise<string>(() => {});
    const a = coalesce("chat", () => stuck).catch(() => events.push("first caller gave up"));
    const b = coalesce("chat", () => stuck).catch(() => events.push("queued caller gave up"));
    await Promise.all([a, b]);
    // The queued caller gives up on its own clock, before its rerun reaches a deadline of its own.
    expect(events.toSorted()).toEqual(["first caller gave up", "queued caller gave up", "scan abandoned"]);
    await Bun.sleep(40);
    expect(events.filter((event) => event === "scan abandoned")).toHaveLength(2);
  });

  test("different chats never wait for each other", async () => {
    const coalesce = coalesceWithOneRerun<string>({ timeoutMs: 10_000 });
    const slow = Promise.withResolvers<string>();
    const a = coalesce("chat-a", () => slow.promise);
    expect(await coalesce("chat-b", async () => "b")).toBe("b");
    slow.resolve("a");
    expect(await a).toBe("a");
  });
});
