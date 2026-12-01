import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { parseHTML } from "linkedom";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter, useLocation } from "react-router-dom";
// biome-ignore lint/style/noRestrictedImports: bun test resolves this unit test's helpers via relative paths.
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
const { NEW_TASK_PROMPT_FILL_EVENT, readNewTaskPromptFillText } = await import("@/lib/new-task-prompt-events");
const { peekPendingStartNonce, peekPendingStartPrompt, stashPendingStartPrompt } = await import(
  "@/lib/signed-out-start"
);
const { useStartResume } = await import("../use-start-resume");

let root: Root | null = null;
let fills: string[] = [];
let search = "";
let nonce = "";

function Probe({ signedIn, loading = false }: { signedIn: boolean; loading?: boolean }) {
  useStartResume(signedIn, loading);
  search = useLocation().search;
  return null;
}

async function mount(path: string, signedIn: boolean, loading = false): Promise<void> {
  const container = installDom();
  window.addEventListener(NEW_TASK_PROMPT_FILL_EVENT, (event) => {
    const text = readNewTaskPromptFillText(event);
    if (text !== null) fills.push(text);
  });
  root = createRoot(container);
  await act(async () =>
    root?.render(
      <MemoryRouter initialEntries={[path]}>
        <Probe signedIn={signedIn} loading={loading} />
      </MemoryRouter>,
    ),
  );
}

async function rerender(path: string, signedIn: boolean, loading = false): Promise<void> {
  await act(async () =>
    root?.render(
      <MemoryRouter initialEntries={[path]}>
        <Probe signedIn={signedIn} loading={loading} />
      </MemoryRouter>,
    ),
  );
}

beforeEach(() => {
  installStoragePolyfills();
  fills = [];
  stashPendingStartPrompt("Pitch deck for a seed round");
  nonce = peekPendingStartNonce() ?? "";
});

afterEach(() => {
  if (root) act(() => root?.unmount());
  root = null;
});

describe("useStartResume", () => {
  test("a marked arrival of a signed-in visitor puts the stashed prompt in the composer, once", async () => {
    await mount(`/explore?resume=${nonce}`, true);
    expect(fills).toEqual(["Pitch deck for a seed round"]);
    expect(peekPendingStartPrompt()).toBeNull();
  });

  test("the stash text is sent even when the address names an older draft (the composer, a child, applies its ?prompt= first)", async () => {
    await mount(`/explore?prompt=Old%20account%20draft&resume=${nonce}`, true);
    expect(fills).toEqual(["Pitch deck for a seed round"]);
  });

  test("a marker that names another stash (history, a copied link) leaves a newer stash alone", async () => {
    await mount("/explore?resume=a-nonce-from-an-earlier-sign-up", true);
    expect(fills).toEqual([]);
    expect(peekPendingStartPrompt()).toBe("Pitch deck for a seed round");
  });

  test("an unmarked visit never takes the stash, so it cannot overwrite a newer draft", async () => {
    await mount("/explore", true);
    expect(fills).toEqual([]);
    expect(peekPendingStartPrompt()).toBe("Pitch deck for a seed round");
  });

  test("a marked arrival still waiting for the session takes the stash once it turns out signed in", async () => {
    await mount(`/explore?resume=${nonce}`, false, true);
    expect(fills).toEqual([]);
    await rerender(`/explore?resume=${nonce}`, true, false);
    expect(fills).toEqual(["Pitch deck for a seed round"]);
  });

  test("a page that settled signed out was not the marked arrival: a sign-in reaching it from another tab leaves the stash", async () => {
    await mount(`/explore?resume=${nonce}`, false, false);
    await rerender(`/explore?resume=${nonce}`, true, false);
    expect(fills).toEqual([]);
    expect(peekPendingStartPrompt()).toBe("Pitch deck for a seed round");
  });

  test("a newer stash survives an older marker still in the address", async () => {
    await mount(`/explore?resume=${nonce}`, true);
    stashPendingStartPrompt("A newer prompt");
    await rerender(`/explore?resume=${nonce}`, true, true);
    await rerender(`/explore?resume=${nonce}`, true, false);
    expect(fills).toEqual(["Pitch deck for a seed round"]);
    expect(peekPendingStartPrompt()).toBe("A newer prompt");
  });

  test("a page that was waiting for the session, found no one signed in and is reached by a sign-in from another tab leaves the stash", async () => {
    await mount(`/explore?resume=${nonce}`, false, true);
    await rerender(`/explore?resume=${nonce}`, false, false);
    await rerender(`/explore?resume=${nonce}`, true, false);
    expect(fills).toEqual([]);
    expect(peekPendingStartPrompt()).toBe("Pitch deck for a seed round");
  });

  test("it only reads the address: it writes nothing, so it cannot race the composer's removal of ?prompt=", async () => {
    await mount(`/explore?prompt=Old&resume=${nonce}`, true);
    expect(search).toBe(`?prompt=Old&resume=${nonce}`);
  });
});
