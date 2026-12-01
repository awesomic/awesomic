/**
 * Agent chat and Talent chat render their author row and client bubble from
 * these parts, so the row direction, the clock and the optional actions slot
 * are the contract both chats rely on.
 */

import { describe, expect, it } from "bun:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { formatLocalClock } from "../../../lib/local-time";
import { ChatMessageBubble, ChatMessageIdentity } from "../chat-message-parts";

const createdAt = "2026-10-06T16:19:00.000Z";

function identity(props: Partial<Parameters<typeof ChatMessageIdentity>[0]> = {}): string {
  return renderToStaticMarkup(
    createElement(ChatMessageIdentity, { side: "start", avatar: null, label: "Maria", createdAt, ...props }),
  );
}

describe("ChatMessageIdentity", () => {
  it("mirrors the row for the end side only", () => {
    expect(identity({ side: "end" })).toContain("flex-row-reverse");
    expect(identity({ side: "start" })).not.toContain("flex-row-reverse");
  });

  it("keeps the chat meta text size next to the muted colour", () => {
    expect(identity()).toContain("text-studio-chat-meta text-muted-foreground");
  });

  it("shows the label and the local clock", () => {
    const html = identity({ label: "You" });
    expect(html).toContain(">You<");
    expect(html).toContain(formatLocalClock(createdAt));
  });

  it("renders the actions slot only when actions are passed", () => {
    expect(identity()).not.toContain("data-chat-message-actions");
    const html = identity({ actions: createElement("button", { type: "button" }, "More") });
    expect(html).toContain("data-chat-message-actions");
    expect(html).toContain("More");
  });
});

describe("ChatMessageBubble", () => {
  it("uses the Agent bubble and accepts extra classes", () => {
    const html = renderToStaticMarkup(createElement(ChatMessageBubble, { className: "self-end" }, "Hello"));
    expect(html).toContain("rounded-2xl");
    expect(html).toContain("max-w-4/5");
    expect(html).toContain("self-end");
    expect(html).toContain("Hello");
  });
});
