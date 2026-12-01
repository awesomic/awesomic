import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { parseHTML } from "linkedom";
import { act, createRef } from "react";
import { createRoot, type Root } from "react-dom/client";
import type { Comment } from "@/api/types";
import { CommentPopover } from "../CommentPopover";

// A project viewer may comment but not run the agent, so the chat page omits
// `onSendToChat` for them. These guard that omitting it removes the button
// rather than leaving one that would call the agent.

const comment: Comment = {
  id: "comment-1",
  taskId: "task-1",
  runId: null,
  sessionId: "session-1",
  sourceCommentId: null,
  sourceRunId: null,
  stepId: "index",
  text: "Make the hero warmer",
  status: "open",
  nodeId: null,
  x: 10,
  y: 20,
  viewport: "desktop",
  artifactVersion: 1,
  author: "Vera Viewer",
  authorId: "user-viewer",
  createdAt: "2026-10-13T12:00:00.000Z",
} as Comment;

let root: Root | null = null;
let document: Document;

beforeEach(() => {
  const dom = parseHTML("<!doctype html><html><body><div id='root'></div></body></html>");
  document = dom.document as unknown as Document;
  // The phone layout renders the popover as a plain bottom sheet, so no
  // floating-position engine is needed to read its buttons.
  Object.assign(dom.window, { matchMedia: () => ({ matches: true, addEventListener() {}, removeEventListener() {} }) });
  Object.assign(globalThis, {
    document,
    window: dom.window,
    HTMLElement: dom.window.HTMLElement,
    Event: dom.window.Event,
    IS_REACT_ACT_ENVIRONMENT: true,
  });
});

afterEach(() => {
  if (root) act(() => root?.unmount());
  root = null;
});

async function render(element: React.ReactElement): Promise<string[]> {
  const container = document.getElementById("root");
  if (!container) throw new Error("missing test root");
  root = createRoot(container);
  await act(async () => {
    root?.render(element);
  });
  return Array.from(document.body.querySelectorAll("button")).map((button) => button.textContent?.trim() ?? "");
}

function existingPopover(onSendToChat?: () => void) {
  return (
    <CommentPopover
      mode="existing"
      comment={comment}
      replies={[]}
      currentUserName="Vera Viewer"
      currentUserId="user-viewer"
      anchorRef={createRef<HTMLDivElement>()}
      onUpdateComment={() => {}}
      onChangeStatus={() => {}}
      onDeleteComment={() => {}}
      {...(onSendToChat ? { onSendToChat } : {})}
      onReply={() => {}}
      onClose={() => {}}
    />
  );
}

function newPopover(onSendToChat?: (text: string) => void) {
  return (
    <CommentPopover
      mode="new"
      anchorRef={createRef<HTMLDivElement>()}
      onSubmit={() => {}}
      {...(onSendToChat ? { onSendToChat } : {})}
      onClose={() => {}}
    />
  );
}

describe("CommentPopover Send to chat", () => {
  test("an existing comment offers Send to chat only when the user can run the agent", async () => {
    expect(await render(existingPopover(() => {}))).toContain("Send to chat");
  });

  test("a viewer's existing comment keeps Mark as done but has no Send to chat", async () => {
    const buttons = await render(existingPopover());
    expect(buttons).toContain("Mark as done");
    expect(buttons).not.toContain("Send to chat");
  });

  test("a viewer's new comment can be added but not sent to chat", async () => {
    const buttons = await render(newPopover());
    expect(buttons).toContain("Add comment");
    expect(buttons).not.toContain("Send to chat");
  });

  test("an editor's new comment can be sent to chat", async () => {
    expect(await render(newPopover(() => {}))).toContain("Send to chat");
  });
});
