import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { parseHTML } from "linkedom";
import { Activity, act, StrictMode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter, useNavigate } from "react-router-dom";
import { rememberOwnChatRead, startOwnChatRead } from "../../lib/new-chat-destination";
import {
  consumeNewTaskPromptFocusRequest,
  NEW_TASK_PROMPT_FOCUS_EVENT,
  requestNewTaskPromptFocus,
} from "../../lib/new-task-prompt-events";
import { useAuthStore } from "../../stores/auth-store";
import { resetLiveAuthenticatedState } from "../../stores/authenticated-state-registry";
import { useNewChatArrival } from "../use-new-chat-arrival";

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | null = null;
let scrolls = 0;
let focuses = 0;
let pressed = false;
let go: ((to: string, state?: unknown) => void) | null = null;

function countScroll() {
  scrolls += 1;
}
function countFocus() {
  focuses += 1;
}

function Harness({
  disabled,
  launcherDestination,
  destinationPath,
}: {
  disabled: boolean;
  launcherDestination: boolean;
  destinationPath?: string;
}) {
  pressed = useNewChatArrival({ scrollToTop: countScroll, disabled, launcherDestination, destinationPath });
  const navigate = useNavigate();
  go = (to, state) => navigate(to, { state });
  return null;
}

type Entries = Array<string | { pathname: string; state: unknown }>;
let shown: {
  entries: Entries;
  disabled: boolean;
  strict: boolean;
  launcherDestination: boolean;
  destinationPath?: string;
} | null = null;

function show(hidden: boolean) {
  if (!shown) throw new Error("render first");
  const { entries, disabled, strict, launcherDestination, destinationPath } = shown;
  const page = (
    <MemoryRouter initialEntries={entries} initialIndex={entries.length - 1}>
      <Activity mode={hidden ? "hidden" : "visible"}>
        <Harness disabled={disabled} launcherDestination={launcherDestination} destinationPath={destinationPath} />
      </Activity>
    </MemoryRouter>
  );
  return act(async () => {
    root?.render(strict ? <StrictMode>{page}</StrictMode> : page);
    await Promise.resolve();
  });
}

async function render(
  entries: Entries,
  disabled = false,
  strict = false,
  launcherDestination = true,
  destinationPath?: string,
) {
  const { document, window } = parseHTML("<!doctype html><html><body><div id='root'></div></body></html>");
  // linkedom dispatches only its own events, so the page code must build them from its window too.
  Object.assign(globalThis, {
    document,
    window,
    HTMLElement: window.HTMLElement,
    navigator: window.navigator,
    CustomEvent: window.CustomEvent,
  });
  (window as unknown as { setTimeout: typeof setTimeout }).setTimeout = setTimeout;
  (window as unknown as { clearTimeout: typeof clearTimeout }).clearTimeout = clearTimeout;
  window.addEventListener(NEW_TASK_PROMPT_FOCUS_EVENT, countFocus);
  root = createRoot(document.getElementById("root") as unknown as HTMLElement);
  shown = { entries, disabled, strict, launcherDestination, destinationPath };
  await show(false);
}
const settle = () => act(async () => void (await new Promise((resolve) => setTimeout(resolve, 160))));

