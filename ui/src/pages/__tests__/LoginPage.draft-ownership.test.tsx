/**
 * The sign-in destination, and the draft it carries.
 *
 * The drafts carry the id of the account they belong to, and the destination is
 * read for the account signing in. The social sign-in builds that URL before
 * anyone has signed in, which is where a raw read of the stored draft would
 * hand the next account a draft that is not theirs.
 *
 * The real page and the real store; only the admission policy is stubbed, so
 * the page renders the sign-in options a browser shows.
 */
import { afterAll, afterEach, describe, expect, mock, spyOn, test } from "bun:test";
import { parseHTML } from "linkedom";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { installStoragePolyfills } from "../../test-utils/storage-polyfill";

// The DOM harness replaces these globals; a neighbour that branches on their
// presence must not see ours, so they go back afterwards. The snapshot is taken
// before the storage polyfills are installed, so the restore puts back what the
// run had — not this file's polyfill.
const REPLACED_GLOBALS = [
  "window",
  "document",
  "HTMLElement",
  "HTMLButtonElement",
  "SVGElement",
  "Element",
  "Node",
  "Event",
  "IS_REACT_ACT_ENVIRONMENT",
  "localStorage",
  "sessionStorage",
] as const;
const originalGlobals = REPLACED_GLOBALS.map((key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)] as const);

const storages = installStoragePolyfills();

const admission = await import("../../lib/internal-admission");
const { STORAGE_KEYS } = await import("@/lib/storage-keys");
const { LoginPage } = await import("../LoginPage");

// A marker with no spaces: the URL encodes the draft twice (the draft, then the
// `return_to`), so a readable marker would not survive the encoding.
const DRAFT_TOKEN = "CLIENTS_UNSENT_PROMPT";

let root: Root | null = null;

function setupDom(): HTMLElement {
  const { window } = parseHTML("<!doctype html><html><body><div id='root'></div></body></html>");
  Object.assign(globalThis, {
    window,
    document: window.document,
    HTMLElement: window.HTMLElement,
    HTMLButtonElement: window.HTMLButtonElement,
    SVGElement: window.SVGElement,
    Element: window.Element,
    Node: window.Node,
    Event: window.Event,
    IS_REACT_ACT_ENVIRONMENT: true,
  });
  // The page reads the storage the way the browser does, through `window`.
  Object.defineProperty(window, "localStorage", { value: storages.localStorage, configurable: true, writable: true });
  const container = window.document.getElementById("root");
  if (!container) throw new Error("missing root");
  root = createRoot(container);
  return container as unknown as HTMLElement;
}

async function renderSignInPage(): Promise<HTMLElement> {
  spyOn(admission, "useInternalAdmissionMode").mockReturnValue("public");
  const container = setupDom();
  await act(async () => {
    root?.render(
      <MemoryRouter initialEntries={["/login"]}>
        <LoginPage />
      </MemoryRouter>,
    );
    await Promise.resolve();
    await Promise.resolve();
  });
  return container;
}

/** Where the social sign-in sends the person back to. */
function socialSignInHref(container: HTMLElement): string {
  const anchor = container.querySelector('[data-testid="social-login-google"]');
  return anchor?.getAttribute("href") ?? "";
}

afterEach(() => {
  if (root) act(() => root?.unmount());
  root = null;
  mock.restore();
  storages.localStorage.clear();
});

afterAll(() => {
  for (const [key, descriptor] of originalGlobals) {
    if (descriptor) Object.defineProperty(globalThis, key, descriptor);
    else delete (globalThis as Record<string, unknown>)[key];
  }
});

describe("the sign-in destination", () => {
  // The drafts carry the id of the account they belong to. The social provider
  // resolves the account, so the URL it is given cannot know who will sign in:
  // it never carries the stored draft.
  test("does not carry another account's draft into the social sign-in", async () => {
    storages.localStorage.setItem(STORAGE_KEYS.newTaskDraftText, DRAFT_TOKEN);
    storages.localStorage.setItem(STORAGE_KEYS.expiredSessionDraftOwner, "client-id");

    const container = await renderSignInPage();

    expect(socialSignInHref(container)).not.toContain(DRAFT_TOKEN);
  });

  test("does not carry an unclaimed draft into the social sign-in either", async () => {
    storages.localStorage.setItem(STORAGE_KEYS.newTaskDraftText, DRAFT_TOKEN);

    const container = await renderSignInPage();

    expect(socialSignInHref(container)).not.toContain(DRAFT_TOKEN);
  });
});
