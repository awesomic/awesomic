/**
 * The bulk Download control's behaviour, driven through real clicks.
 *
 * The probe below wires the hook exactly the way the Files toolbar does —
 * `disabled={isPreparing}`, label swapped to "Preparing…" — so these cases pin
 * what a user experiences: both id lists reach the server, a second click
 * cannot start a second archive while one is building, a partial result says
 * which rows are missing, and a refusal shows the server's own sentence.
 */

import { afterAll, afterEach, describe, expect, mock, test } from "bun:test";
import { parseHTML } from "linkedom";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import * as realSonner from "sonner";

// Snapshot the real module before mock.module() replaces it: Bun's
// mock.module() is process-global with no per-file teardown, so afterAll must
// reinstall the original or this stub leaks into every sibling suite that
// imports sonner — including the ones that capture it as `realSonner`.
const realSonnerModule = { ...realSonner };

/**
 * The API layer is NOT module-mocked here: Bun's `mock.module` is process-wide,
 * so mocking `@/api/files` from this file also replaced the real
 * `downloadProjectFilesArchive` inside its own suite. Stubbing `fetch` instead
 * keeps this honest and proves the whole chain — click, hook, request body.
 */
interface ArchiveCall {
  url: string;
  body: { file_ids: string[]; folder_ids: string[] };
}

const calls: ArchiveCall[] = [];
let nextResponse: () => Response = () => zipResponse({ fileCount: "1", skippedCount: "0" });

function zipResponse(init: { fileCount: string; skippedCount: string }): Response {
  return new Response(new Blob(["PK"]), {
    status: 200,
    headers: {
      "Content-Type": "application/zip",
      "Content-Disposition": `attachment; filename*=UTF-8''${encodeURIComponent("Acme-files.zip")}`,
      "X-Archive-File-Count": init.fileCount,
      "X-Archive-Skipped-Count": init.skippedCount,
    },
  });
}

const originalFetch = globalThis.fetch;
let gate: (() => void) | null = null;

globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
  calls.push({ url: String(input), body: JSON.parse(String(init?.body ?? "{}")) });
  if (gate) await new Promise<void>((resolve) => (gate = resolve));
  return nextResponse();
}) as typeof fetch;

// `saveBlobAsFile` needs somewhere to click; linkedom's document arrives later
// per test, so the anchor is stubbed at the source instead.
const realUrl = globalThis.URL;
const realLocalStorage = globalThis.localStorage;
Object.assign(globalThis, {
  URL: Object.assign(class extends realUrl {}, {
    createObjectURL: () => "blob:test/archive",
    revokeObjectURL: () => {},
  }),
  localStorage: {
    getItem: () => "test-token",
    setItem: () => {},
    removeItem: () => {},
    clear: () => {},
    key: () => null,
    length: 0,
  } as Storage,
});

const toasts: { kind: "success" | "error"; text: string }[] = [];
// `toast` is also called bare (`toast("…")`) in production components, so the
// stub keeps the real module's shape and only records the two methods under
// test.
const toastStub = Object.assign((text: string) => toasts.push({ kind: "success", text }), realSonnerModule.toast, {
  success: (text: string) => toasts.push({ kind: "success", text }),
  error: (text: string) => toasts.push({ kind: "error", text }),
});
mock.module("sonner", () => ({ ...realSonnerModule, toast: toastStub }));

const { useProjectFilesArchiveDownload } = await import("../use-project-files-archive-download");

function DownloadProbe({ fileIds, folderIds }: { fileIds: string[]; folderIds: string[] }) {
  const archive = useProjectFilesArchiveDownload("project-1");
  return (
    <button
      type="button"
      disabled={archive.isPreparing}
      onClick={() => archive.downloadSelection({ fileIds, folderIds })}
    >
      {archive.isPreparing ? "Preparing…" : "Download"}
    </button>
  );
}

function setupDom(): { root: Root; container: HTMLElement } {
  const { document, window } = parseHTML("<!doctype html><html><body><div id='root'></div></body></html>");
  Object.assign(globalThis, {
    document,
    window,
    HTMLElement: window.HTMLElement,
    SVGElement: window.SVGElement,
    Event: window.Event,
    MouseEvent: window.MouseEvent,
    IS_REACT_ACT_ENVIRONMENT: true,
  });
  const container = document.getElementById("root");
  if (!container) throw new Error("missing root");
  return { root: createRoot(container), container };
}

const button = (container: HTMLElement) => container.querySelector("button") as HTMLButtonElement;

afterEach(() => {
  calls.length = 0;
  toasts.length = 0;
  gate = null;
  nextResponse = () => zipResponse({ fileCount: "1", skippedCount: "0" });
});

