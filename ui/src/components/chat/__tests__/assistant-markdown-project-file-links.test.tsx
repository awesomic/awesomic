/**
 * A path in an agent reply is a link when the project's file list — the same
 * catalog Files shows — says it names a file, whatever the file's type, with or
 * without a `:line` position. A file the preview cannot show opens in Files.
 */
import { afterEach, describe, expect, mock, test } from "bun:test";
import { parseHTML } from "linkedom";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { renderToString } from "react-dom/server";
import { TooltipProvider } from "../../ui";
import { AssistantMarkdown, renderSafeMarkdownNode, type WorkspaceTargetKind } from "../assistant-markdown";

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const SESSION_ID = "11111111-1111-4111-8111-111111111111";
const WORKSPACE = "/vercel/sandbox/artifacts/projects/22222222-2222-4222-8222-222222222222";
const PROJECT_FILES = new Set(["index.html", "Makefile", "dist/assets.zip", "docs/brief.md"]);

const listed = (path: string): WorkspaceTargetKind => (PROJECT_FILES.has(path) ? "file" : "missing");

let mountedRoot: Root | null = null;
afterEach(() => {
  if (mountedRoot) {
    act(() => mountedRoot?.unmount());
    mountedRoot = null;
  }
});

function parse(markup: string): ChildNode {
  const { document, window } = parseHTML(`<!doctype html><html><body>${markup}</body></html>`);
  Object.assign(globalThis, { document, window, Node: window.Node, Element: window.Element });
  const node = document.body.firstChild;
  if (!node) throw new Error("missing markdown node");
  return node as unknown as ChildNode;
}

function render(
  markup: string,
  options: {
    kind?: (path: string) => WorkspaceTargetKind;
    files?: ReadonlyMap<string, { seq: number; deletedAt: string | null }>;
    onFileClick?: (path: string, options?: unknown) => void;
    onFolderClick?: (path: string) => void;
    replyFolders?: readonly string[];
  } = {},
) {
  return renderSafeMarkdownNode(parse(markup), "reply", {
    sessionId: SESSION_ID,
    onFileClick: options.onFileClick ?? (() => {}),
    onFolderClick: options.onFolderClick ?? (() => {}),
    workspaceTargetKind: options.kind ?? listed,
    messageSeq: 7,
    files: options.files ?? new Map(),
    firstFileWriteSeqs: new Map(),
    activeTurnStartSeq: null,
    pendingFileOpen: null,
    ...(options.replyFolders ? { replyFolders: options.replyFolders } : {}),
  });
}

function hrefs(markup: string, options?: Parameters<typeof render>[1]): string[] {
  const html = renderToString(render(markup, options));
  const doc = parseHTML(`<!doctype html><html><body>${html}</body></html>`).document;
  return Array.from(doc.querySelectorAll("a")).map((a) => new URL(a.getAttribute("href") ?? "").pathname);
}

function click(markup: string, options: Parameters<typeof render>[1]): void {
  const node = render(markup, options);
  const container = (globalThis as unknown as { document: Document }).document.body;
  container.innerHTML = "";
  mountedRoot = createRoot(container);
  act(() => mountedRoot?.render(node));
  const link = container.querySelector("a");
  if (!link) throw new Error("no link rendered");
  act(() => (link as HTMLElement).click());
}

const fileUrl = (path: string) => `/api/agent/sessions/${SESSION_ID}/files/${path}`;

