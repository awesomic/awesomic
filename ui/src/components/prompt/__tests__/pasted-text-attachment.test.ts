import { describe, expect, test } from "bun:test";
import {
  createPastedTextAttachmentFile,
  PASTED_TEXT_ATTACHMENT_MIME_TYPE,
  PASTED_TEXT_ATTACHMENT_MIN_CHARACTERS,
  shouldConvertPastedTextToAttachment,
} from "../pasted-text-attachment";

describe("pasted text attachment", () => {
  test("keeps 3,999 characters as text and converts 4,000", () => {
    expect(PASTED_TEXT_ATTACHMENT_MIN_CHARACTERS).toBe(4_000);
    expect(shouldConvertPastedTextToAttachment("a".repeat(3_999))).toBe(false);
    expect(shouldConvertPastedTextToAttachment("a".repeat(4_000))).toBe(true);
  });

  test("creates an exact local UTF-8 plain-text file", async () => {
    const text = `${"😀".repeat(4_000)}\n<script>alert(1)</script>`;
    const now = new Date(2026, 6, 26, 14, 5, 9, 321);
    const file = createPastedTextAttachmentFile(text, { now });

    expect(file.name).toBe("pasted_text_2026-07-26_14-05-09.txt");
    expect(file.type).toBe(PASTED_TEXT_ATTACHMENT_MIME_TYPE);
    expect(file.lastModified).toBe(now.getTime());
    expect(file.size).toBe(new TextEncoder().encode(text).byteLength);
    expect(await file.text()).toBe(text);
  });

  test("uses deterministic suffixes without depending on registry order", () => {
    const now = new Date(2026, 0, 2, 3, 4, 5);
    const existingFileNames = [
      "pasted_text_2026-01-02_03-04-05_3.txt",
      "unrelated.txt",
      "pasted_text_2026-01-02_03-04-05.txt",
      "pasted_text_2026-01-02_03-04-05_2.txt",
    ];

    expect(createPastedTextAttachmentFile("a".repeat(4_000), { now, existingFileNames }).name).toBe(
      "pasted_text_2026-01-02_03-04-05_4.txt",
    );
  });
});
