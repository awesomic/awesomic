import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { STORAGE_KEYS } from "../../../lib/storage-keys";
import {
  fileIdentity,
  newChatStartErrorMessage,
  persistPromptDraft,
  readStoredPromptDraft,
} from "../new-chat-draft-helpers";

const DRAFT_KEY = STORAGE_KEYS.newTaskDraftText;

function mapStorage(overrides: Partial<Storage> = {}): Storage {
  const store = new Map<string, string>();
  return {
    getItem: (key) => store.get(key) ?? null,
    setItem: (key, value) => {
      store.set(key, value);
    },
    removeItem: (key) => {
      store.delete(key);
    },
    clear: () => store.clear(),
    key: (index) => [...store.keys()][index] ?? null,
    get length() {
      return store.size;
    },
    ...overrides,
  } as Storage;
}

let previousWindow: unknown;
let previousLocalStorage: unknown;

beforeEach(() => {
  previousWindow = Reflect.get(globalThis, "window");
  previousLocalStorage = Reflect.get(globalThis, "localStorage");
});

afterEach(() => {
  Reflect.set(globalThis, "window", previousWindow);
  Reflect.set(globalThis, "localStorage", previousLocalStorage);
});

function installStorage(storage: Storage) {
  Reflect.set(globalThis, "window", { localStorage: storage } as unknown as Window);
  // The draft helpers read the same storage the auth code does.
  Reflect.set(globalThis, "localStorage", storage);
}

describe("fileIdentity", () => {
  test("returns null for a missing file", () => {
    expect(fileIdentity(null)).toBeNull();
    expect(fileIdentity(undefined)).toBeNull();
  });

  test("assigns a stable identity per File instance and distinct ids across files", () => {
    const a = new File(["a"], "a.txt");
    const b = new File(["b"], "b.txt");

    const firstA = fileIdentity(a);
    expect(firstA).not.toBeNull();
    expect(fileIdentity(a)).toBe(firstA); // same instance → same id

    const firstB = fileIdentity(b);
    expect(firstB).not.toBe(firstA); // different instance → different id
    expect(fileIdentity(a)).toBe(firstA); // earlier id is not disturbed
  });
});

describe("readStoredPromptDraft / persistPromptDraft", () => {
  test("round-trips a trimmed draft through storage", () => {
    installStorage(mapStorage());
    persistPromptDraft("  hello world  ", "user-a");
    expect(window.localStorage.getItem(DRAFT_KEY)).toBe("hello world");
    expect(readStoredPromptDraft("user-a")).toBe("hello world");
  });

  test("clears the key when the draft is empty or whitespace", () => {
    const storage = mapStorage();
    installStorage(storage);
    storage.setItem(DRAFT_KEY, "stale");
    persistPromptDraft("   ", "user-a");
    expect(window.localStorage.getItem(DRAFT_KEY)).toBeNull();
    expect(readStoredPromptDraft("user-a")).toBe("");
  });

  test("reads an empty string when nothing is stored", () => {
    installStorage(mapStorage());
    expect(readStoredPromptDraft("user-a")).toBe("");
  });

  test("a draft stamped for another account is not read; its owner still reads it", () => {
    const storage = mapStorage();
    installStorage(storage);
    storage.setItem(DRAFT_KEY, "the client's prompt");
    storage.setItem(STORAGE_KEYS.expiredSessionDraftOwner, "client-id");

    expect(readStoredPromptDraft("client-id")).toBe("the client's prompt");
    expect(readStoredPromptDraft("admin-id")).toBe("");
    expect(readStoredPromptDraft(null)).toBe("");
  });

  test("writing the draft claims it for the writer, so it still goes back to them", () => {
    const storage = mapStorage();
    installStorage(storage);
    storage.setItem(STORAGE_KEYS.expiredSessionDraftOwner, "client-id");

    persistPromptDraft("the admin's own prompt", "admin-id");

    expect(storage.getItem(STORAGE_KEYS.expiredSessionDraftOwner)).toBe("admin-id");
    expect(readStoredPromptDraft("admin-id")).toBe("the admin's own prompt");
    expect(readStoredPromptDraft("client-id")).toBe("");
  });

  test("an empty composer does not erase another account's draft", () => {
    const storage = mapStorage();
    installStorage(storage);
    storage.setItem(DRAFT_KEY, "the client's prompt");
    storage.setItem(STORAGE_KEYS.expiredSessionDraftOwner, "client-id");

    persistPromptDraft("   ", "admin-id");

    expect(storage.getItem(DRAFT_KEY)).toBe("the client's prompt");
  });

  test("stays resilient when storage access throws", () => {
    installStorage(
      mapStorage({
        getItem: () => {
          throw new Error("blocked");
        },
        setItem: () => {
          throw new Error("blocked");
        },
        removeItem: () => {
          throw new Error("blocked");
        },
      }),
    );
    expect(readStoredPromptDraft("user-a")).toBe("");
    expect(() => persistPromptDraft("anything", "user-a")).not.toThrow();
  });
});

describe("newChatStartErrorMessage", () => {
  test("a client timeout says the server was too slow, not 'signal is aborted without reason'", () => {
    const aborted = new DOMException("signal is aborted without reason", "AbortError");
    expect(newChatStartErrorMessage(aborted)).toBe(
      "The server took too long to answer, so the chat was not started. Try again in a moment.",
    );
  });

  test("a server error keeps its own message", () => {
    expect(newChatStartErrorMessage(new Error("This project is busy right now"))).toBe(
      "This project is busy right now",
    );
    expect(newChatStartErrorMessage("x")).toBe("unknown");
  });
});
