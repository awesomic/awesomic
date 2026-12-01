/**
 * "/" lands an account that has started a chat on Recents, and a brand-new
 * one on New. These drive the hook the studio root uses: a returning account
 * answers from its cached chats with no request, anyone else is answered by one
 * own-chat row, and a failed read never claims the account is new.
 */

import { afterAll, afterEach, beforeEach, describe, expect, mock, spyOn, test } from "bun:test";
import { parseHTML } from "linkedom";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { installStoragePolyfills } from "../../test-utils/storage-polyfill";

installStoragePolyfills();

const dom = parseHTML("<!doctype html><html><body><div id='root'></div></body></html>");
const g = globalThis as unknown as Record<string, unknown>;
const originalGlobals = {
  window: g.window,
  document: g.document,
  navigator: g.navigator,
  IS_REACT_ACT_ENVIRONMENT: g.IS_REACT_ACT_ENVIRONMENT,
};
g.window = dom.window;
g.document = dom.document;
g.navigator = dom.window.navigator;
g.IS_REACT_ACT_ENVIRONMENT = true;

import * as tasksApi from "../../api/tasks";
import type { ServerTask } from "../../api/types";
import { useAuthStore } from "../../stores/auth-store";
import { resetLiveAuthenticatedState } from "../../stores/authenticated-state-registry";
import { type Task, useTaskStore } from "../../stores/task-store";
import {
  newChatNavigation,
  newChatPath,
  rememberOwnChatRead,
  startOwnChatRead,
  useRecheckEmptyAccount,
} from "../new-chat-destination";
import { studioLandingPath, useStudioLanding } from "../studio-home";

type StudioLanding = ReturnType<typeof useStudioLanding>;

const USER_ID = "user-1";

let fetchSpy: ReturnType<typeof spyOn> | null = null;
let root: Root | null = null;
let warnSpy: ReturnType<typeof spyOn> | null = null;

function cachedTask(createdBy: string | null): Task {
  return { id: `task-${createdBy}`, createdBy } as Task;
}

function stubOwnChats(rows: number, createdBy: string = USER_ID): unknown[] {
  const requests: unknown[] = [];
  fetchSpy = spyOn(tasksApi, "fetchTaskPage").mockImplementation(
    mock(async (options?: unknown) => {
      requests.push(options);
      const tasks = Array.from({ length: rows }, (_, i) => ({ id: `own-${i}`, createdBy }) as unknown as ServerTask);
      return { tasks, nextCursor: null, previewBackfillScheduled: 0 };
    }) as unknown as typeof tasksApi.fetchTaskPage,
  );
  return requests;
}

async function renderLanding(userId: string | null): Promise<() => StudioLanding> {
  const seen: { current: StudioLanding } = { current: null };
  function Probe() {
    seen.current = useStudioLanding(userId);
    return null;
  }
  await act(async () => {
    root = createRoot(dom.document.getElementById("root") as unknown as Element);
    root.render(<Probe />);
  });
  return () => seen.current;
}

beforeEach(() => {
  useTaskStore.setState({ tasks: [] });
  resetLiveAuthenticatedState();
  useAuthStore.setState({ user: { id: USER_ID } as never });
});

afterEach(async () => {
  if (root) {
    const local = root;
    await act(async () => {
      local.unmount();
    });
    root = null;
  }
  fetchSpy?.mockRestore();
  fetchSpy = null;
  warnSpy?.mockRestore();
  warnSpy = null;
  useTaskStore.setState({ tasks: [] });
  useAuthStore.setState({ user: null });
});

afterAll(() => {
  // Other lib suites assume a window-less runtime; do not leak this DOM into them.
  for (const [key, value] of Object.entries(originalGlobals)) {
    if (value === undefined) delete g[key];
    else g[key] = value;
  }
});

