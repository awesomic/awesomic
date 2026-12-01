import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { parseHTML } from "linkedom";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import * as messageFeedbackModule from "../../../../api/message-feedback";
import type { TurnResult } from "../../../../api/turn-result";
import { useMessageResultStore } from "../../../../stores/message-result-store";
import { installStoragePolyfills } from "../../../../test-utils/storage-polyfill";

// The thumbs read the chat's votes once; nothing here needs a server.
mock.module("../../../../api/message-feedback", () => ({
  ...messageFeedbackModule,
  fetchTaskFeedback: async () => ({}),
}));
const { MessageResultSlot } = await import("../MessageResultSlot");
const { drawnResultCards } = await import("../covered-files");

installStoragePolyfills();
(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const TASK = "t1";
const photo: TurnResult = {
  v: 1,
  kind: "image",
  main: { path: "images/logo.png" },
  files: ["images/logo.png"],
  extraFiles: 0,
  next: [{ text: "Make it blue", kind: "keep_going" }],
};

let root: Root | null = null;
let container: HTMLElement | null = null;

async function renderSlot(props: { replyText: string; generated?: ReadonlySet<string>; canEdit?: boolean }) {
  const { document, window } = parseHTML("<!doctype html><html><body><div id='root'></div></body></html>");
  Object.assign(globalThis, { document, window, HTMLElement: window.HTMLElement, navigator: window.navigator });
  container = document.getElementById("root") as unknown as HTMLElement;
  root = createRoot(container);
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  // The chat reports its newest card; this reply holds it.
  const cards = drawnResultCards(
    [{ type: "message", id: "m1", role: "assistant", text: props.replyText, sourceSessionId: "s1", result: photo }],
    {},
    props.generated,
  );
  expect(cards).toHaveLength(1);
  useMessageResultStore.getState().setSlots(TASK, { liveLatest: cards[0]?.messageId ?? null });
  await act(async () => {
    root?.render(
      <QueryClientProvider client={client}>
        <MessageResultSlot
          messageId="m1"
          stored={photo}
          sessionId="s1"
          replyText={props.replyText}
          generatedImagePaths={props.generated}
          taskId={TASK}
          canEdit={props.canEdit ?? true}
          onOpenPath={() => undefined}
        />
      </QueryClientProvider>,
    );
    await Promise.resolve();
  });
  return container;
}

beforeEach(() => useMessageResultStore.setState({ byMessageId: {}, slotsByTask: {} }));
afterEach(async () => {
  await act(async () => root?.unmount());
  root = null;
});

describe("a reply that already shows the picture", () => {
  test("an inline image keeps one action row (thumbs, Download, next steps) and draws no second picture", async () => {
    const el = await renderSlot({ replyText: "Here it is: ![logo](images/logo.png)" });
    expect(el.querySelectorAll("[data-testid='result-card']")).toHaveLength(1);
    expect(el.querySelector("[aria-label='Good result']")).not.toBeNull();
    expect(el.querySelector("[aria-label='Not what I wanted']")).not.toBeNull();
    expect(el.querySelector("a[download]")).not.toBeNull();
    expect(el.querySelector("[aria-label='Next steps']")?.textContent).toContain("Make it blue");
    expect(el.querySelectorAll("img")).toHaveLength(0);
  });

  test("a picture already shown by a generated-image card keeps the same single row", async () => {
    const el = await renderSlot({ replyText: "Done.", generated: new Set(["images/logo.png"]) });
    expect(el.querySelectorAll("[aria-label='Good result']")).toHaveLength(1);
    expect(el.querySelector("[aria-label='Next steps']")).not.toBeNull();
    expect(el.querySelectorAll("img")).toHaveLength(0);
  });

  test("a viewer of an inline image sees Download only, never an empty card", async () => {
    const el = await renderSlot({ replyText: "![logo](images/logo.png)", canEdit: false });
    expect(el.querySelector("[aria-label='Good result']")).toBeNull();
    expect(el.querySelector("[aria-label='Next steps']")).toBeNull();
    expect(el.querySelector("a[download]")).not.toBeNull();
  });

  test("a picture the reply does not show is drawn with the same row", async () => {
    const el = await renderSlot({ replyText: "Saved images/logo.png for you" });
    expect(el.querySelectorAll("[aria-label='Good result']")).toHaveLength(1);
    expect(el.querySelector("[aria-label='Next steps']")).not.toBeNull();
  });
});
