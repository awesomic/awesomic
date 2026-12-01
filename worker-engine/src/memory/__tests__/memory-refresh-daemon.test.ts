import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { createMemoryRefreshDaemon } from "../memory-refresh-daemon.ts";

describe("personal Memory refresh daemon", () => {
  test("serializes ticks and runs the bounded due-user batch", async () => {
    const calls: string[] = [];
    let release: (() => void) | undefined;
    let markStarted: (() => void) | undefined;
    const blocked = new Promise<void>((resolve) => {
      release = resolve;
    });
    const started = new Promise<void>((resolve) => {
      markStarted = resolve;
    });
    const service = {
      recoverStaleReservations: async () => 0,
      dueUserIds: async () => ["one", "two"],
      runUser: async (userId: string) => {
        calls.push(userId);
        if (userId === "one") {
          markStarted?.();
          await blocked;
        }
        return "succeeded" as const;
      },
    };
    const daemon = createMemoryRefreshDaemon({ service: service as never });
    const first = daemon.tick();
    await started;
    const second = daemon.tick();
    expect(calls).toEqual(["one"]);
    release?.();
    await Promise.all([first, second]);
    expect(calls).toEqual(["one", "two"]);
  });

  test("recovers stale reservations before selecting new daily work", async () => {
    const calls: string[] = [];
    const service = {
      recoverStaleReservations: async () => {
        calls.push("recover");
        return 1;
      },
      dueUserIds: async () => {
        calls.push("select");
        return [];
      },
      runUser: async () => "skipped" as const,
    };

    await createMemoryRefreshDaemon({ service: service as never }).tick();
    expect(calls).toEqual(["recover", "select"]);
  });

  test("shutdown drains the active refresh before dependencies may close", async () => {
    let release: (() => void) | undefined;
    const blocked = new Promise<void>((resolve) => {
      release = resolve;
    });
    const service = {
      recoverStaleReservations: async () => 0,
      dueUserIds: async () => ["one"],
      runUser: async () => {
        await blocked;
        return "succeeded" as const;
      },
    };
    const daemon = createMemoryRefreshDaemon({ service: service as never });
    void daemon.tick();
    await Promise.resolve();
    let stopped = false;
    const stopping = daemon.stop().then(() => {
      stopped = true;
    });
    await Promise.resolve();
    expect(stopped).toBe(false);
    release?.();
    await stopping;
    expect(stopped).toBe(true);
  });

  test("shutdown during the first user drains it without starting another claimed user", async () => {
    const calls: string[] = [];
    let release: (() => void) | undefined;
    let markStarted: (() => void) | undefined;
    const blocked = new Promise<void>((resolve) => {
      release = resolve;
    });
    const started = new Promise<void>((resolve) => {
      markStarted = resolve;
    });
    const service = {
      recoverStaleReservations: async () => 0,
      dueUserIds: async () => Array.from({ length: 20 }, (_, index) => `user-${index + 1}`),
      runUser: async (userId: string) => {
        calls.push(userId);
        if (userId === "user-1") {
          markStarted?.();
          await blocked;
        }
        return "succeeded" as const;
      },
    };
    const daemon = createMemoryRefreshDaemon({ service: service as never });
    void daemon.tick();
    await started;
    const stopping = daemon.stop();
    release?.();
    await stopping;

    expect(calls).toEqual(["user-1"]);
    await daemon.tick();
    expect(calls).toEqual(["user-1"]);
  });

  test("shutdown aborts the active provider path and awaits its cleanup and settlement", async () => {
    const calls: string[] = [];
    let started: (() => void) | undefined;
    const active = new Promise<void>((resolve) => {
      started = resolve;
    });
    const service = {
      recoverStaleReservations: async () => 0,
      dueUserIds: async () => ["one"],
      runUser: async (_userId: string, abortSignal: AbortSignal) => {
        calls.push("provider-started");
        started?.();
        await new Promise<void>((resolve) =>
          abortSignal.addEventListener(
            "abort",
            () => {
              calls.push("provider-aborted");
              resolve();
            },
            { once: true },
          ),
        );
        calls.push("cleanup-settled");
        return "failed" as const;
      },
    };
    const daemon = createMemoryRefreshDaemon({ service: service as never });
    void daemon.tick();
    await active;

    await daemon.stop();

    expect(calls).toEqual(["provider-started", "provider-aborted", "cleanup-settled"]);
  });

  test("shutdown propagates indeterminate cleanup to the process owner", async () => {
    let started: (() => void) | undefined;
    const active = new Promise<void>((resolve) => {
      started = resolve;
    });
    const service = {
      recoverStaleReservations: async () => 0,
      dueUserIds: async () => ["one"],
      runUser: async (_userId: string, abortSignal: AbortSignal) => {
        started?.();
        await new Promise<void>((resolve) => abortSignal.addEventListener("abort", () => resolve(), { once: true }));
        throw new Error("memory_refresh_cleanup_failed");
      },
    };
    const daemon = createMemoryRefreshDaemon({ service: service as never });
    void daemon.tick();
    await active;

    await expect(daemon.stop()).rejects.toThrow("memory_refresh_cleanup_failed");
  });

  test("runs the safety stage after the refresh batch: screen, then investigate, then alerts", async () => {
    const calls: string[] = [];
    const service = {
      recoverStaleReservations: async () => 0,
      dueUserIds: async () => ["one"],
      runUser: async (userId: string) => {
        calls.push(`refresh:${userId}`);
        return "succeeded" as const;
      },
    };
    const safety = {
      screen: {
        dueUserIds: async (limit: number) => {
          calls.push(`screen-due:${limit}`);
          return ["one", "opted-out-of-memory"];
        },
        screenUser: async (userId: string, signal: AbortSignal) => {
          calls.push(`screen:${userId}:${signal instanceof AbortSignal}`);
          return "clean" as const;
        },
      },
      investigation: {
        investigatePending: async (limit: number, signal: AbortSignal) => {
          calls.push(`investigate:${limit}:${signal instanceof AbortSignal}`);
          return 0;
        },
      },
      alerts: {
        notifyPending: async () => {
          calls.push("alerts");
          return 0;
        },
      },
    };
    await createMemoryRefreshDaemon({ service: service as never, safety: safety as never }).tick();
    expect(calls).toEqual([
      "refresh:one",
      "screen-due:50",
      "screen:one:true",
      "screen:opted-out-of-memory:true",
      "investigate:3:true",
      "alerts",
    ]);
  });

  test("a deferred screen stops screening more users that tick but still investigates and alerts", async () => {
    const calls: string[] = [];
    const safety = {
      screen: {
        dueUserIds: async () => ["one", "two", "three"],
        screenUser: async (userId: string) => {
          calls.push(`screen:${userId}`);
          return userId === "two" ? ("deferred" as const) : ("clean" as const);
        },
      },
      investigation: {
        investigatePending: async () => {
          calls.push("investigate");
          return 0;
        },
      },
      alerts: {
        notifyPending: async () => {
          calls.push("alerts");
          return 0;
        },
      },
    };
    await createMemoryRefreshDaemon({ safety: safety as never }).tick();
    expect(calls).toEqual(["screen:one", "screen:two", "investigate", "alerts"]);
  });

  test("a throwing investigation neither stops alerts nor fails the tick", async () => {
    const calls: string[] = [];
    const safety = {
      screen: { dueUserIds: async () => [], screenUser: async () => "clean" as const },
      investigation: {
        investigatePending: async () => {
          throw new Error("investigation exploded");
        },
      },
      alerts: {
        notifyPending: async () => {
          calls.push("alerts");
          return 0;
        },
      },
    };
    await expect(createMemoryRefreshDaemon({ safety: safety as never }).tick()).resolves.toBeUndefined();
    expect(calls).toEqual(["alerts"]);
  });

  test("runs the safety stage without a Memory refresh service", async () => {
    const calls: string[] = [];
    const safety = {
      screen: {
        dueUserIds: async () => ["one"],
        screenUser: async (userId: string) => {
          calls.push(`screen:${userId}`);
          return "empty" as const;
        },
      },
      investigation: {
        investigatePending: async () => {
          calls.push("investigate");
          return 0;
        },
      },
      alerts: {
        notifyPending: async () => {
          calls.push("alerts");
          return 0;
        },
      },
    };
    await createMemoryRefreshDaemon({ safety: safety as never }).tick();
    expect(calls).toEqual(["screen:one", "investigate", "alerts"]);
  });

  test("a failing safety screen never stops the dream, and a failing refresh never skips the screen", async () => {
    const calls: string[] = [];
    const quietStages = {
      investigation: { investigatePending: async () => 0 },
      alerts: { notifyPending: async () => 0 },
    };
    const brokenRefresh = {
      recoverStaleReservations: async () => 0,
      dueUserIds: async () => {
        throw new Error("refresh selection exploded");
      },
      runUser: async () => "succeeded" as const,
    };
    const screened = {
      dueUserIds: async () => ["one"],
      screenUser: async (userId: string) => {
        calls.push(`screen:${userId}`);
        return "clean" as const;
      },
    };
    await createMemoryRefreshDaemon({
      service: brokenRefresh as never,
      safety: { screen: screened, ...quietStages } as never,
    }).tick();
    expect(calls).toEqual(["screen:one"]);

    const refresh = {
      recoverStaleReservations: async () => 0,
      dueUserIds: async () => ["one", "two"],
      runUser: async (userId: string) => {
        calls.push(`refresh:${userId}`);
        return "succeeded" as const;
      },
    };
    const broken = {
      dueUserIds: async () => ["one"],
      screenUser: async () => {
        throw new Error("screen exploded");
      },
    };
    const daemon = createMemoryRefreshDaemon({
      service: refresh as never,
      safety: { screen: broken, ...quietStages } as never,
    });
    await daemon.tick();
    await daemon.tick();
    expect(calls).toEqual(["screen:one", "refresh:one", "refresh:two", "refresh:one", "refresh:two"]);
  });

  test("keeps failure logs metadata-only", () => {
    const source = readFileSync(new URL("../memory-refresh-daemon.ts", import.meta.url), "utf8");
    expect(source).toContain('error_name: error instanceof Error ? error.name : "NonError"');
    expect(source).not.toMatch(/error_(message|stack)|String\(error\)|error\.message|error\.stack/);
  });
});