describe("agent reply links resolve against the project's files", () => {
  test("a file cited at a line opens that file, in all three ways a reply can name it", () => {
    expect(hrefs(`<p>Updated <a href="${WORKSPACE}/index.html:164">index.html</a>.</p>`)).toEqual([
      fileUrl("index.html"),
    ]);
    expect(hrefs("<p>See <code>index.html:164</code></p>")).toEqual([fileUrl("index.html")]);
    expect(hrefs("<p>Changed docs/brief.md:3 as asked.</p>")).toEqual([fileUrl("docs/brief.md")]);
  });

  test("a file the preview cannot show is a link that opens Files, not the preview", () => {
    const onFileClick = mock((_path: string) => undefined);
    const onFolderClick = mock((_path: string) => undefined);
    click("<p>Run <code>Makefile:12</code></p>", { onFileClick, onFolderClick });

    expect(onFolderClick).toHaveBeenCalledWith("Makefile");
    expect(onFileClick).not.toHaveBeenCalled();
    expect(hrefs(`<p><a href="${WORKSPACE}/dist/assets.zip">the zip</a></p>`)).toEqual([fileUrl("dist/assets.zip")]);
  });

  test("a previewable file still opens in the preview", () => {
    const onFileClick = mock((_path: string) => undefined);
    const onFolderClick = mock((_path: string) => undefined);
    click(`<p><a href="${WORKSPACE}/index.html:164">index.html</a></p>`, { onFileClick, onFolderClick });

    expect(onFileClick).toHaveBeenCalledWith("index.html");
    expect(onFolderClick).not.toHaveBeenCalled();
  });

  test("a click hands on the folders the reply named, and only when it named some", () => {
    const onFileClick = mock((_path: string, _options?: unknown) => undefined);
    click(`<p><a href="${WORKSPACE}/index.html">index.html</a></p>`, {
      onFileClick,
      replyFolders: ["videos/deep-scripts"],
    });
    expect(onFileClick).toHaveBeenCalledWith("index.html", { replyFolders: ["videos/deep-scripts"] });

    const plain = mock((_path: string, _options?: unknown) => undefined);
    click(`<p><a href="${WORKSPACE}/index.html">index.html</a></p>`, { onFileClick: plain });
    expect(plain).toHaveBeenCalledWith("index.html");
  });

  test("a reply that names its folder hands that folder to a short link's click", () => {
    const { document, window } = parseHTML("<!doctype html><html><body></body></html>");
    // linkedom's own DOMParser drops a bare `<body>` fragment, so parse it as a full document.
    class FullDocumentParser {
      parseFromString(markup: string): Document {
        return parseHTML(`<!doctype html><html>${markup}</html>`).document as unknown as Document;
      }
    }
    Object.assign(globalThis, {
      document,
      window,
      Node: window.Node,
      Element: window.Element,
      HTMLElement: window.HTMLElement,
      DOMParser: FullDocumentParser,
    });
    const onFileClick = mock((_path: string, _options?: unknown) => undefined);
    const container = document.body as unknown as HTMLElement;
    mountedRoot = createRoot(container);
    act(() =>
      mountedRoot?.render(
        <TooltipProvider>
          <AssistantMarkdown
            text={"Files are in `videos/deep-scripts/`:\n\n- [Intro](01-intro/SCRIPT.md)"}
            sessionId={SESSION_ID}
            onFileClick={onFileClick}
            onFolderClick={() => {}}
            workspaceTargetKind={(path) => (path === "01-intro/SCRIPT.md" ? "file" : "missing")}
            messageSeq={7}
            fileReadiness={{
              files: new Map(),
              firstFileWriteSeqs: new Map(),
              activeTurnStartSeq: null,
              pendingFileOpen: null,
            }}
          />
        </TooltipProvider>,
      ),
    );
    const link = Array.from(container.querySelectorAll("a")).find((a) => a.textContent === "Intro");
    if (!link) throw new Error("no short link rendered");
    act(() => (link as HTMLElement).click());
    expect(onFileClick).toHaveBeenCalledWith("01-intro/SCRIPT.md", { replyFolders: ["videos/deep-scripts"] });
  });

  test("a path the project does not list never links from prose or as a type only Files opens", () => {
    for (const markup of [
      "<p>See docs/plan.md for details.</p>",
      "<p>Run <code>tools/Makefile</code>.</p>",
      `<p>Get <a href="${WORKSPACE}/dist/other.zip">the zip</a>.</p>`,
    ]) {
      expect(renderToString(render(markup))).not.toContain("<a");
    }
  });

  test("a formatted previewable path the project does not list is still probed on click", () => {
    // Seeded copies of project files, ignored build outputs and basename-only
    // images are readable from the workspace without being project files.
    expect(hrefs("<p>See <code>.studio/refs/project-files/brief.pdf</code></p>")).toEqual([
      fileUrl(".studio/refs/project-files/brief.pdf"),
    ]);
    expect(hrefs("<p>Only <code>match-now.png</code> matched.</p>")).toEqual([fileUrl("match-now.png")]);
  });

  test("a file this session just wrote links before the project list catches up", () => {
    expect(
      hrefs("<p>Created <code>about.html</code></p>", {
        files: new Map([["about.html", { seq: 3, deletedAt: null }]]),
      }),
    ).toEqual([fileUrl("about.html")]);
  });

  test("an unknown formatted path resolves on tap while unknown prose stays plain", () => {
    const pending = () => "pending" as const;
    expect(
      renderToString(render(`<p><a href="${WORKSPACE}/index.html:164">index.html</a></p>`, { kind: pending })),
    ).toContain("<a");
    for (const command of ["Makefile", "bun test", "--force", "useState"]) {
      const formatted = renderToString(render(`<p><code>${command}</code></p>`, { kind: pending }));
      expect(formatted).not.toContain("<button");
    }
    const onFolderClick = mock((_path: string) => undefined);
    const node = render("<p><code>tools/Makefile:12</code></p>", { kind: pending, onFolderClick });
    const container = (globalThis as unknown as { document: Document }).document.body;
    container.innerHTML = "";
    mountedRoot = createRoot(container);
    act(() => mountedRoot?.render(node));
    act(() => (container.querySelector("button") as HTMLButtonElement).click());
    expect(onFolderClick).toHaveBeenCalledWith("tools/Makefile");
    const prose = renderToString(render("<p>See delivery/screens for the images.</p>", { kind: pending }));
    expect(prose).not.toContain("<a");
    expect(prose).not.toContain("<button");
    expect(
      hrefs("<p>Created <code>about.html</code></p>", {
        kind: pending,
        files: new Map([["about.html", { seq: 3, deletedAt: null }]]),
      }),
    ).toEqual([fileUrl("about.html")]);
  });

  test("a file this session wrote that only Files could show links straight to its bytes until Files lists it", () => {
    const onFileClick = mock((_path: string) => undefined);
    const onFolderClick = mock((_path: string) => undefined);
    click("<p>Packed <code>out/site.zip</code></p>", {
      onFileClick,
      onFolderClick,
      files: new Map([["out/site.zip", { seq: 3, deletedAt: null }]]),
    });

    expect(onFileClick).not.toHaveBeenCalled();
    expect(onFolderClick).not.toHaveBeenCalled();
    expect(
      hrefs("<p>Packed <code>out/site.zip</code></p>", {
        files: new Map([["out/site.zip", { seq: 3, deletedAt: null }]]),
      }),
    ).toEqual([fileUrl("out/site.zip")]);
  });

  test("a chat with no project keeps probing previewable paths and never links the rest", () => {
    const unknown = () => "unknown" as const;
    expect(hrefs(`<p><a href="${WORKSPACE}/index.html:164">index.html</a></p>`, { kind: unknown })).toEqual([
      fileUrl("index.html"),
    ]);
    expect(renderToString(render("<p><code>Makefile</code></p>", { kind: unknown }))).not.toContain("<a");
    expect(renderToString(render("<p>See index.html</p>", { kind: unknown }))).not.toContain("<a");
  });
});

