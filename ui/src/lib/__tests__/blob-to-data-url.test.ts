import { describe, expect, test } from "bun:test";
import { blobToDataUrl } from "../blob-to-data-url";

describe("blobToDataUrl", () => {
  test("uses the blob MIME type", async () => {
    const blob = new Blob(["hero"], { type: "image/png" });

    expect(await blobToDataUrl(blob)).toBe("data:image/png;base64,aGVybw==");
  });

  test("allows callers to pin a safer display MIME type", async () => {
    const blob = new Blob(["<svg/>"], { type: "application/octet-stream" });

    expect(await blobToDataUrl(blob, "image/svg+xml")).toBe("data:image/svg+xml;base64,PHN2Zy8+");
  });
});
