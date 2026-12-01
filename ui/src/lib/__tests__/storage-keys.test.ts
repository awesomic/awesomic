import { afterEach, describe, expect, it } from "bun:test";
import { makeStorage } from "../../test-utils/storage-polyfill";
import {
  clearAllSomicStorage,
  clearAllStudioStorageAfterAccountDeletion,
  localStateStorage,
  STORAGE_KEYS,
  sessionStateStorage,
} from "../storage-keys";

const originalLocalStorage = globalThis.localStorage;
const originalSessionStorage = globalThis.sessionStorage;

afterEach(() => {
  globalThis.localStorage = originalLocalStorage;
  globalThis.sessionStorage = originalSessionStorage;
});

describe("state storage adapters", () => {
  it("localStateStorage delegates to the current localStorage at call time", () => {
    globalThis.localStorage = undefined as unknown as Storage;
    expect(localStateStorage.getItem("x")).toBeNull();

    globalThis.localStorage = makeStorage();
    localStateStorage.setItem("x", "1");
    expect(globalThis.localStorage.getItem("x")).toBe("1");
  });

  it("sessionStateStorage delegates to the current sessionStorage at call time", () => {
    globalThis.sessionStorage = makeStorage();
    sessionStateStorage.setItem("x", "1");
    expect(globalThis.sessionStorage.getItem("x")).toBe("1");
  });

  it("clears every user-scoped stale-while-revalidate cache", () => {
    globalThis.localStorage = makeStorage();
    globalThis.sessionStorage = makeStorage();
    const cacheKeys = [
      STORAGE_KEYS.cachedUser,
      STORAGE_KEYS.tasks,
      STORAGE_KEYS.sidebarNavigation,
      STORAGE_KEYS.projects,
      STORAGE_KEYS.figmaFramePositions,
    ];
    for (const key of cacheKeys) globalThis.localStorage.setItem(key, "cached");

    clearAllSomicStorage();

    for (const key of cacheKeys) expect(globalThis.localStorage.getItem(key)).toBeNull();
  });

  it("keeps the once-per-device notification answers and owner, and clears the legacy per-task dismissals", () => {
    globalThis.localStorage = makeStorage();
    globalThis.sessionStorage = makeStorage();
    const owner = JSON.stringify({ userId: "user-a", hidePreview: true });
    globalThis.localStorage.setItem(STORAGE_KEYS.taskPushPromptAnswers, JSON.stringify(["user-a"]));
    globalThis.localStorage.setItem(STORAGE_KEYS.pushDeviceOwner, owner);
    globalThis.localStorage.setItem(STORAGE_KEYS.taskPushPromptDismissalsLegacy, JSON.stringify({ "task-a": 1 }));

    clearAllSomicStorage();

    expect(globalThis.localStorage.getItem(STORAGE_KEYS.taskPushPromptAnswers)).toBe(JSON.stringify(["user-a"]));
    expect(globalThis.localStorage.getItem(STORAGE_KEYS.pushDeviceOwner)).toBe(owner);
    expect(globalThis.localStorage.getItem(STORAGE_KEYS.taskPushPromptDismissalsLegacy)).toBeNull();
  });

  it("clears both the current and the pre-.v2 Trends sort on logout", () => {
    globalThis.localStorage = makeStorage();
    globalThis.sessionStorage = makeStorage();
    globalThis.localStorage.setItem(STORAGE_KEYS.trendsSortBy, "oldest");
    globalThis.localStorage.setItem(STORAGE_KEYS.trendsSortByLegacy, "curated");

    clearAllSomicStorage();

    expect(globalThis.localStorage.getItem(STORAGE_KEYS.trendsSortBy)).toBeNull();
    expect(globalThis.localStorage.getItem(STORAGE_KEYS.trendsSortByLegacy)).toBeNull();
  });

  it("clears the last page remembered in each navigation section, which holds task and project ids", () => {
    globalThis.localStorage = makeStorage();
    globalThis.sessionStorage = makeStorage();
    globalThis.sessionStorage.setItem(`${STORAGE_KEYS.navLastRoute}:tasks`, "/tasks/task-a");
    globalThis.sessionStorage.setItem(`${STORAGE_KEYS.navLastRoute}:messages`, "/chats/chat-a");

    clearAllSomicStorage();

    expect(globalThis.sessionStorage.getItem(`${STORAGE_KEYS.navLastRoute}:tasks`)).toBeNull();
    expect(globalThis.sessionStorage.getItem(`${STORAGE_KEYS.navLastRoute}:messages`)).toBeNull();
  });

  it("clears the notes typed at a brief's Ready, which are the person's own words", () => {
    globalThis.localStorage = makeStorage();
    globalThis.sessionStorage = makeStorage();
    globalThis.localStorage.setItem(`${STORAGE_KEYS.briefNotes}:task-a`, JSON.stringify(["Warm tone"]));

    clearAllSomicStorage();

    expect(globalThis.localStorage.getItem(`${STORAGE_KEYS.briefNotes}:task-a`)).toBeNull();
  });
});

