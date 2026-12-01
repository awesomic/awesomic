import { afterAll, afterEach, beforeEach, describe, expect, setSystemTime, test } from "bun:test";
import { installStoragePolyfills } from "../../test-utils/storage-polyfill";

// Keep whatever storage globals the run had before this file, and put them back
// afterwards: a neighbour that branches on their presence must not see ours.
const originalStorageDescriptors = {
  localStorage: Object.getOwnPropertyDescriptor(globalThis, "localStorage"),
  sessionStorage: Object.getOwnPropertyDescriptor(globalThis, "sessionStorage"),
};
let storages = installStoragePolyfills();

const { DRAFT_TTL_MS, MAX_DRAFT_CHARS, MAX_DRAFTS, useAgentDraftStore } = await import("../agent-draft-store");
const { clearAllSomicStorage, STORAGE_KEYS } = await import("../../lib/storage-keys");
const { resetLiveAuthenticatedState } = await import("../authenticated-state-registry");

const DAY_MS = 24 * 60 * 60 * 1000;
const drafts = () => useAgentDraftStore.getState();

/** The warm account copy the browser keeps for the signed-in account. */
function cachedUser(id: string): Record<string, unknown> {
  return {
    id,
    email: `${id}@example.test`,
    name: id,
    role: "user",
    avatarUrl: null,
    teamId: null,
    teamName: null,
    teamRole: null,
  };
}

/** A page reload: memory is gone, localStorage is not, and the store rehydrates from it. */
async function reload(): Promise<void> {
  const stored = storages.localStorage.getItem(STORAGE_KEYS.agentDraftText);
  useAgentDraftStore.setState({ draftByTask: {} });
  if (stored === null) storages.localStorage.removeItem(STORAGE_KEYS.agentDraftText);
  else storages.localStorage.setItem(STORAGE_KEYS.agentDraftText, stored);
  await useAgentDraftStore.persist.rehydrate();
}

