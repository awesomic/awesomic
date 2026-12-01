/**
 * `download-files.ts` owns the only blob-to-file save path for authenticated
 * downloads, so the two things that silently break a download live here: the
 * object URL must be revoked (but not in the same tick — that cancels the
 * download in Safari), and the anchor must carry the server's filename.
 */

import { describe, expect, test } from "bun:test";
import { parseHTML } from "linkedom";
import { filenameFromContentDisposition, saveBlobAsFile } from "../download-files";

interface AnchorRecord {
  href: string;
  download: string;
  rel: string;
  clicked: number;
  inDomAtClick: boolean;
}

/** Unique per call: a previous case's pending revoke timer can still fire into
 *  the current stub, so each case must be able to recognise its own URL. */
let objectUrlSeq = 0;

async function withDom<T>(
  fn: (record: () => AnchorRecord[], revoked: () => string[], objectUrl: string) => T | Promise<T>,
): Promise<T> {
  objectUrlSeq += 1;
  const objectUrl = `blob:test/object-url-${objectUrlSeq}`;
  const { document, window } = parseHTML("<!doctype html><html><body></body></html>");
  const anchors: AnchorRecord[] = [];
  const revoked: string[] = [];
  const originalCreate = document.createElement.bind(document);

  (document as unknown as { createElement: typeof document.createElement }).createElement = ((tag: string) => {
    const element = originalCreate(tag);
    if (tag === "a") {
      const record: AnchorRecord = { href: "", download: "", rel: "", clicked: 0, inDomAtClick: false };
      anchors.push(record);
      (element as unknown as { click: () => void }).click = () => {
        record.clicked += 1;
        // Read back through the attributes: linkedom's `download` property
        // getter percent-encodes, which the browser's does not.
        record.href = element.getAttribute("href") ?? "";
        record.download = element.getAttribute("download") ?? "";
        record.rel = element.getAttribute("rel") ?? "";
        record.inDomAtClick = document.body.contains(element);
      };
    }
    return element;
  }) as typeof document.createElement;

  // Restored by descriptor: a `window` left behind makes react-dom in later files see a DOM
  // with no `document`, and assigning `undefined` back is not the same as absent.
  const previous = (["document", "window", "URL"] as const).map(
    (key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)] as const,
  );
  Object.assign(globalThis, {
    document,
    window,
    URL: Object.assign(class extends URL {}, {
      createObjectURL: () => objectUrl,
      revokeObjectURL: (value: string) => {
        revoked.push(value);
      },
    }),
  });
  try {
    // Awaited inside the stub's lifetime: `saveBlobAsFile` revokes on a timer,
    // so restoring the real `URL` first would let the revoke miss the spy.
    return await fn(
      () => anchors,
      () => revoked,
      objectUrl,
    );
  } finally {
    for (const [key, descriptor] of previous) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else delete (globalThis as Record<string, unknown>)[key];
    }
  }
}

describe("saveBlobAsFile", () => {
  test("clicks an in-document anchor carrying the object URL and filename", async () => {
    await withDom((anchors, _revoked, objectUrl) => {
      saveBlobAsFile(new Blob(["zip bytes"]), "Acme Rebrand-files.zip");

      const [anchor] = anchors();
      expect(anchor?.clicked).toBe(1);
      expect(anchor?.href).toBe(objectUrl);
      expect(anchor?.download).toBe("Acme Rebrand-files.zip");
      expect(anchor?.rel).toBe("noopener");
      // Firefox ignores a click on a detached anchor.
      expect(anchor?.inDomAtClick).toBe(true);
    });
  });

  test("removes the anchor immediately and revokes the object URL later", async () => {
    await withDom(async (_anchors, revoked, objectUrl) => {
      saveBlobAsFile(new Blob(["zip bytes"]), "out.zip");
      expect(document.querySelectorAll("a").length).toBe(0);
      // Revoking in the same tick cancels the download in Safari.
      expect(revoked()).not.toContain(objectUrl);

      await new Promise((resolve) => setTimeout(resolve, 1100));
      expect(revoked().filter((url) => url === objectUrl)).toEqual([objectUrl]);
    });
  });
});

describe("filenameFromContentDisposition", () => {
  test("decodes the RFC 5987 extended parameter", () => {
    expect(
      filenameFromContentDisposition(`attachment; filename*=UTF-8''${encodeURIComponent("Acme Rebrand-files.zip")}`),
    ).toBe("Acme Rebrand-files.zip");
  });

  test("keeps non-ASCII names intact", () => {
    expect(
      filenameFromContentDisposition(`attachment; filename*=UTF-8''${encodeURIComponent("Ребрендинг-files.zip")}`),
    ).toBe("Ребрендинг-files.zip");
  });

  test("prefers the extended parameter over the ASCII fallback", () => {
    const header = `attachment; filename="fallback.zip"; filename*=UTF-8''${encodeURIComponent("real name.zip")}`;
    expect(filenameFromContentDisposition(header)).toBe("real name.zip");
  });

  test("reads the quoted and bare plain parameters", () => {
    expect(filenameFromContentDisposition('attachment; filename="report.pdf"')).toBe("report.pdf");
    expect(filenameFromContentDisposition("attachment; filename=report.pdf")).toBe("report.pdf");
  });

  test("falls back rather than throwing on a malformed escape", () => {
    expect(filenameFromContentDisposition(`attachment; filename="ok.zip"; filename*=UTF-8''%zz`)).toBe("ok.zip");
    expect(filenameFromContentDisposition(null)).toBeNull();
    expect(filenameFromContentDisposition("attachment")).toBeNull();
  });
});