/**
 * A Storage whose total payload is capped, like a real browser origin budget.
 * `makeStorage()` is unbounded, so it can never reproduce the production crash.
 */
function makeQuotaCappedStorage(maxChars: number): Storage {
  const inner = makeStorage();
  const wrapped: Storage = {
    get length() {
      return inner.length;
    },
    clear: () => inner.clear(),
    getItem: (k: string) => inner.getItem(k),
    key: (i: number) => inner.key(i),
    removeItem: (k: string) => inner.removeItem(k),
    setItem: (k: string, v: string) => {
      // Chrome reclaims the key's own current bytes when replacing it —
      // verified in a real browser, so the model must skip them here too.
      let used = 0;
      for (let i = 0; i < inner.length; i += 1) {
        const existing = inner.key(i);
        if (existing === null || existing === k) continue;
        used += existing.length + (inner.getItem(existing)?.length ?? 0);
      }
      if (used + k.length + v.length > maxChars) {
        throw new DOMException(`Setting the value of '${k}' exceeded the quota.`, "QuotaExceededError");
      }
      inner.setItem(k, v);
    },
  } as Storage;
  return wrapped;
}

describe("quota-exceeded writes", () => {
  it("does not throw when the value no longer fits", () => {
    globalThis.localStorage = makeQuotaCappedStorage(64);

    // Production shape: `somic.tasks` outgrew the origin budget and the throw
    // escaped a React commit into the root ErrorBoundary.
    expect(() => localStateStorage.setItem(STORAGE_KEYS.tasks, "x".repeat(512))).not.toThrow();
  });

  it("lets an already-oversized entry shrink back, recovering the cache", () => {
    // How a user who is stuck today recovers: the capped projection and the
    // bounded task cache make the next write small, and replacing the key
    // reclaims the old bytes. No eviction step is involved.
    globalThis.localStorage = makeQuotaCappedStorage(200);
    globalThis.localStorage.setItem(STORAGE_KEYS.tasks, "x".repeat(180));

    localStateStorage.setItem(STORAGE_KEYS.tasks, "y".repeat(40));

    expect(globalThis.localStorage.getItem(STORAGE_KEYS.tasks)).toBe("y".repeat(40));
  });

  it("keeps another store's data when one key cannot be written", () => {
    globalThis.localStorage = makeQuotaCappedStorage(120);
    globalThis.localStorage.setItem(STORAGE_KEYS.projects, "keep-me");

    expect(() => localStateStorage.setItem(STORAGE_KEYS.tasks, "z".repeat(512))).not.toThrow();
    expect(globalThis.localStorage.getItem(STORAGE_KEYS.projects)).toBe("keep-me");
  });

  it("still writes normally when there is room", () => {
    globalThis.localStorage = makeQuotaCappedStorage(1_000);
    localStateStorage.setItem(STORAGE_KEYS.tasks, "small");
    expect(globalThis.localStorage.getItem(STORAGE_KEYS.tasks)).toBe("small");
  });
});

describe("account deletion storage cleanup", () => {
  it("removes user, guest, return, machine, and prefixed Studio state", () => {
    globalThis.localStorage = makeStorage();
    globalThis.sessionStorage = makeStorage();
    for (const key of Object.values(STORAGE_KEYS)) globalThis.localStorage.setItem(key, "secret");
    globalThis.localStorage.setItem("somic.dashboard.scroll.project-1", "secret");
    globalThis.sessionStorage.setItem("somic.factory.panel", "secret");
    globalThis.localStorage.setItem("unrelated", "keep");
    clearAllStudioStorageAfterAccountDeletion();
    expect(globalThis.localStorage.getItem(STORAGE_KEYS.guestId)).toBeNull();
    expect(globalThis.localStorage.getItem(STORAGE_KEYS.shareReturnIntent)).toBeNull();
    expect(globalThis.localStorage.getItem("somic.dashboard.scroll.project-1")).toBeNull();
    expect(globalThis.sessionStorage.getItem("somic.factory.panel")).toBeNull();
    expect(globalThis.localStorage.getItem("unrelated")).toBe("keep");
  });
});
