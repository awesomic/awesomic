import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { parseHTML } from "linkedom";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter, useLocation } from "react-router-dom";
import { installStoragePolyfills } from "../../../test-utils/storage-polyfill";

function installDom(): HTMLElement {
  const dom = parseHTML("<!doctype html><html><body><div id='root'></div></body></html>");
  Object.assign(globalThis, {
    document: dom.document,
    window: dom.window,
    navigator: dom.window.navigator,
    CustomEvent: dom.window.CustomEvent,
    Event: dom.window.Event,
    HTMLElement: dom.window.HTMLElement,
    IS_REACT_ACT_ENVIRONMENT: true,
  });
  return dom.document.getElementById("root") as unknown as HTMLElement;
}

installDom();
installStoragePolyfills();
const { peekPendingStartPrompt } = await import("@/lib/signed-out-start");
const { STORAGE_KEYS } = await import("@/lib/storage-keys");
const { SignedOutExploreHeader } = await import("../signed-out-explore-header");

let root: Root | null = null;
let pathname = "/explore";
let search = "";

function Where() {
  const location = useLocation();
  pathname = location.pathname;
  search = location.search;
  return null;
}

async function mount(entry = "/explore"): Promise<HTMLElement> {
  const container = installDom();
  root = createRoot(container);
  await act(async () =>
    root?.render(
      <MemoryRouter initialEntries={[entry]}>
        <SignedOutExploreHeader />
        <Where />
      </MemoryRouter>,
    ),
  );
  return container;
}

function link(container: HTMLElement, label: string): HTMLElement {
  const found = Array.from(container.querySelectorAll("a")).find((a) => a.textContent === label);
  if (!found) throw new Error(`no link ${label}`);
  return found as unknown as HTMLElement;
}

async function fire(el: HTMLElement, type: string, init: Record<string, unknown>): Promise<boolean> {
  // linkedom has no MouseEvent: a plain Event carrying the fields the handlers read.
  const event = Object.assign(new window.Event(type, { bubbles: true, cancelable: true }), {
    button: 0,
    metaKey: false,
    ctrlKey: false,
    shiftKey: false,
    altKey: false,
    ...init,
  });
  await act(async () => {
    el.dispatchEvent(event);
  });
  return !event.defaultPrevented;
}

beforeEach(() => {
  installStoragePolyfills();
  localStorage.setItem(STORAGE_KEYS.newTaskDraftText, "A typed prompt");
  pathname = "/explore";
});

afterEach(async () => {
  await act(async () => root?.unmount());
  root = null;
});

describe("SignedOutExploreHeader", () => {
  test("a plain click stashes the prompt and opens the auth page in this tab", async () => {
    const container = await mount();
    const notCancelled = await fire(link(container, "Start creating"), "click", { button: 0 });
    expect(notCancelled).toBe(false);
    expect(peekPendingStartPrompt()).toBe("A typed prompt");
    expect(pathname).toBe("/signup");
  });

  for (const label of ["Sign in", "Start creating"]) {
    for (const [name, modifier] of [
      ["Ctrl-click", { ctrlKey: true }],
      ["Cmd-click", { metaKey: true }],
    ] as const) {
      test(`${name} on "${label}" stashes the prompt and leaves the new-tab behaviour native`, async () => {
        const container = await mount();
        const notCancelled = await fire(link(container, label), "click", { button: 0, ...modifier });
        expect(notCancelled).toBe(true);
        expect(peekPendingStartPrompt()).toBe("A typed prompt");
        expect(pathname).toBe("/explore");
      });
    }

    test(`a middle click on "${label}" stashes the prompt without cancelling it`, async () => {
      const container = await mount();
      const notCancelled = await fire(link(container, label), "auxclick", { button: 1 });
      expect(notCancelled).toBe(true);
      expect(peekPendingStartPrompt()).toBe("A typed prompt");
      expect(pathname).toBe("/explore");
    });
  }

  test("a Match Now link's task type and talent come back to Explore after sign-up", async () => {
    const container = await mount("/explore?task_type=mobile-app&preferred_talent=jordan.p&talentId=4821&mkt_vid=v1");
    expect(link(container, "Sign in").getAttribute("href")).toContain(
      "returnTo=%2Fexplore%3Ftask_type%3Dmobile-app%26preferred_talent%3Djordan.p%26talentId%3D4821",
    );
    await fire(link(container, "Start creating"), "click", { button: 0 });
    expect(pathname).toBe("/signup");
    expect(new URLSearchParams(search).get("returnTo")).toBe(
      "/explore?task_type=mobile-app&preferred_talent=jordan.p&talentId=4821",
    );
  });

  test("a context-menu open-in-new-tab also finds the prompt stashed", async () => {
    const container = await mount();
    await fire(link(container, "Sign in"), "contextmenu", { button: 2 });
    expect(peekPendingStartPrompt()).toBe("A typed prompt");
  });

  test("a new-tab open with nothing typed keeps no stale prompt", async () => {
    const container = await mount();
    localStorage.setItem(STORAGE_KEYS.newTaskDraftText, "");
    await fire(link(container, "Start creating"), "auxclick", { button: 1 });
    expect(peekPendingStartPrompt()).toBeNull();
  });
});
