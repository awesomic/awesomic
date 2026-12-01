import { describe, expect, test } from "bun:test";
import { chatMessagePromptAttachments } from "./message-attachments";

describe("chatMessagePromptAttachments", () => {
  test("maps images and files to the shared renderer shape", () => {
    expect(
      chatMessagePromptAttachments([
        { id: "a", name: "shot.png", mimeType: "image/png", sizeBytes: 10 },
        { id: "b", name: "brief.pdf", mimeType: "application/pdf", sizeBytes: 20 },
        { id: "c", name: "blob", mimeType: null, sizeBytes: null },
      ]),
    ).toEqual([
      { type: "image", fileId: "a", name: "shot.png", mimeType: "image/png" },
      { type: "file", fileId: "b", name: "brief.pdf", mimeType: "application/pdf" },
      { type: "file", fileId: "c", name: "blob", mimeType: null },
    ]);
    expect(chatMessagePromptAttachments(undefined)).toEqual([]);
  });
});