describe("studio home landing", () => {
  test("a returning account lands on Recents from its own cached chat with no request", async () => {
    const requests = stubOwnChats(0);
    useTaskStore.setState({ tasks: [cachedTask("teammate"), cachedTask(USER_ID)] });

    const landing = await renderLanding(USER_ID);

    expect(landing()).toBe("/recents?in=chats");
    expect(requests).toHaveLength(0);
  });

  test("a teammate's cached chat is not the account's own: it reads one own-chat page and lands on New", async () => {
    const requests = stubOwnChats(0);
    useTaskStore.setState({ tasks: [cachedTask("teammate")] });

    const landing = await renderLanding(USER_ID);

    expect(requests).toEqual([{ scope: "mine", creator: USER_ID, limit: 1 }]);
    expect(landing()).toBe("/explore");
  });

  test("an account whose chats are not cached still lands on Recents", async () => {
    stubOwnChats(1);

    const landing = await renderLanding(USER_ID);

    expect(landing()).toBe("/recents?in=chats");
  });

  test("a failed read lands on Recents, which shows the error, rather than calling the account new", async () => {
    warnSpy = spyOn(console, "warn").mockImplementation(() => {});
    fetchSpy = spyOn(tasksApi, "fetchTaskPage").mockImplementation(
      mock(async () => {
        throw new Error("network down");
      }) as unknown as typeof tasksApi.fetchTaskPage,
    );

    const landing = await renderLanding(USER_ID);

    expect(landing()).toBe("/recents?in=chats");
    expect(warnSpy).toHaveBeenCalledTimes(1);
  });

  test("the landing rule: own chats decide Chats' Recents or New", () => {
    expect(studioLandingPath({ hasOwnChat: true })).toBe("/recents?in=chats");
    expect(studioLandingPath({ hasOwnChat: false })).toBe("/explore");
  });

  test("no account means no read and no landing", async () => {
    const requests = stubOwnChats(0);

    const landing = await renderLanding(null);

    expect(landing()).toBeNull();
    expect(requests).toHaveLength(0);
  });

  test("New chat opens Recents for an account with a cached chat of its own", () => {
    useTaskStore.setState({ tasks: [cachedTask(USER_ID)] });

    expect(newChatPath()).toBe("/recents");
  });

  test("New chat opens Explore once the read found no chat of the account's own", async () => {
    stubOwnChats(0);
    await renderLanding(USER_ID);

    expect(newChatPath()).toBe("/explore");
    // From Explore itself the press replaces the entry; from elsewhere it pushes.
    expect(newChatNavigation("/explore")[1].replace).toBe(true);
    expect(newChatNavigation("/recents")[1].replace).toBe(false);
  });

  test("the first chat flips New chat to Recents without another read", async () => {
    stubOwnChats(0);
    await renderLanding(USER_ID);
    expect(newChatPath()).toBe("/explore");

    useTaskStore.setState({ tasks: [cachedTask(USER_ID)] });

    expect(newChatPath()).toBe("/recents");
  });

  test("New chat opens Recents while the read is pending, after a failed read, and for another account", async () => {
    expect(newChatPath()).toBe("/recents");

    stubOwnChats(0);
    await renderLanding(USER_ID);
    expect(newChatPath()).toBe("/explore");

    useAuthStore.setState({ user: { id: "user-2" } as never });
    expect(newChatPath()).toBe("/recents");
  });

  test("a failed read does not call the account new for New chat either", async () => {
    warnSpy = spyOn(console, "warn").mockImplementation(() => {});
    fetchSpy = spyOn(tasksApi, "fetchTaskPage").mockImplementation(
      mock(async () => {
        throw new Error("network down");
      }) as unknown as typeof tasksApi.fetchTaskPage,
    );
    await renderLanding(USER_ID);

    expect(newChatPath()).toBe("/recents");
  });

  test("a first chat made without touching the task cache flips New chat to Recents on the next route change", async () => {
    stubOwnChats(0);
    await renderLanding(USER_ID);
    expect(newChatPath()).toBe("/explore");

    // The chat now exists on the server; the route change to its page re-reads the account.
    fetchSpy?.mockRestore();
    const requests = stubOwnChats(1);
    function Recheck({ pathname }: { pathname: string }) {
      useRecheckEmptyAccount(pathname);
      return null;
    }
    const local = root as Root;
    await act(async () => {
      local.render(<Recheck pathname="/explore" />);
    });
    expect(requests).toHaveLength(0);
    await act(async () => {
      local.render(<Recheck pathname="/tasks/task-1" />);
    });

    expect(requests).toHaveLength(1);
    expect(newChatPath()).toBe("/recents");

    await act(async () => {
      local.render(<Recheck pathname="/recents" />);
    });
    // Its chat is not in the task cache yet, so the next route change confirms it once more.
    expect(requests).toHaveLength(2);
    expect(newChatPath()).toBe("/recents");
  });

  test("an account that already has a chat never re-reads on a route change", async () => {
    const requests = stubOwnChats(1);
    useTaskStore.setState({ tasks: [cachedTask(USER_ID)] });
    function Recheck({ pathname }: { pathname: string }) {
      useRecheckEmptyAccount(pathname);
      return null;
    }
    await act(async () => {
      root = createRoot(dom.document.getElementById("root") as unknown as Element);
      root.render(<Recheck pathname="/tasks/task-1" />);
    });
    await act(async () => {
      (root as Root).render(<Recheck pathname="/recents" />);
    });

    expect(requests).toHaveLength(0);
  });

  test("an account whose first read failed is read again on the next route change, and an empty one lands on Explore", async () => {
    warnSpy = spyOn(console, "warn").mockImplementation(() => {});
    fetchSpy = spyOn(tasksApi, "fetchTaskPage").mockImplementation(
      mock(async () => {
        throw new Error("network down");
      }) as unknown as typeof tasksApi.fetchTaskPage,
    );
    await renderLanding(USER_ID);
    expect(newChatPath()).toBe("/recents");

    fetchSpy.mockRestore();
    const requests = stubOwnChats(0);
    function Recheck({ pathname }: { pathname: string }) {
      useRecheckEmptyAccount(pathname);
      return null;
    }
    const local = root as Root;
    await act(async () => {
      local.unmount();
      root = createRoot(dom.document.getElementById("root") as unknown as Element);
      root.render(<Recheck pathname="/explore" />);
    });
    await act(async () => {
      (root as Root).render(<Recheck pathname="/recents" />);
    });

    expect(requests).toHaveLength(1);
    expect(newChatPath()).toBe("/explore");
  });

  test("an older 'no chat' answer never overwrites a newer 'has a chat'", () => {
    const older = startOwnChatRead();
    const newer = startOwnChatRead();
    rememberOwnChatRead(USER_ID, true, newer);
    rememberOwnChatRead(USER_ID, false, older);

    expect(newChatPath()).toBe("/recents");
  });

  test("a newer empty answer replaces 'has a chat' once the last chat is deleted", () => {
    rememberOwnChatRead(USER_ID, true, startOwnChatRead());
    expect(newChatPath()).toBe("/recents");
    rememberOwnChatRead(USER_ID, false, startOwnChatRead());

    expect(newChatPath()).toBe("/explore");
  });

  test("a late answer for an account that is no longer on screen does not overwrite the current account's", async () => {
    let releaseA: (() => void) | null = null;
    const answers: Record<string, boolean> = { "user-a": true, "user-b": false };
    fetchSpy = spyOn(tasksApi, "fetchTaskPage").mockImplementation(
      mock(async (options?: { creator?: string }) => {
        const creator = options?.creator ?? "";
        if (creator === "user-a") await new Promise<void>((resolve) => (releaseA = resolve));
        const tasks = answers[creator] ? [{ id: "own", createdBy: creator } as unknown as ServerTask] : [];
        return { tasks, nextCursor: null, previewBackfillScheduled: 0 };
      }) as unknown as typeof tasksApi.fetchTaskPage,
    );
    function Landing({ userId }: { userId: string }) {
      useStudioLanding(userId);
      return null;
    }
    await act(async () => {
      root = createRoot(dom.document.getElementById("root") as unknown as Element);
      root.render(<Landing userId="user-a" />);
    });
    useAuthStore.setState({ user: { id: "user-b" } as never });
    await act(async () => {
      (root as Root).render(<Landing userId="user-b" />);
    });
    expect(newChatPath()).toBe("/explore");

    await act(async () => {
      (releaseA as (() => void) | null)?.();
    });

    expect(newChatPath()).toBe("/explore");
  });
});