afterAll(async () => {
  // `saveBlobAsFile` revokes on a 1000ms timer that reads the global `URL` when
  // it fires. Wait those timers out while this suite's stub is still installed,
  // or they land in the next file's recording stub and fail it there.
  await Bun.sleep(1_005);
  globalThis.fetch = originalFetch;
  Object.assign(globalThis, { URL: realUrl, localStorage: realLocalStorage });
  mock.module("sonner", () => realSonnerModule);
});

describe("bulk Download control", () => {
  test("sends both selected files and selected folders", async () => {
    const { root, container } = setupDom();
    await act(async () => {
      root.render(<DownloadProbe fileIds={["file-a", "file-b"]} folderIds={["folder-a"]} />);
    });

    await act(async () => {
      button(container).click();
    });

    expect(calls).toHaveLength(1);
    expect(calls[0]?.url).toContain("/projects/project-1/files/archive");
    expect(calls[0]?.body).toEqual({ file_ids: ["file-a", "file-b"], folder_ids: ["folder-a"] });
    await act(async () => root.unmount());
  });

  test("a folder-only selection still reaches the server", async () => {
    const { root, container } = setupDom();
    await act(async () => {
      root.render(<DownloadProbe fileIds={[]} folderIds={["folder-a"]} />);
    });

    await act(async () => {
      button(container).click();
    });

    // The old anchor-per-file loop skipped folders entirely; this is the whole
    // point of the change.
    expect(calls).toHaveLength(1);
    expect(calls[0]?.body).toEqual({ file_ids: [], folder_ids: ["folder-a"] });
    await act(async () => root.unmount());
  });

  test("disables and relabels while preparing, and refuses a second build", async () => {
    gate = () => undefined;

    const { root, container } = setupDom();
    await act(async () => {
      root.render(<DownloadProbe fileIds={["file-a"]} folderIds={[]} />);
    });
    expect(button(container).textContent).toBe("Download");

    await act(async () => {
      button(container).click();
    });

    expect(button(container).disabled).toBe(true);
    expect(button(container).textContent).toBe("Preparing…");

    // A second click while one archive is building would double the worker's
    // peak memory, so the hook drops it even if a caller ignores `disabled`.
    await act(async () => {
      button(container).click();
    });
    expect(calls).toHaveLength(1);

    await act(async () => {
      (gate as unknown as () => void)();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(button(container).disabled).toBe(false);
    expect(button(container).textContent).toBe("Download");
    await act(async () => root.unmount());
  });

  test("stays quiet on a clean download and names both numbers on a partial one", async () => {
    const { root, container } = setupDom();
    await act(async () => {
      root.render(<DownloadProbe fileIds={["file-a"]} folderIds={[]} />);
    });

    await act(async () => {
      button(container).click();
    });
    // The browser's own download indicator is the confirmation.
    expect(toasts).toEqual([]);

    nextResponse = () => zipResponse({ fileCount: "12", skippedCount: "2" });
    await act(async () => {
      button(container).click();
    });

    expect(toasts).toHaveLength(1);
    expect(toasts[0]?.kind).toBe("success");
    expect(toasts[0]?.text).toContain("12 files");
    expect(toasts[0]?.text).toContain("2 items");
    expect(toasts[0]?.text).toContain("_skipped.txt");
    await act(async () => root.unmount());
  });

  test("surfaces the server's own refusal sentence", async () => {
    // A real ApiError, exactly as `downloadProjectFilesArchive` builds it: the
    // server sentence only reaches the toast because ApiError runs the body
    // through `apiErrorMessage`, and `describeProjectFilesError` then keeps it.
    // A genuine 413 off the wire: the server sentence only reaches the toast
    // because `downloadProjectFilesArchive` throws an ApiError carrying the
    // parsed body, ApiError runs it through `apiErrorMessage`, and
    // `describeProjectFilesError` then keeps it.
    nextResponse = () =>
      new Response(
        JSON.stringify({
          error: "WorkerError",
          code: "ARCHIVE_TOO_LARGE",
          message: "This selection is 412 MB. The download limit is 250 MB — pick fewer files.",
          statusCode: 413,
        }),
        { status: 413, headers: { "Content-Type": "application/json" } },
      );

    const { root, container } = setupDom();
    await act(async () => {
      root.render(<DownloadProbe fileIds={["file-a"]} folderIds={[]} />);
    });

    await act(async () => {
      button(container).click();
    });

    expect(toasts).toHaveLength(1);
    expect(toasts[0]?.kind).toBe("error");
    expect(toasts[0]?.text).toContain("250 MB");
    // And the control recovers rather than staying stuck on "Preparing…".
    expect(button(container).disabled).toBe(false);
    await act(async () => root.unmount());
  });

  test("an empty selection never reaches the network", async () => {
    const { root, container } = setupDom();
    await act(async () => {
      root.render(<DownloadProbe fileIds={[]} folderIds={[]} />);
    });

    await act(async () => {
      button(container).click();
    });

    expect(calls).toEqual([]);
    expect(toasts).toEqual([]);
    await act(async () => root.unmount());
  });
});
