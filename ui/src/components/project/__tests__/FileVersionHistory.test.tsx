import { afterEach, describe, expect, it, mock } from "bun:test";
import { parseHTML } from "linkedom";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import type { FileVersion } from "../../../api/file-versions";
import { FileVersionHistory } from "../FileVersionHistory";

function setupDom(): { root: Root; container: HTMLElement } {
  const { document, window } = parseHTML("<!doctype html><html><body><div id='root'></div></body></html>");
  Object.assign(globalThis, {
    document,
    window,
    HTMLElement: window.HTMLElement,
    SVGElement: window.SVGElement,
    Event: window.Event,
    IS_REACT_ACT_ENVIRONMENT: true,
  });
  const container = document.getElementById("root");
  if (!container) throw new Error("missing root");
  return { root: createRoot(container), container };
}

const VERSION: FileVersion = {
  versionNumber: 2,
  createdAt: "2026-07-27T12:00:00.000Z",
  sizeBytes: 2048,
  checksumSha256: null,
  changeNote: "Adjusted the closing slide",
};

describe("FileVersionHistory", () => {
  afterEach(() => {
    document.body.innerHTML = "";
  });

  it("does not fetch until file history is requested", async () => {
    const { root, container } = setupDom();
    const loadVersions = mock(async () => [VERSION]);

    await act(async () => {
      root.render(<FileVersionHistory fileId="file-1" requested={false} loadVersions={loadVersions} />);
    });
    expect(loadVersions).not.toHaveBeenCalled();
    expect(container.textContent).toBe("");

    await act(async () => {
      root.render(<FileVersionHistory fileId="file-1" requested loadVersions={loadVersions} />);
    });
    expect(loadVersions).toHaveBeenCalledTimes(1);
    expect(container.textContent).toContain("Current file");
    expect(container.textContent).toContain("Adjusted the closing slide");

    await act(async () => root.unmount());
  });

  it("shows loading and then the empty state", async () => {
    const { root, container } = setupDom();
    let resolveVersions: ((versions: FileVersion[]) => void) | null = null;
    const loadVersions = () =>
      new Promise<FileVersion[]>((resolve) => {
        resolveVersions = resolve;
      });

    act(() => {
      root.render(<FileVersionHistory fileId="file-1" requested loadVersions={loadVersions} />);
    });
    expect(container.textContent).toContain("Loading file history");

    await act(async () => {
      resolveVersions?.([]);
      await Promise.resolve();
    });
    expect(container.textContent).toContain("No earlier file versions");

    await act(async () => root.unmount());
  });

  it("shows a truthful failure state", async () => {
    const { root, container } = setupDom();
    const loadVersions = () => Promise.reject(new Error("offline"));

    await act(async () => {
      root.render(<FileVersionHistory fileId="file-1" requested loadVersions={loadVersions} />);
    });
    expect(container.textContent).toContain("Couldn't load file history");

    await act(async () => root.unmount());
  });
});
