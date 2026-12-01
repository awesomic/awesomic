import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import type { Msg } from "@/api/chat-v1-types";
import { ChatMessage } from "./ChatMessage";

const message = (pin?: Msg["pin"]): Msg =>
  ({
    id: "m1",
    chatId: "chat",
    source: "person",
    author: { kind: "person", id: "ana", name: "Ana", avatarUrl: null },
    body: "Ship it",
    mentions: [],
    createdAt: "2026-11-03T10:00:00.000Z",
    editedAt: null,
    deleted: false,
    ...(pin ? { pin } : {}),
  }) as Msg;
const pin = { byUserId: "roman", byName: "Roman", at: "2026-11-03T11:00:00.000Z" };
const render = (m: Msg, onTogglePin?: (m: Msg) => void) =>
  renderToStaticMarkup(<ChatMessage message={m} viewerId="roman" onReply={() => {}} onTogglePin={onTogglePin} />);

test("a person message offers Pin, and a pinned one shows the mark and offers Unpin", () => {
  const plain = render(message(), () => {});
  expect(plain).toContain('aria-label="Pin message"');
  expect(plain).not.toContain(">Pinned<");
  const pinned = render(message(pin), () => {});
  expect(pinned).toContain('aria-label="Unpin message"');
  expect(pinned).toContain("Pinned");
});

test("without a pin handler, or on a deleted message, there is no Pin control", () => {
  expect(render(message())).not.toContain("Pin message");
  const deleted = render({ ...message(pin), deleted: true, body: "" }, () => {});
  expect(deleted).not.toContain("Pin message");
  expect(deleted).not.toContain("Pinned");
});