describe("agent reply folders open in Files", () => {
  const FOLDERS = new Set(["delivery/screens", "images"]);
  const folderKind = (path: string): WorkspaceTargetKind =>
    FOLDERS.has(path) ? "folder" : PROJECT_FILES.has(path) ? "file" : "missing";

  function folderButtons(markup: string, kind: (path: string) => WorkspaceTargetKind = folderKind) {
    const html = renderToString(render(markup, { kind }));
    const doc = parseHTML(`<!doctype html><html><body>${html}</body></html>`).document;
    return Array.from(doc.querySelectorAll("button")).map((button) => ({
      label: button.getAttribute("aria-label"),
      text: button.textContent,
      styledAsLink: button.hasAttribute("data-chat-folder-link"),
    }));
  }

  test("a folder named in plain prose links, with or without its trailing slash", () => {
    expect(folderButtons("<p>Screenshots are in delivery/screens/ now.</p>")).toEqual([
      { label: "Open delivery/screens/ in Files", text: "delivery/screens/", styledAsLink: true },
    ]);
    expect(folderButtons("<p>Saved to delivery/screens.</p>")).toEqual([
      { label: "Open delivery/screens/ in Files", text: "delivery/screens", styledAsLink: true },
    ]);
    expect(folderButtons("<p>Moved to images/</p>")).toEqual([
      { label: "Open images/ in Files", text: "images/", styledAsLink: true },
    ]);
  });

  test("an absolute container path to a workspace folder links in code, links and prose", () => {
    for (const markup of [
      `<p><code>${WORKSPACE}/delivery/screens/</code></p>`,
      `<p><a href="${WORKSPACE}/delivery/screens/">screens</a></p>`,
      `<p>All in ${WORKSPACE}/delivery/screens/ for review.</p>`,
    ]) {
      expect(folderButtons(markup).map((button) => button.label)).toEqual(["Open delivery/screens/ in Files"]);
    }
  });

  test("prose links only a folder Files lists, never a path-shaped phrase", () => {
    for (const markup of [
      "<p>Use and/or as needed.</p>",
      "<p>See delivery/unknown/ later.</p>",
      "<p>Ratio 1/2 holds.</p>",
      "<p>Outside: /etc/screens/ stays plain.</p>",
    ]) {
      expect(folderButtons(markup)).toEqual([]);
    }
    expect(folderButtons("<p>Screenshots are in delivery/screens/ now.</p>", () => "pending")).toEqual([]);
  });

  test("a prose folder next to a prose file keeps both links", () => {
    const html = renderToString(
      render("<p>Read docs/brief.md, then open delivery/screens/.</p>", { kind: folderKind }),
    );
    expect(html).toContain(`${fileUrl("docs/brief.md")}"`);
    expect(html).toContain('aria-label="Open delivery/screens/ in Files"');
    expect(html).toContain("</button>.");
  });

  test("tapping a prose folder opens exactly that folder", () => {
    const onFolderClick = mock((_path: string) => undefined);
    const node = render("<p>Screenshots are in delivery/screens/ now.</p>", { kind: folderKind, onFolderClick });
    const container = (globalThis as unknown as { document: Document }).document.body;
    container.innerHTML = "";
    mountedRoot = createRoot(container);
    act(() => mountedRoot?.render(node));
    const button = container.querySelector("button");
    if (!button) throw new Error("no folder button rendered");
    act(() => (button as HTMLElement).click());

    expect(onFolderClick).toHaveBeenCalledWith("delivery/screens");
  });
});
