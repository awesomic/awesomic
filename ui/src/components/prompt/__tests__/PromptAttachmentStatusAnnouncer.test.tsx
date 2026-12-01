import { afterEach, describe, expect, test } from "bun:test";
import { parseHTML } from "linkedom";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import type { PromptAttachmentDraft } from "../ImageAttachmentControl";
import { PromptAttachmentStatusAnnouncer } from "../PromptAttachmentStatusAnnouncer";
import type { PromptAttachmentUploadState } from "../use-prompt-attachment-uploads";

let mountedRoot: Root | null = null;
(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

afterEach(async () => {
  if (mountedRoot) await act(async () => mountedRoot?.unmount());
  mountedRoot = null;
});

function installDom() {
  const { window } = parseHTML("<html><body><div id='app'></div></body></html>");
  Object.assign(globalThis, {
    window,
    document: window.document,
    HTMLElement: window.HTMLElement,
  });
  const container = window.document.getElementById("app");
  if (!container) throw new Error("missing app");
  mountedRoot = createRoot(container);
  return container;
}

function draft(id: string, name: string, type: string): PromptAttachmentDraft {
  return {
    id,
    file: new File(["body"], name, { type }),
    previewUrl: type.startsWith("image/") ? `blob:http://test/${id}` : null,
  };
}

async function render(
  drafts: PromptAttachmentDraft[],
  uploadStates: Record<string, PromptAttachmentUploadState>,
): Promise<void> {
  await act(async () => {
    mountedRoot?.render(<PromptAttachmentStatusAnnouncer drafts={drafts} uploadStates={uploadStates} />);
  });
}

describe("PromptAttachmentStatusAnnouncer", () => {
  test("owns one polite region and deduplicates matching non-error transitions", async () => {
    const container = installDom();
    const drafts = [draft("one", "same.pdf", "application/pdf"), draft("two", "same.pdf", "application/pdf")];
    await render(drafts, {
      one: { status: "uploading" },
      two: { status: "uploading" },
    });

    expect(container.querySelectorAll('[role="status"]')).toHaveLength(1);
    expect(container.querySelector('[role="status"]')?.textContent).toBe("File attachment same.pdf is uploading.");

    await render(drafts, {
      one: { status: "ready" },
      two: { status: "ready" },
    });
    expect(container.querySelector('[role="status"]')?.textContent).toBe("File attachment same.pdf is ready.");
  });

  test("uses one alert for failures and clears it when retry starts", async () => {
    const container = installDom();
    const drafts = [draft("one", "hero.png", "image/png")];
    await render(drafts, { one: { status: "error", error: "quota exceeded" } });

    expect(container.querySelectorAll('[role="alert"]')).toHaveLength(1);
    expect(container.querySelector('[role="alert"]')?.textContent).toBe(
      "Image attachment hero.png upload failed: quota exceeded.",
    );
    expect(container.querySelector('[role="status"]')?.textContent).toBe("");

    await render(drafts, { one: { status: "uploading" } });
    expect(container.querySelector('[role="alert"]')).toBeNull();
    expect(container.querySelector('[role="status"]')?.textContent).toBe("Image attachment hero.png is uploading.");
  });

  test("mutates the polite region across uploading, error, and retrying the same message", async () => {
    const container = installDom();
    const drafts = [draft("one", "hero.png", "image/png")];
    await render(drafts, { one: { status: "uploading" } });
    const politeRegion = container.querySelector('[role="status"]');
    if (!politeRegion) throw new Error("missing polite region");
    const observedText: string[] = [];
    const observer = new window.MutationObserver(() => {
      observedText.push(politeRegion.textContent ?? "");
    });
    observer.observe(politeRegion, { childList: true, characterData: true, subtree: true });

    await render(drafts, { one: { status: "error", error: "quota exceeded" } });
    await Promise.resolve();
    expect(politeRegion.textContent).toBe("");

    await render(drafts, { one: { status: "uploading" } });
    await Promise.resolve();
    observer.disconnect();

    expect(politeRegion.textContent).toBe("Image attachment hero.png is uploading.");
    expect(observedText).toEqual(["", "Image attachment hero.png is uploading."]);
  });

  test("announces removal once from the always-mounted composer owner", async () => {
    const container = installDom();
    const drafts = [draft("one", "brief.pdf", "application/pdf")];
    await render(drafts, { one: { status: "ready" } });
    await render([], {});

    expect(container.querySelector('[role="status"]')?.textContent).toBe("File attachment brief.pdf was removed.");
    await render([], {});
    expect(container.querySelector('[role="status"]')?.textContent).toBe("File attachment brief.pdf was removed.");
  });

  test("announces the over-limit refusal as readable speech, not a bare status code", async () => {
    // Screen-reader path for the production failure: the edge proxy's HTML 413
    // used to reach the alert region as "API error 413", which tells a
    // non-sighted user nothing about what happened or what to do.
    const { UPLOAD_TOO_LARGE_MESSAGE } = await import("../../../lib/project-files-errors");
    const container = installDom();
    const drafts = [draft("big", "whitepaper.png", "image/png")];
    await render(drafts, { big: { status: "error", error: UPLOAD_TOO_LARGE_MESSAGE } });

    const alert = container.querySelector('[role="alert"]');
    expect(alert).not.toBeNull();
    const spoken = alert?.textContent ?? "";
    expect(spoken).toContain("whitepaper.png");
    expect(spoken).toContain("100 MiB");
    expect(spoken).toContain("compressing");
    expect(spoken).not.toContain("API error 413");
  });
});