describe("agent drafts", () => {
  beforeEach(() => {
    storages = installStoragePolyfills();
    useAgentDraftStore.setState({ draftByTask: {} });
  });

  afterEach(() => setSystemTime());

  afterAll(() => {
    for (const [name, descriptor] of Object.entries(originalStorageDescriptors)) {
      if (descriptor) Object.defineProperty(globalThis, name, descriptor);
      else delete (globalThis as Record<string, unknown>)[name];
    }
  });

  test("keys drafts by task, and a blank write retires only that task's draft", () => {
    drafts().setDraft("a", "hello");
    drafts().setDraft("b", "world");
    expect(drafts().readDraft("a")).toBe("hello");
    // Reading does not consume: the composer that shows it may be reloaded again.
    expect(drafts().readDraft("a")).toBe("hello");

    drafts().setDraft("a", "   ");
    expect(drafts().readDraft("a")).toBe("");
    expect(drafts().readDraft("b")).toBe("world");
  });

  // Every write rewrites the whole map; an unbounded one would fill the quota
  // and later drafts would silently stop saving.
  test("keeps only the newest drafts, so the 21st evicts the oldest", async () => {
    const start = Date.parse("2026-09-01T09:00:00Z");
    for (let index = 0; index < MAX_DRAFTS; index += 1) {
      setSystemTime(new Date(start + index * 1000));
      drafts().setDraft(`task-${index}`, `draft ${index}`);
    }
    // Refreshing an old draft makes it newest, so it outlives untouched ones.
    setSystemTime(new Date(start + MAX_DRAFTS * 1000));
    drafts().setDraft("task-0", "draft 0, edited");

    setSystemTime(new Date(start + (MAX_DRAFTS + 1) * 1000));
    drafts().setDraft("task-new", "the 21st draft");

    await reload();
    expect(Object.keys(drafts().draftByTask)).toHaveLength(MAX_DRAFTS);
    expect(drafts().readDraft("task-1")).toBe("");
    expect(drafts().readDraft("task-0")).toBe("draft 0, edited");
    expect(drafts().readDraft("task-new")).toBe("the 21st draft");
  });

  // A manual refresh, a crash, a closed tab, or iOS killing the backgrounded app
  // runs no unmount cleanup; only what was already written survives.
  test("an unsent draft survives repeated reloads with no typing in between", async () => {
    drafts().setDraft("task-1", "an hour of slide-by-slide notes");

    for (let attempt = 0; attempt < 3; attempt += 1) {
      await reload();
      expect(drafts().readDraft("task-1")).toBe("an hour of slide-by-slide notes");
    }
  });

  // Sending clears the composer through the same setter, so sent text must not
  // come back after the next reload.
  test("a sent draft stays gone after a reload", async () => {
    drafts().setDraft("task-1", "typed then sent");
    drafts().setDraft("task-1", "");

    await reload();
    expect(drafts().readDraft("task-1")).toBe("");
  });

  test("a draft older than the expiry is not restored, and the next write drops it", async () => {
    const start = Date.parse("2026-09-01T09:00:00Z");
    setSystemTime(new Date(start));
    drafts().setDraft("abandoned", "old notes");
    drafts().setDraft("recent", "kept");

    setSystemTime(new Date(start + DRAFT_TTL_MS - DAY_MS));
    drafts().setDraft("recent", "still writing");
    expect(drafts().readDraft("abandoned")).toBe("old notes");

    setSystemTime(new Date(start + DRAFT_TTL_MS + 1));
    expect(drafts().readDraft("abandoned")).toBe("");
    expect(drafts().readDraft("recent")).toBe("still writing");

    drafts().setDraft("other", "new chat");
    await reload();
    expect(Object.keys(drafts().draftByTask).sort()).toEqual(["other", "recent"]);
    expect(storages.localStorage.getItem(STORAGE_KEYS.agentDraftText)).not.toContain("old notes");
  });

  // Nobody types after coming back to a week-old tab, so the prune on write alone
  // would leave the expired prose on disk; loading must retire it.
  test("a draft that expired while the page was closed leaves storage on the next load", async () => {
    const start = Date.parse("2026-09-01T09:00:00Z");
    setSystemTime(new Date(start));
    drafts().setDraft("abandoned", "old private notes");
    drafts().setDraft("recent", "kept");
    setSystemTime(new Date(start + DRAFT_TTL_MS - DAY_MS));
    drafts().setDraft("recent", "still writing");

    setSystemTime(new Date(start + DRAFT_TTL_MS + 1));
    await reload();

    const stored = storages.localStorage.getItem(STORAGE_KEYS.agentDraftText) ?? "";
    expect(stored).not.toContain("old private notes");
    expect(stored).toContain("still writing");
  });

  // Drafts are the user's own prose; the next account on a shared machine must
  // not inherit them, neither from memory nor from storage.
  test("logout retires every draft from memory and storage", async () => {
    drafts().setDraft("task-1", "first chat");
    drafts().setDraft("task-2", "second chat");
    storages.localStorage.setItem("somic-unrelated-preference", "keep me");

    resetLiveAuthenticatedState();
    expect(drafts().draftByTask).toEqual({});
    expect(storages.localStorage.getItem(STORAGE_KEYS.agentDraftText)).not.toContain("chat");

    drafts().setDraft("task-3", "written just before the raw wipe");
    clearAllSomicStorage();
    expect(storages.localStorage.getItem(STORAGE_KEYS.agentDraftText)).toBeNull();
    expect(storages.localStorage.getItem("somic-unrelated-preference")).toBe("keep me");
  });

  // Every write replaces the whole stored map, so another tab's draft has to be
  // read back in before this tab writes, or it is overwritten.
  test("a draft written by another tab survives this tab's next write after rehydration", async () => {
    drafts().setDraft("mine", "this tab");
    const otherTab = JSON.parse(storages.localStorage.getItem(STORAGE_KEYS.agentDraftText) ?? "{}");
    otherTab.state.draftByTask.theirs = { text: "other tab", savedAt: Date.now() };
    storages.localStorage.setItem(STORAGE_KEYS.agentDraftText, JSON.stringify(otherTab));

    await useAgentDraftStore.persist.rehydrate();
    drafts().setDraft("mine", "this tab, edited");

    await reload();
    expect(drafts().readDraft("theirs")).toBe("other tab");
    expect(drafts().readDraft("mine")).toBe("this tab, edited");
  });

  // Storage is outside the app's control: an older build, an extension or a
  // hand edit can leave valid JSON in the wrong shape, and that must not break
  // the composer — a malformed entry is dropped, a well-formed one survives.
  test("a malformed stored draft map loads as no drafts instead of breaking the composer", async () => {
    const savedAt = Date.now();
    for (const draftByTask of [null, "text", [1], { bad: null, alsoBad: { text: 3, savedAt } }]) {
      storages.localStorage.setItem(
        STORAGE_KEYS.agentDraftText,
        JSON.stringify({ state: { draftByTask }, version: 0 }),
      );
      await useAgentDraftStore.persist.rehydrate();
      expect(drafts().draftByTask).toEqual({});
      expect(drafts().readDraft("bad")).toBe("");
    }

    storages.localStorage.setItem(
      STORAGE_KEYS.agentDraftText,
      JSON.stringify({
        state: {
          draftByTask: {
            bad: null,
            good: { text: "kept", savedAt },
            huge: { text: "y".repeat(MAX_DRAFT_CHARS + 5), savedAt },
          },
        },
        version: 0,
      }),
    );
    await useAgentDraftStore.persist.rehydrate();
    expect(drafts().readDraft("good")).toBe("kept");
    expect(drafts().readDraft("huge").length).toBe(MAX_DRAFT_CHARS);
    expect(Object.keys(drafts().draftByTask).sort()).toEqual(["good", "huge"]);
    drafts().setDraft("next", "still writable");
    expect(drafts().readDraft("next")).toBe("still writable");
  });

  // A future `savedAt` (a clock set back, or storage written elsewhere) must not
  // keep a draft past the week the store promises.
  test("a stored draft dated in the future still expires a week after it is loaded", async () => {
    const now = Date.parse("2026-09-01T09:00:00Z");
    setSystemTime(new Date(now));
    storages.localStorage.setItem(
      STORAGE_KEYS.agentDraftText,
      JSON.stringify({
        state: { draftByTask: { later: { text: "from the future", savedAt: now + 365 * DAY_MS } } },
        version: 0,
      }),
    );
    await useAgentDraftStore.persist.rehydrate();
    expect(drafts().readDraft("later")).toBe("from the future");

    setSystemTime(new Date(now + DRAFT_TTL_MS + 1));
    expect(drafts().readDraft("later")).toBe("");
  });

  test("a runaway paste is capped instead of exhausting the storage quota", () => {
    drafts().setDraft("task-1", "x".repeat(MAX_DRAFT_CHARS * 2 + 7));
    expect(drafts().readDraft("task-1").length).toBe(MAX_DRAFT_CHARS);
  });

  // The drafts carry the id of the account they belong to. The admin who
  // returns from an impersonation keeps their own session, and the client's
  // chat draft is not theirs to read.
  test("a draft stamped for another account is not read; its owner still reads it", () => {
    drafts().setDraft("client-task", "the client's chat draft");
    storages.localStorage.setItem(STORAGE_KEYS.expiredSessionDraftOwner, "client-id");
    storages.localStorage.setItem(STORAGE_KEYS.cachedUser, JSON.stringify(cachedUser("admin-id")));

    expect(drafts().readDraft("client-task")).toBe("");

    // The client signs back in: the stamp is spent and the draft is theirs.
    storages.localStorage.removeItem(STORAGE_KEYS.expiredSessionDraftOwner);
    storages.localStorage.setItem(STORAGE_KEYS.cachedUser, JSON.stringify(cachedUser("client-id")));

    expect(drafts().readDraft("client-task")).toBe("the client's chat draft");
  });
});
