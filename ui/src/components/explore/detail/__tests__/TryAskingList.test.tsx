import { afterEach, describe, expect, test } from "bun:test";
import { parseHTML } from "linkedom";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter, useLocation } from "react-router-dom";
import { installStoragePolyfills } from "../../../../test-utils/storage-polyfill";

installStoragePolyfills();

const { TryAskingList } = await import("../TryAskingList");
const { useComposerAttachmentStore } = await import("../../../../stores/composer-attachment-store");
const { NEW_TASK_PROMPT_FILL_EVENT, readNewTaskPromptFillText } = await import(
  "../../../../lib/new-task-prompt-events"
);

const gmail = {
  kind: "app" as const,
  ref: "gmail",
  title: "Gmail",
  preview: { kind: "logo" as const, url: "/apps/logos/gmail", poster: null },
  meta: { connected: true, appKind: "composio" as const },
};

let root: Root | null = null;
let path = "";

function Location() {
  const location = useLocation();
  path = `${location.pathname}${location.search}`;
  return null;
}

afterEach(() => {
  if (root) act(() => root?.unmount());
  root = null;
  useComposerAttachmentStore.setState({ explore: [] });
});

function render(useCases: string[]): HTMLElement {
  const { document, window } = parseHTML("<!doctype html><html><body><div id='root'></div></body></html>");
  Object.assign(globalThis, {
    document,
    window,
    navigator: window.navigator,
    CustomEvent: window.CustomEvent,
    IS_REACT_ACT_ENVIRONMENT: true,
  });
  const container = document.getElementById("root");
  if (!container) throw new Error("missing root");
  root = createRoot(container);
  act(() =>
    root?.render(
      <MemoryRouter initialEntries={["/explore/apps/gmail"]}>
        <TryAskingList useCases={useCases} attachment={gmail} />
        <Location />
      </MemoryRouter>,
    ),
  );
  return container;
}

describe("TryAskingList", () => {
  test("a tapped request adds the app, fills Explore's composer and closes the popup", async () => {
    const container = render(["Summarize unread email from today", "Draft a reply to Anna's thread"]);
    expect(container.textContent).toContain("Try asking");
    const button = [...container.querySelectorAll("button")].find((item) =>
      item.textContent?.includes("Draft a reply"),
    );
    const filled: string[] = [];
    window.addEventListener(NEW_TASK_PROMPT_FILL_EVENT, (event) => filled.push(readNewTaskPromptFillText(event) ?? ""));
    await act(async () => {
      button?.click();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    expect(filled).toEqual(["Draft a reply to Anna's thread"]);
    expect(useComposerAttachmentStore.getState().explore.map((item) => item.ref)).toEqual(["gmail"]);
    expect(path).toBe("/explore");
  });

  test("no requests renders nothing", () => {
    const container = render([]);
    expect(container.textContent).toBe("");
  });
});
