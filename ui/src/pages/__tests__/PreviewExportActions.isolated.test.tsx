import { afterEach, beforeEach, describe, expect, it, mock } from "bun:test";
import { parseHTML } from "linkedom";
import { act, type ButtonHTMLAttributes, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import type { PreviewNavigation } from "@/lib/preview-navigation";

// Runs in its own process in the per-file UI sweep because its module mocks are process-global.
const passthrough = ({ children }: { children?: ReactNode }) => <>{children}</>;
mock.module("@/api/cwd-files", () => ({ buildFileDownloadUrl: (_s: string, path: string) => `/dl/${path}` }));
class ApiError extends Error {
  constructor(readonly status: number) {
    super(`HTTP ${status}`);
  }
}
let exportStatus: number | null = null;
mock.module("@/api/client", () => ({ ApiError }));
mock.module("@/api/exports", () => ({
  downloadAgentSessionPresentation: async () => {
    if (exportStatus !== null) throw new ApiError(exportStatus);
    return { filename: "Deck.pptx", sizeBytes: 1 };
  },
}));
mock.module("@/components/ui", () => ({
  Button: ({
    children,
    variant: _v,
    size: _s,
    asChild,
    ...props
  }: ButtonHTMLAttributes<HTMLButtonElement> & { variant?: string; size?: string; asChild?: boolean }) =>
    asChild ? <>{children}</> : <button {...props}>{children}</button>,
  DropdownMenu: passthrough,
  DropdownMenuContent: ({ children }: { children?: ReactNode }) => <div data-menu>{children}</div>,
  DropdownMenuItem: ({
    children,
    onSelect,
    disabled,
  }: {
    children?: ReactNode;
    onSelect?: () => void;
    disabled?: boolean;
  }) => (
    <div
      data-item
      data-disabled={disabled ? "" : undefined}
      role="menuitem"
      tabIndex={-1}
      onClick={disabled ? undefined : onSelect}
      onKeyDown={disabled ? undefined : onSelect}
    >
      {children}
    </div>
  ),
  DropdownMenuTrigger: passthrough,
  Tooltip: passthrough,
  TooltipTrigger: passthrough,
  TooltipContent: () => null,
}));

const { PreviewExportActions } = await import("../PreviewExportActions");

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const slide: PreviewNavigation = {
  kind: "slide",
  bundleRoot: "deck",
  entries: [{ path: "deck/s1/index.html", label: "Slide 1" }],
  currentIndex: 0,
  total: 1,
  currentPath: "deck/s1/index.html",
  currentLabel: "Slide 1",
  previousPath: null,
  nextPath: null,
};
const file = (path: string) => ({ path, mimeType: "text/csv", size: 1 });
let root: Root;
let container: HTMLElement;

beforeEach(() => {
  const { window, document } = parseHTML("<html><body><div id='root'></div></body></html>");
  globalThis.window = window as unknown as Window & typeof globalThis;
  globalThis.document = document as unknown as Document;
  globalThis.HTMLElement = window.HTMLElement as typeof HTMLElement;
  container = document.getElementById("root") as HTMLElement;
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
});

async function render(
  navigation: PreviewNavigation | null,
  downloads: ReturnType<typeof file>[],
  shownPath: string | null = null,
) {
  await act(async () =>
    root.render(
      <PreviewExportActions
        sessionId="s-1"
        navigation={navigation}
        activeBundleRoot="deck"
        shownPath={shownPath}
        downloads={downloads}
        latestFileWriteSeq={0}
        runSettledSeq={0}
        fallbackFilename="Deck.pptx"
        generating={false}
        reorderSaving={false}
        viewingHistory={false}
        viewingArchivedSession={false}
        onAccessLoss={() => false}
      />,
    ),
  );
  return {
    triggers: container.querySelectorAll("button, a[download]").length,
    menuItems: container.querySelectorAll("[data-item]"),
    chevron: container.querySelector("svg.lucide-chevron-down"),
  };
}

describe("PreviewExportActions", () => {
  it("renders nothing without options", async () => {
    expect((await render(null, [])).triggers).toBe(0);
  });

  it("renders one plain button for a single file or a lone presentation", async () => {
    const single = await render(null, [file("a.csv")]);
    expect(single.triggers).toBe(1);
    expect(single.menuItems.length).toBe(0);
    expect(single.chevron).toBeNull();
    expect(container.querySelector("a[download]")?.getAttribute("href")).toBe("/dl/a.csv");
    const pptx = await render(slide, []);
    expect(pptx.triggers).toBe(1);
    expect(pptx.chevron).toBeNull();
    expect(container.querySelector("button")?.getAttribute("aria-label")).toBe("Download PowerPoint");
  });

  it("merges PowerPoint and files into ONE menu button with a chevron", async () => {
    const both = await render(slide, [file("deck/a.csv"), file("deck/b.zip")]);
    expect(container.querySelectorAll("button").length).toBe(1);
    expect(both.chevron).not.toBeNull();
    expect(both.menuItems.length).toBe(3);
    expect(both.menuItems[0]?.textContent).toBe("PowerPoint (.pptx)");
    const files = await render(null, [file("a.csv"), file("b.zip")]);
    expect(container.querySelectorAll("button").length).toBe(1);
    expect(files.menuItems.length).toBe(2);
    const deckAndOneFile = await render(slide, [file("deck/a.csv")]);
    expect(deckAndOneFile.menuItems.length).toBe(2);
  });

  it("downloads the file on screen, not another file the bundle declares", async () => {
    const lone = await render(null, [], "cover/cover-photo.png");
    expect(lone.chevron).toBeNull();
    expect(container.querySelector("a[download]")?.getAttribute("href")).toBe("/dl/cover/cover-photo.png");
    const withVideo = await render(null, [file("cover/cover-video.mp4")], "cover/cover-photo.png");
    expect(withVideo.chevron).not.toBeNull();
    expect([...container.querySelectorAll("a[download]")].map((link) => link.getAttribute("href"))).toEqual([
      "/dl/cover/cover-photo.png",
      "/dl/cover/cover-video.mp4",
    ]);
  });

  it("keeps the PowerPoint failure reason visible in the menu", async () => {
    exportStatus = 422;
    try {
      const menu = await render(slide, [file("deck/a.csv")]);
      await act(async () => (menu.menuItems[0] as HTMLElement).click());
      const item = container.querySelectorAll("[data-item]")[0];
      expect(item?.textContent).toBe("PowerPoint download unavailable until the presentation changes");
      expect(item?.hasAttribute("data-disabled")).toBe(true);
    } finally {
      exportStatus = null;
    }
  });
});
