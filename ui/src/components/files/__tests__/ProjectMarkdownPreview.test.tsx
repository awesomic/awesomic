import { afterEach, describe, expect, it, mock } from "bun:test";
import { parseHTML } from "linkedom";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { ApiError } from "../../../api/client";
import type { ProjectFile } from "../../../api/files";

const mockSanitize = mock((html: string, options: { FORBID_ATTR?: string[] } = {}) => {
  let sanitized = html
    .replace(/<script\b[^<]*(?:(?!<\/script>)<[^<]*)*<\/script>/gi, "")
    .replace(/<style\b[^<]*(?:(?!<\/style>)<[^<]*)*<\/style>/gi, "")
    .replace(/<svg\b[^<]*(?:(?!<\/svg>)<[^<]*)*<\/svg>/gi, "")
    .replace(/<math\b[^<]*(?:(?!<\/math>)<[^<]*)*<\/math>/gi, "")
    .replace(/\s+on\w+="[^"]*"/gi, "")
    .replace(/href="javascript:[^"]*"/gi, "");
  for (const attribute of options.FORBID_ATTR ?? []) {
    sanitized = sanitized.replace(new RegExp(`\\s+${attribute}(?:="[^"]*"|'[^']*'|=[^\\s>]+)?`, "gi"), "");
  }
  return sanitized;
});

mock.module("dompurify", () => ({ default: { sanitize: mockSanitize } }));

const { ProjectMarkdownPreview, projectMarkdownLoadErrorCopy } = await import("../ProjectMarkdownPreview");
const { MarkdownDocument } = await import("../../canvas/preview-renderers/MarkdownDocument");

function makeFile(overrides: Partial<ProjectFile> = {}): ProjectFile {
  return {
    id: "markdown-1",
    projectId: "project-1",
    parentFolderId: null,
    kind: "file",
    name: "brief.md",
    mimeType: "text/markdown",
    sizeBytes: 12,
    storagePath: "projects/project-1/brief.md",
    externalUrl: null,
    purpose: null,
    labels: [],
    metadata: {},
    uploadStatus: "active",
    currentVersionId: "version-1",
    sourceRunId: null,
    sourceTaskId: null,
    sourceTaskTitle: null,
    sourceTaskBrief: null,
    sourceTaskCreatedByName: null,
    sourceTaskCreatedByEmail: null,
    uploadedBy: "user-1",
    uploadedByName: "Test User",
    uploadedByEmail: "test@example.com",
    createdAt: "2026-07-27T00:00:00.000Z",
    updatedAt: "2026-07-27T00:00:00.000Z",
    deletedAt: null,
    ...overrides,
  };
}

function setupDom(): { root: Root; container: HTMLElement } {
  const { document, window } = parseHTML("<!doctype html><html><body><div id='root'></div></body></html>");
  Object.assign(globalThis, {
    document,
    window,
    HTMLElement: window.HTMLElement,
    SVGElement: window.SVGElement,
    Event: window.Event,
    localStorage: { getItem: () => null, setItem: () => {}, removeItem: () => {} },
    IS_REACT_ACT_ENVIRONMENT: true,
  });
  const container = document.getElementById("root");
  if (!container) throw new Error("missing root");
  return { root: createRoot(container), container };
}

afterEach(() => {
  (globalThis as { fetch?: typeof fetch }).fetch = undefined;
});

describe("projectMarkdownLoadErrorCopy", () => {
  it("distinguishes missing, forbidden, and temporary failures", () => {
    expect(projectMarkdownLoadErrorCopy(new ApiError({ status: 404 }))).toContain("deleted");
    expect(projectMarkdownLoadErrorCopy(new ApiError({ status: 403 }))).toContain("permission");
    expect(projectMarkdownLoadErrorCopy(new Error("network down"))).toContain("temporarily");
  });
});

