import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import type { Msg } from "../../../api/chat-v1-types";
import { ChatReplyBar, ChatReplyQuote, replyDraftExcerpt } from "./ChatReplyQuote";

const message = (body: string, attachments?: Msg["attachments"]): Msg => ({
  id: "m1",
  chatId: "c",
  source: "person",
  author: { kind: "person", id: "u1", name: "Daria", avatarUrl: null },
  body,
  mentions: [],
  createdAt: "2026-11-02T12:00:00Z",
  editedAt: null,
  deleted: false,
  ...(attachments ? { attachments } : {}),
});

test("the composer excerpt is one line, or names the files of a files-only message", () => {
  expect(replyDraftExcerpt(message("Ship it\n\n  today"))).toBe("Ship it today");
  const file = { id: "f", name: "a.png", mimeType: "image/png", sizeBytes: 1 };
  expect(replyDraftExcerpt(message("", [file]))).toBe("1 file");
  expect(replyDraftExcerpt(message("", [file, { ...file, id: "g" }]))).toBe("2 files");
});

test("a live quote names its author and links to the original; a deleted one says so", () => {
  const live = renderToStaticMarkup(
    <ChatReplyQuote
      quote={{ id: "m1", authorName: "Daria", excerpt: "Ship it", deleted: false, editedAt: null }}
      onOpen={() => {}}
    />,
  );
  expect(live).toContain("<button");
  expect(live).toContain("Daria");
  expect(live).toContain("Ship it");
  // With nowhere to go (a thread's pinned root) the quote is plain text, not a dead button.
  const plain = renderToStaticMarkup(
    <ChatReplyQuote quote={{ id: "m1", authorName: "Daria", excerpt: "Ship it", deleted: false, editedAt: null }} />,
  );
  expect(plain).not.toContain("<button");
  expect(plain).toContain("Ship it");
  const gone = renderToStaticMarkup(
    <ChatReplyQuote quote={{ id: "m1", authorName: null, excerpt: "", deleted: true }} />,
  );
  expect(gone).not.toContain("<button");
  expect(gone).toContain("Original message was deleted");
});

test("the reply bar shows who is answered and a cancel button", () => {
  const html = renderToStaticMarkup(<ChatReplyBar message={message("Ship it")} onCancel={() => {}} />);
  expect(html).toContain("Replying to");
  expect(html).toContain("Daria");
  expect(html).toContain('aria-label="Cancel reply"');
});