describe("useNewChatArrival", () => {
  beforeEach(() => {
    scrolls = 0;
    focuses = 0;
    pressed = false;
  });
  afterEach(async () => {
    if (root) await act(async () => root?.unmount());
    root = null;
  });

  test("a New chat press scrolls to the top and focuses the prompt", async () => {
    await render(["/projects", "/recents"]);
    await act(async () => go?.("/recents", { newTask: true }));
    await settle();
    expect(pressed).toBe(true);
    expect(scrolls).toBe(1);
    expect(focuses).toBe(1);
  });

  test("pressing it again while already on Recents fires again", async () => {
    await render(["/recents"]);
    await act(async () => go?.("/recents", { newTask: true }));
    await settle();
    await act(async () => go?.("/recents", { newTask: true }));
    await settle();
    expect(scrolls).toBe(2);
    expect(focuses).toBe(2);
  });

  test("Back to a Recents entry that carried the press keeps the user's place", async () => {
    await render([{ pathname: "/recents", state: { newTask: true } }]);
    await settle();
    expect(pressed).toBe(false);
    expect(scrolls).toBe(0);
    expect(focuses).toBe(0);
  });

  test("a phone scrolls but never focuses", async () => {
    await render(["/projects", "/recents"], true);
    await act(async () => go?.("/recents", { newTask: true }));
    await settle();
    expect(scrolls).toBe(1);
    expect(focuses).toBe(0);
  });

  test("a tab opened from the launcher is focused once the page mounts", async () => {
    requestNewTaskPromptFocus(Date.now(), null);
    await render(["/recents"]);
    await settle();
    expect(focuses).toBe(1);
    expect(scrolls).toBe(1);
    // The page knows it began a chat, so it can skip restoring an old scroll position.
    expect(pressed).toBe(true);
  });

  test("a request made while the page is already on screen is claimed at once and leaves nothing behind", async () => {
    await render(["/recents"]);
    await act(async () => requestNewTaskPromptFocus(Date.now(), window));
    await settle();
    expect(focuses).toBe(1);
    expect(consumeNewTaskPromptFocusRequest()).toBe(false);
  });

  test("a request made while the page is on screen marks it as a New chat arrival, so a loading list stays at the top", async () => {
    await render(["/recents"]);
    expect(pressed).toBe(false);
    await act(async () => requestNewTaskPromptFocus(Date.now(), window));
    await settle();
    expect(pressed).toBe(true);
  });

  test("on a phone the launcher's request is spent, so a later visit still restores its scroll position", async () => {
    requestNewTaskPromptFocus(Date.now(), null);
    await render(["/recents"], true);
    await settle();
    expect(pressed).toBe(true);
    expect(focuses).toBe(0);
    expect(consumeNewTaskPromptFocusRequest()).toBe(false);
  });

  test("showing the tab again after a press is not a second New chat", async () => {
    await render(["/projects", "/recents"]);
    await act(async () => go?.("/recents", { newTask: true }));
    await settle();
    expect(scrolls).toBe(1);
    expect(focuses).toBe(1);
    await show(true);
    await show(false);
    await settle();
    expect(scrolls).toBe(1);
    expect(focuses).toBe(1);
  });

  test("a launcher request on an already open page scrolls it to the top", async () => {
    await render(["/recents"]);
    await act(async () => requestNewTaskPromptFocus(Date.now(), window));
    await settle();
    expect(scrolls).toBe(1);
    expect(focuses).toBe(1);
  });

  test("another view of the route (the Chats list) leaves the launcher's request, and its scroll, alone", async () => {
    await render(["/recents"], false, false, false);
    await act(async () => requestNewTaskPromptFocus(Date.now(), window));
    await settle();
    expect(scrolls).toBe(0);
    expect(focuses).toBe(0);
    expect(pressed).toBe(false);
    expect(consumeNewTaskPromptFocusRequest()).toBe(true);
  });

  test("an account with no chat yet: Explore claims the launcher's request and Recents leaves it alone", async () => {
    useAuthStore.setState({ user: { id: "user-1" } as never });
    rememberOwnChatRead("user-1", false, startOwnChatRead());
    try {
      await render(["/recents"]);
      await act(async () => requestNewTaskPromptFocus(Date.now(), window));
      await settle();
      expect(scrolls).toBe(0);
      expect(focuses).toBe(0);
      expect(consumeNewTaskPromptFocusRequest()).toBe(true);

      await act(async () => root?.unmount());
      root = null;
      await render(["/explore"], false, false, true, "/explore");
      await act(async () => requestNewTaskPromptFocus(Date.now(), window));
      await settle();
      expect(scrolls).toBe(1);
      expect(focuses).toBe(1);
    } finally {
      useAuthStore.setState({ user: null });
      resetLiveAuthenticatedState();
    }
  });

  test("a request stays with the page the launcher opened, even if the answer changes before that page mounts", async () => {
    useAuthStore.setState({ user: { id: "user-1" } as never });
    try {
      // Made while the answer was unknown: the launcher opened Recents.
      requestNewTaskPromptFocus(Date.now(), null, "/recents");
      // The empty answer lands before the lazily loaded Recents page mounts.
      rememberOwnChatRead("user-1", false, startOwnChatRead());
      await render(["/recents"]);
      await settle();
      expect(scrolls).toBe(1);
      expect(focuses).toBe(1);
      // The first render already knows this visit is a New chat arrival, so the saved scroll is not restored over it.
      expect(pressed).toBe(true);
    } finally {
      useAuthStore.setState({ user: null });
      resetLiveAuthenticatedState();
    }
  });

  test("an account with a chat: Explore kept in a hidden tab leaves the launcher's request to Recents", async () => {
    await render(["/explore"], false, false, true, "/explore");
    await act(async () => requestNewTaskPromptFocus(Date.now(), window));
    await settle();
    expect(scrolls).toBe(0);
    expect(focuses).toBe(0);
    expect(consumeNewTaskPromptFocusRequest()).toBe(true);
  });

  test("an effect that re-runs before the focus fires does not lose the request", async () => {
    requestNewTaskPromptFocus(Date.now(), null);
    await render(["/recents"], false, true);
    await settle();
    expect(focuses).toBe(1);
  });

  test("a page left before its focus fires takes the request with it, so a later visit is not a New chat", async () => {
    requestNewTaskPromptFocus(Date.now(), null);
    await render(["/recents"]);
    await act(async () => root?.unmount());
    root = null;
    await settle();
    expect(focuses).toBe(0);
    expect(consumeNewTaskPromptFocusRequest()).toBe(false);
  });

  test("without a press or a request the page does not take focus", async () => {
    await render(["/recents"]);
    await settle();
    expect(focuses).toBe(0);
  });
});