describe("ProjectMarkdownPreview", () => {
  it("bounds large Markdown reads and labels a truncated preview", async () => {
    const { root, container } = setupDom();
    let rangeHeader: string | null = null;
    globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      rangeHeader = new Headers(init?.headers).get("Range");
      return new Response("# Bounded preview");
    }) as typeof fetch;

    await act(async () => {
      root.render(<ProjectMarkdownPreview file={makeFile({ sizeBytes: 2 * 1024 * 1024 })} />);
    });
    await act(async () => {
      await Promise.resolve();
    });

    expect(rangeHeader).toBe("bytes=0-1048575");
    expect(container.textContent).toContain("Preview truncated");
    expect(container.querySelector(".prose-markdown-render")?.textContent).toContain("Bounded preview");
    act(() => root.unmount());
  });

  it("keeps the loading surface stable and retries a failed load", async () => {
    const { root, container } = setupDom();
    let attempts = 0;
    globalThis.fetch = (async () => {
      attempts += 1;
      if (attempts === 1) {
        return new Response(JSON.stringify({ message: "unavailable" }), {
          status: 503,
          headers: { "content-type": "application/json" },
        });
      }
      return new Response("# Recovered");
    }) as typeof fetch;

    await act(async () => {
      root.render(<ProjectMarkdownPreview file={makeFile()} />);
    });
    expect(container.textContent).toContain("temporarily unavailable");

    const retry = Array.from(container.querySelectorAll("button")).find((button) => button.textContent === "Retry");
    expect(retry).toBeDefined();
    await act(async () => {
      retry?.dispatchEvent(new window.Event("click", { bubbles: true }));
      await Promise.resolve();
    });
    await act(async () => {
      await Promise.resolve();
    });

    expect(attempts).toBe(2);
    expect(container.querySelector(".prose-markdown-render")?.textContent).toContain("Recovered");
    act(() => root.unmount());
  });

  it("ignores an older response after the target file changes", async () => {
    const { root, container } = setupDom();
    let resolveOld: ((response: Response) => void) | undefined;
    let resolveNew: ((response: Response) => void) | undefined;
    globalThis.fetch = ((input: RequestInfo | URL) => {
      const request = new Promise<Response>((resolve) => {
        if (String(input).includes("markdown-1")) resolveOld = resolve;
        else resolveNew = resolve;
      });
      return request;
    }) as typeof fetch;

    await act(async () => {
      root.render(<ProjectMarkdownPreview file={makeFile()} />);
    });
    await act(async () => {
      root.render(
        <ProjectMarkdownPreview file={makeFile({ id: "markdown-2", name: "new.md", currentVersionId: "version-2" })} />,
      );
    });
    await act(async () => {
      resolveNew?.(new Response("# Current"));
      await Promise.resolve();
    });
    await act(async () => {
      await Promise.resolve();
    });
    expect(container.querySelector(".prose-markdown-render")?.textContent).toContain("Current");

    await act(async () => {
      resolveOld?.(new Response("# Stale"));
      await Promise.resolve();
    });
    await act(async () => {
      await Promise.resolve();
    });
    expect(container.querySelector(".prose-markdown-render")?.textContent).toContain("Current");
    expect(container.textContent).not.toContain("Stale");
    act(() => root.unmount());
  });

  it("keeps the rendered document in place when the file catalog refreshes with the same rows", async () => {
    const { root, container } = setupDom();
    globalThis.fetch = (async () => new Response("# Stable\n\n![Hero](hero.png)")) as typeof fetch;
    const markdown = makeFile({ sizeBytes: 512 });
    const hero = makeFile({ id: "image-1", name: "hero.png", storagePath: "projects/project-1/hero.png" });

    await act(async () => {
      root.render(<ProjectMarkdownPreview file={markdown} files={[markdown, hero]} />);
    });
    await act(async () => {
      await Promise.resolve();
    });
    const article = container.querySelector(".prose-markdown-render");
    expect(container.querySelector(".prose-markdown-render img")?.getAttribute("src")).toBe(
      "/api/files/image-1/stream",
    );

    await act(async () => {
      root.render(<ProjectMarkdownPreview file={{ ...markdown }} files={[{ ...markdown }, { ...hero }]} />);
    });
    await act(async () => {
      await Promise.resolve();
    });
    expect(container.querySelector(".prose-markdown-render")).toBe(article);
    expect(container.textContent).not.toContain("Rendering preview");
    act(() => root.unmount());
  });

  it("swaps in newly resolvable images without the loading state when only the resolver changes", async () => {
    const { root, container } = setupDom();
    const source = "# Report\n\n![Hero](hero.png)";
    await act(async () => {
      root.render(<MarkdownDocument source={source} resolveImage={() => null} />);
    });
    await act(async () => {
      await Promise.resolve();
    });
    const article = container.querySelector(".prose-markdown-render");
    expect(article?.textContent).toContain("Image omitted: Hero");

    // The agent wrote the image while the report was open: a new resolver, the same text.
    await act(async () => {
      root.render(<MarkdownDocument source={source} resolveImage={() => "/api/files/image-1/stream"} />);
    });
    expect(container.textContent).not.toContain("Rendering preview");
    await act(async () => {
      await Promise.resolve();
    });
    expect(container.querySelector(".prose-markdown-render")).toBe(article);
    expect(container.querySelector(".prose-markdown-render img")?.getAttribute("src")).toBe(
      "/api/files/image-1/stream",
    );
    act(() => root.unmount());
  });
});
