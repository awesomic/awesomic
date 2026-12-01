import { afterEach, expect, mock, test } from "bun:test";
import { parseHTML } from "linkedom";
import { act, type ReactNode, useRef } from "react";
import { createRoot, type Root } from "react-dom/client";

const { window } = parseHTML("<html><body></body></html>");
Object.assign(globalThis, {
  window,
  document: window.document,
  navigator: window.navigator,
  HTMLElement: window.HTMLElement,
  IS_REACT_ACT_ENVIRONMENT: true,
});
const messages = Array.from({ length: 9 }, (_, i) => ({
  id: `m${i}`,
  chatId: "chat",
  source: "person",
  author: { kind: "person", id: "peer", name: "Nick", avatarUrl: null },
  body: `Message ${i}`,
  mentions: [],
  createdAt: `2026-10-28T10:00:0${i}Z`,
  deleted: false,
  editedAt: null,
}));
const haptic = mock((_intensity: string) => {});
mock.module("@/lib/haptics", () => ({ haptic }));
const { useLongPress } = await import("@/components/project/recents-mobile/use-long-press");
const receipts = mock(async () => {}),
  getMessages = mock(async () => ({ messages, nextCursor: null }));
mock.module("@/api/chats", () => ({ getChatMessages: getMessages }));
mock.module("@/api/chat-agent", () => ({ getThreadTimeline: async () => ({ items: messages }) }));
mock.module("@/stores/inbox-read-store", () => ({
  useInboxReadStore: { getState: () => ({ markReadEverywhere: receipts }) },
}));
mock.module("@/components/chat/message/ChatMessage", () => ({
  ChatMessage: ({
    message,
    readOnly,
    viewerId,
  }: {
    message: { body: string };
    readOnly: boolean;
    viewerId: string | null;
  }) => (
    <p data-readonly={String(readOnly)} data-viewer={String(viewerId)}>
      {message.body}
    </p>
  ),
}));
const Box = ({ children }: { children?: ReactNode }) => <div>{children}</div>;
mock.module("@/components/ui", () => ({
  Button: ({ children, onClick }: { children?: ReactNode; onClick?: () => void }) => (
    <button type="button" onClick={onClick}>
      {children}
    </button>
  ),
  Dialog: Box,
  DialogContent: Box,
  DialogTitle: Box,
}));
mock.module("@/components/ui/cn", () => ({ cn: (...values: unknown[]) => values.filter(Boolean).join(" ") }));
mock.module("@/components/project/GenerationCard", () => ({
  ArtifactPreviewFrame: () => null,
  useResolvedArtifactPreviewUrl: () => null,
}));
mock.module("@/components/project/preview-placeholder", () => ({ BrandedPreviewPlaceholder: () => null }));
mock.module("@/components/project/recents-mobile/use-mobile-viewport", () => ({ useMobileViewport: () => true }));
mock.module("@/stores/auth-store", () => ({ useAuthStore: () => true }));
const { MobileChatPeek } = await import("@/components/project/recents-mobile/MobileChatPeek");
const { ChatPreview } = await import("./ChatPreview");
let root: Root | undefined, container: HTMLDivElement;
afterEach(async () => {
  await act(async () => root?.unmount());
  container?.remove();
  getMessages.mockClear();
  receipts.mockClear();
});
test("long press uses medium haptic and opens once", async () => {
  const opened = mock(() => {});
  function Row() {
    const ref = useRef<HTMLDivElement>(null);
    useLongPress(ref, opened, true);
    return <div ref={ref} />;
  }
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  await act(async () => {
    root?.render(<Row />);
  });
  const event = new window.Event("touchstart", { bubbles: true });
  Object.defineProperty(event, "touches", { value: [{ clientX: 50, clientY: 40 }] });
  await act(async () => {
    container.firstElementChild?.dispatchEvent(event);
    await new Promise((resolve) => setTimeout(resolve, 650));
  });
  expect(opened).toHaveBeenCalledTimes(1);
  expect(haptic).toHaveBeenCalledWith("medium");
});
test("preview keeps last six ordered messages read-only and never acknowledges reading", async () => {
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  await act(async () => {
    root?.render(<ChatPreview chatId="chat" kind="dm" />);
    for (let i = 0; i < 8; i++) await Promise.resolve();
  });
  expect(container.querySelectorAll("p")).toHaveLength(6);
  expect(container.textContent).not.toContain("Message 2");
  expect(container.textContent).toContain("Message 8");
  expect(
    [...container.querySelectorAll("p")].every(
      (p) => p.getAttribute("data-readonly") === "true" && p.getAttribute("data-viewer") === "null",
    ),
  ).toBe(true);
  expect(receipts).not.toHaveBeenCalled();
  expect(getMessages).toHaveBeenCalledWith("chat", undefined, 6);
});
test("existing peek retains rename, read and archive while adding mute and non-agent message fallback", async () => {
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  await act(async () => {
    root?.render(
      <MobileChatPeek
        preview={{
          taskId: "human",
          title: "Human task",
          projectId: null,
          updatedAt: "",
          previewVersion: "",
          url: null,
          agentSessionId: null,
          thumbnailUrl: null,
          lastGoodThumbnailUrl: null,
          previewStatus: null,
          previewContentKinds: [],
          shouldUseLivePreview: false,
        }}
        unread
        onClose={() => {}}
        onOpenChat={() => {}}
        onRename={() => {}}
        onToggleRead={() => {}}
        onArchive={() => {}}
        onMute={() => {}}
      />,
    );
    for (let i = 0; i < 8; i++) await Promise.resolve();
  });
  expect(getMessages).toHaveBeenCalledWith("human", undefined, 6);
  expect(container.textContent).toContain("Rename");
  expect(container.textContent).toContain("Mark as read");
  expect(container.textContent).not.toContain("Mark as unread");
  expect(container.textContent).toContain("Archive");
  expect(container.textContent).toContain("Mute");
  expect(receipts).not.toHaveBeenCalled();
});
