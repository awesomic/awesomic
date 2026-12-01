/**
 * The status bar answers "how much is in here", so it must not answer it from a
 * half-loaded catalog.
 *
 * `files` arrives paginated. A count or a total taken mid-load is a confident
 * number that quietly grows as the rest lands, which is worse than saying
 * nothing — the reader has no way to tell the two apart.
 */
import { describe, expect, it } from "bun:test";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { setupLinkedomDocument } from "../../../__tests__/linkedom-dom";
import type { ProjectFile } from "../../../api/files";
import type { ProjectFolder } from "../../../api/folders";
import { FilesStatusBar } from "../FilesStatusBar";

function setupDom() {
  const { container } = setupLinkedomDocument();
  return { root: createRoot(container), container };
}

const files = [{ sizeBytes: "1024" }, { sizeBytes: 512 }] as unknown as ProjectFile[];
const folders = [{ id: "f1" }] as unknown as ProjectFolder[];

describe("FilesStatusBar", () => {
  it("counts folders alongside files and totals their bytes", async () => {
    const { root, container } = setupDom();
    await act(async () => {
      root.render(<FilesStatusBar files={files} folders={folders} catalogReady canUpload />);
    });

    // 2 files + 1 folder, 1536 bytes.
    expect(container.textContent).toContain("3 items");
    expect(container.textContent).toContain("1.5 KB");
    expect(container.textContent).toContain("Drop files anywhere to upload");

    await act(async () => root.unmount());
  });

  it("says it is still loading rather than totalling a partial catalog", async () => {
    const { root, container } = setupDom();
    await act(async () => {
      root.render(<FilesStatusBar files={files} folders={folders} catalogReady={false} />);
    });

    expect(container.textContent).toContain("Loading project contents");
    expect(container.textContent).not.toContain("3 items");
    expect(container.textContent).not.toContain("1.5 KB");

    await act(async () => root.unmount());
  });

  it("keeps the upload hint out of a read-only project", async () => {
    const { root, container } = setupDom();
    await act(async () => {
      root.render(<FilesStatusBar files={files} folders={folders} catalogReady />);
    });

    expect(container.textContent).not.toContain("Drop files anywhere to upload");

    await act(async () => root.unmount());
  });
});
