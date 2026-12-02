import { afterEach, describe, expect, it, mock } from "bun:test";
import { parseHTML } from "linkedom";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { renderToString } from "react-dom/server";
import { MemoryRouter } from "react-router-dom";
import type { AgentEventEnvelope, AgentEventPayload, AgentSessionStatus } from "../../../api/agent-session";
import {
  type AgentSessionDisplayState,
  resolveAgentSessionDisplayState,
} from "../../../lib/agent-session-display-state";
import { findOpenQuestion } from "../../../lib/open-question";
import { buildTurnWorkPreviews, type TurnWorkPreview } from "../../../lib/turn-work-preview";
import { useChatSessionStore } from "../../../stores/chat-session-store";
import * as uiComponents from "../../ui";
import { TooltipProvider } from "../../ui";
import { UserMessageContent } from "../UserMessageContent";

// The real ConfirmDialog is a Radix AlertDialog that renders into a portal, which
// linkedom doesn't surface in the test DOM. Swap in an inline double so the
// destructive-confirm flow is assertable without depending on portal rendering.
function MockConfirmDialog({
  open,
  onConfirm,
  onOpenChange,
  confirmLabel = "Confirm",
}: {
  open: boolean;
  onConfirm: () => void;
  onOpenChange: (open: boolean) => void;
  confirmLabel?: string;
}) {
  if (!open) return null;
  return createElement(
    "button",
    {
      type: "button",
      "data-testid": "confirm-action",
      onClick: () => {
        onConfirm();
        onOpenChange(false);
      },
    },
    confirmLabel,
  );
}

const mockedUi = { ...uiComponents, ConfirmDialog: MockConfirmDialog };
mock.module("@/assets/provider-logos/claude-code.svg", () => ({ default: "claude-code.svg" }));
mock.module("@/assets/provider-logos/codex.svg", () => ({ default: "codex.svg" }));
mock.module("@/assets/provider-logos/opencode.svg", () => ({ default: "opencode.svg" }));
mock.module("@/components/ui", () => mockedUi);
// AgentChatView imports primitives via the relative "../ui" specifier; mock that
// resolved module too so the ConfirmDialog double actually reaches the component.
mock.module("../../ui", () => mockedUi);
mock.module("sonner", () => ({ toast: { success: mock(() => undefined), error: mock(() => undefined) } }));

/**
 * The provider logo's file name. The svg mocks above only apply when this file is the first
 * in the process to import the logo; a sibling suite that loaded it first leaves the real
 * asset path, so compare by file name.
 */
function logoFile(src: string | null | undefined): string | null {
  return src ? (src.split("/").pop() ?? src) : null;
}

const { AgentChatView, renderSafeMarkdownNode } = await import("../AgentChatView");
const { DesktopReasoningWorkspace } = await import("../DesktopReasoningWorkspace");

(globalThis as unknown as { localStorage: Storage }).localStorage = {
  getItem: () => null,
  setItem: () => {},
  removeItem: () => {},
  clear: () => {},
  key: () => null,
  length: 0,
} as Storage;
(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let mountedRoot: Root | null = null;

afterEach(() => {
  if (mountedRoot) {
    act(() => mountedRoot?.unmount());
    mountedRoot = null;
  }
  useChatSessionStore.getState().reset();
});

function installDom(mobileViewport = false): HTMLElement {
  const { window } = parseHTML('<!doctype html><html><body><div id="root"></div></body></html>');
  const globals = globalThis as unknown as {
    window: Window;
    document: Document;
    HTMLElement: typeof HTMLElement;
    HTMLButtonElement: typeof HTMLButtonElement;
    Element: typeof Element;
    Node: typeof Node;
    DOMParser: typeof DOMParser;
    getComputedStyle: typeof getComputedStyle;
    navigator: Navigator;
    requestAnimationFrame: typeof requestAnimationFrame;
    cancelAnimationFrame: typeof cancelAnimationFrame;
  };
  globals.window = window as unknown as Window;
  globals.document = window.document as unknown as Document;
  globals.HTMLElement = window.HTMLElement as unknown as typeof HTMLElement;
  globals.HTMLButtonElement = window.HTMLButtonElement as unknown as typeof HTMLButtonElement;
  globals.Element = window.Element as unknown as typeof Element;
  globals.Node = window.Node as unknown as typeof Node;
  globals.DOMParser = window.DOMParser as unknown as typeof DOMParser;
  globals.getComputedStyle = (() => ({ animationName: "none" })) as unknown as typeof getComputedStyle;
  globals.navigator = window.navigator as unknown as Navigator;
  globals.window.matchMedia = (() => ({
    matches: mobileViewport,
    addEventListener() {},
    removeEventListener() {},
  })) as unknown as typeof window.matchMedia;
  globals.requestAnimationFrame = (callback) => setTimeout(callback, 0) as unknown as number;
  globals.cancelAnimationFrame = (id) => clearTimeout(id);
  const rootElement = window.document.getElementById("root");
  if (!rootElement) throw new Error("missing test root");
  return rootElement as unknown as HTMLElement;
}

function env(
  seq: number,
  type: AgentEventEnvelope["messageType"],
  content: AgentEventPayload,
  parentId: string | null = null,
  subagentId: string | null = null,
): AgentEventEnvelope {
  return {
    id: `env-${seq}`,
    sessionId: "session-1",
    seq,
    role: type === "tool_result" ? "tool" : type === "message" ? "assistant" : "system",
    messageType: type,
    content,
    parentId,
    subagentId,
    createdAt: `2026-05-28T12:00:${String(seq).padStart(2, "0")}.000Z`,
  };
}

function renderChat(
  envelopes: readonly AgentEventEnvelope[],
  currentUser: { id: string; email: string; name: string; avatarUrl: string | null } | null = null,
  fallbackModel: Parameters<typeof AgentChatView>[0]["fallbackModel"] = "claude-sonnet-5",
  loading = false,
  compacting = false,
  onFileClick?: (path: string) => void,
  workPreviews?: readonly TurnWorkPreview[],
  liveInstantRead = false,
  extraProps: {
    activeOverlaysOnly?: boolean;
    durableEnvelopeIds?: ReadonlySet<string>;
    canEditTask?: boolean;
    displayState?: AgentSessionDisplayState;
    testMobileViewport?: boolean;
  } & Pick<Parameters<typeof AgentChatView>[0], "taskId" | "onRetrySent"> = {},
): HTMLElement {
  const { testMobileViewport = false, ...agentProps } = extraProps;
  const rootElement = installDom(testMobileViewport);
  useChatSessionStore.getState().setSessionId("session-1");
  if (liveInstantRead) {
    for (const envelope of envelopes) {
      if (envelope.content.type === "boot_note") {
        useChatSessionStore.getState().recordInstantReadDelivery(envelope, "live");
      }
    }
  }
  useChatSessionStore.getState().appendEnvelopes(envelopes);
  mountedRoot = createRoot(rootElement);
  try {
    act(() => {
      mountedRoot?.render(
        <MemoryRouter>
          <TooltipProvider>
            <AgentChatViewTestHost
              currentUser={currentUser}
              fallbackModel={fallbackModel}
              suppliedWorkPreviews={workPreviews}
              loading={loading}
              compacting={compacting}
              canEditTask={agentProps.canEditTask ?? true}
              {...(agentProps.activeOverlaysOnly !== undefined
                ? { activeOverlaysOnly: agentProps.activeOverlaysOnly }
                : {})}
              {...(agentProps.durableEnvelopeIds ? { durableEnvelopeIds: agentProps.durableEnvelopeIds } : {})}
              {...(onFileClick ? { onFileClick } : {})}
              {...agentProps}
            />
          </TooltipProvider>
        </MemoryRouter>,
      );
    });
  } catch (error) {
    if (error instanceof AggregateError) {
      throw new Error(error.errors.map((item) => (item instanceof Error ? item.stack : String(item))).join("\n"));
    }
    throw error;
  }
  return rootElement;
}

/**
 * Stands in for AgentV2Page: resolves ONE display state and hands the same
 * object to the transcript, exactly like the page does. Tests that need the
 * badge and the transcript to disagree inject `displayState` directly.
 */
function AgentChatViewTestHost({
  suppliedWorkPreviews,
  displayState,
  ...props
}: Omit<Parameters<typeof AgentChatView>[0], "workPreviews" | "displayState"> & {
  suppliedWorkPreviews?: readonly TurnWorkPreview[];
  displayState?: AgentSessionDisplayState;
}) {
  const envelopes = useChatSessionStore((state) => state.envelopes);
  const resolved =
    displayState ??
    resolveAgentSessionDisplayState({
      fallbackStatus: null,
      sessionStatus: latestLifecycleStatus(envelopes),
      initialStatus: null,
    });
  const workPreviews =
    suppliedWorkPreviews ?? buildTurnWorkPreviews(envelopes, { resolvedCurrentStatus: resolved.status });
  return (
    <AgentChatView
      {...props}
      displayState={resolved}
      workPreviews={workPreviews}
      openQuestion={findOpenQuestion([], envelopes, "session-1")}
    />
  );
}

function latestLifecycleStatus(envelopes: readonly AgentEventEnvelope[]): AgentSessionStatus | null {
  for (let index = envelopes.length - 1; index >= 0; index -= 1) {
    const content = envelopes[index]?.content;
    if (content?.type === "lifecycle") return content.status;
  }
  return null;
}

function activityContentStates(container: HTMLElement): string[] {
  return Array.from(container.querySelectorAll("[data-slot='collapsible-content']")).map(
    (node) => node.getAttribute("data-state") ?? "",
  );
}

describe("UserMessageContent", () => {
  it("renders selected skills on user messages", () => {
    const html = renderToString(
      <UserMessageContent
        text="Use this skill"
        skills={[{ id: "skill-1", slug: "artifact-planning", name: "Artifact Planning", insertAt: 4 }]}
      />,
    );

    expect(html).toContain("Artifact Planning");
    expect(html).toContain("/artifact-planning");
    expect(html).toContain("Use ");
    expect(html).toContain("this skill");
  });

  it("renders multiple selected skills at their stored insertion points", () => {
    const html = renderToString(
      <UserMessageContent
        text="Build a launch page"
        skills={[
          { id: "skill-brand", slug: "brand-voice", name: "Brand Voice", insertAt: 0 },
          { id: "skill-seo", slug: "seo", name: "SEO", insertAt: 15 },
        ]}
      />,
    );

    expect(html).toContain("Brand Voice");
    expect(html).toContain("/brand-voice");
    expect(html).toContain("SEO");
    expect(html).toContain("/seo");
    expect(html).toContain("Build a launch");
    expect(html).toContain(">page</span>");
  });

  it("renders attached images below the user-authored message", () => {
    const html = renderToString(
      <UserMessageContent
        text="make the background blue"
        skills={[]}
        attachments={[
          {
            type: "image",
            fileId: "file-1",
            name: "source.png",
            mimeType: "image/png",
            mask: { fileId: "mask-1", name: "mask.png", mimeType: "image/png" },
          },
        ]}
      />,
    );

    expect(html).toContain("make the background blue");
    expect(html).toContain("/api/files/file-1/stream");
    expect(html).toContain("source.png");
    expect(html).toContain("mask");
    expect(html).not.toContain("If this message asks");
  });

  it("renders generic file attachments below the user-authored message", () => {
    const html = renderToString(
      <UserMessageContent
        text="reuse this code"
        skills={[]}
        attachments={[{ type: "file", fileId: "file-1", name: "source.html", mimeType: "text/plain" }]}
      />,
    );

    expect(html).toContain("reuse this code");
    expect(html).toContain("/api/files/file-1/stream");
    expect(html).toContain("source.html");
    expect(html).toContain("Attached files");
  });

  it("opens a previewable uploaded file with its exact workspace path", () => {
    const root = installDom();
    const clicked = mock((_path: string) => undefined);
    mountedRoot = createRoot(root);
    act(() =>
      mountedRoot?.render(
        <UserMessageContent
          text="review this PDF"
          skills={[]}
          attachments={[
            {
              type: "file",
              fileId: "file-1",
              name: "Workshop.pdf",
              mimeType: "application/pdf",
              workspacePath: "references/project-files/file-1-Workshop with notes.pdf",
            },
          ]}
          onFileClick={clicked}
        />,
      ),
    );

    const link = root.querySelector("a");
    expect(link?.getAttribute("href")).toBe("/api/files/file-1/stream");
    const event = dispatchClick(link);
    expect(event.defaultPrevented).toBe(true);
    expect(clicked).toHaveBeenCalledWith("references/project-files/file-1-Workshop with notes.pdf");
  });

  it("does not intercept modifier clicks on previewable uploaded files", () => {
    const root = installDom();
    const clicked = mock((_path: string) => undefined);
    mountedRoot = createRoot(root);
    act(() =>
      mountedRoot?.render(
        <UserMessageContent
          text="review this PDF"
          skills={[]}
          attachments={[
            {
              type: "file",
              fileId: "file-1",
              name: "Workshop.pdf",
              mimeType: "application/pdf",
              workspacePath: "references/project-files/file-1-Workshop.pdf",
            },
          ]}
          onFileClick={clicked}
        />,
      ),
    );

    const event = dispatchClick(root.querySelector("a"), { metaKey: true });
    expect(event.defaultPrevented).toBe(false);
    expect(clicked).not.toHaveBeenCalled();
  });

  it("keeps direct stream navigation for unsupported, legacy, and handler-free attachments", () => {
    const cases = [
      { workspacePath: "references/project-files/file-1-brief.docx", onFileClick: mock((_path: string) => undefined) },
      { workspacePath: undefined, onFileClick: mock((_path: string) => undefined) },
      { workspacePath: "references/project-files/file-1-brief.pdf", onFileClick: undefined },
    ] as const;

    for (const [index, testCase] of cases.entries()) {
      const root = installDom();
      mountedRoot = createRoot(root);
      act(() =>
        mountedRoot?.render(
          <UserMessageContent
            text="review this file"
            skills={[]}
            attachments={[
              {
                type: "file",
                fileId: `file-${index}`,
                name: "brief",
                mimeType: null,
                ...(testCase.workspacePath ? { workspacePath: testCase.workspacePath } : {}),
              },
            ]}
            {...(testCase.onFileClick ? { onFileClick: testCase.onFileClick } : {})}
          />,
        ),
      );

      const link = root.querySelector("a");
      expect(link?.getAttribute("href")).toBe(`/api/files/file-${index}/stream`);
      const event = dispatchClick(link);
      expect(event.defaultPrevented).toBe(false);
      if (testCase.onFileClick) expect(testCase.onFileClick).not.toHaveBeenCalled();
      act(() => mountedRoot?.unmount());
      mountedRoot = null;
    }
  });

  it("shows a message another chat's agent delivered once, as its labeled note", () => {
    const text = "Hi from the talent chat: please summarize the brief.";
    const owner = { id: "user-1", email: "olivia@example.com", name: "Olivia", avatarUrl: null };
    const container = renderChat(
      [
        env(1, "message", {
          type: "message",
          role: "assistant",
          text,
          agentPost: { sourceTaskId: "chat-talent", sourceTitle: "New talent task", requestedBy: { name: "Olivia" } },
        }),
        {
          ...env(2, "message", {
            type: "message",
            role: "user",
            text,
            author: { id: owner.id, name: owner.name, avatarUrl: null },
            projectChatDeliveryDepth: 1,
          }),
          role: "user" as const,
        },
      ],
      owner,
    );

    const body = container.textContent ?? "";
    expect(body).toContain("New talent task");
    expect(body.split(text)).toHaveLength(2);
    expect(body).not.toContain("You");
  });

  it("passes AgentChatView file clicks through to uploaded attachments", () => {
    const clicked = mock((_path: string) => undefined);
    const container = renderChat(
      [
        env(1, "message", {
          type: "message",
          role: "user",
          text: "Review the upload",
          attachments: [
            {
              type: "file",
              fileId: "file-1",
              name: "Workshop.pdf",
              mimeType: "application/pdf",
              workspacePath: "references/project-files/file-1-Workshop.pdf",
            },
          ],
        }),
      ],
      null,
      "claude-sonnet-5",
      false,
      false,
      clicked,
    );

    const event = dispatchClick(container.querySelector("a"));
    expect(event.defaultPrevented).toBe(true);
    expect(clicked).toHaveBeenCalledWith("references/project-files/file-1-Workshop.pdf");
  });
});

function dispatchClick(
  element: Element | null,
  init: { button?: number; metaKey?: boolean; ctrlKey?: boolean; shiftKey?: boolean; altKey?: boolean } = {},
): Event {
  if (!element) throw new Error("missing click target");
  const event = new window.Event("click", { bubbles: true, cancelable: true });
  Object.defineProperties(event, {
    button: { value: init.button ?? 0 },
    metaKey: { value: init.metaKey ?? false },
    ctrlKey: { value: init.ctrlKey ?? false },
    shiftKey: { value: init.shiftKey ?? false },
    altKey: { value: init.altKey ?? false },
  });
  act(() => element.dispatchEvent(event));
  return event;
}

describe("AgentChatView activity groups", () => {
  it("keeps the running turn's pre-write assistant filename mention inert", () => {
    const root = installDom();
    root.innerHTML = "<code>design.md</code>";
    const node = renderSafeMarkdownNode(root.querySelector("code") as unknown as ChildNode, "early-design", {
      sessionId: "session-1",
      onFileClick: mock((_path: string) => undefined),
      messageSeq: 2,
      files: new Map([
        ["design.md", { path: "design.md", size: 20, mimeType: "text/markdown", deletedAt: null, seq: 3 }],
      ]),
      activeTurnStartSeq: 1,
      pendingFileOpen: null,
    });

    expect(renderToString(node)).toBe("<code>design.md</code>");
  });

  it("marks a post-write assistant filename as eligible for pending reconciliation", () => {
    const root = installDom();
    root.innerHTML = "<code>design.md</code>";
    const clicked = mock((_path: string, _options?: { waitForReady?: boolean }) => undefined);
    const node = renderSafeMarkdownNode(root.querySelector("code") as unknown as ChildNode, "final-design", {
      sessionId: "session-1",
      onFileClick: clicked,
      messageSeq: 4,
      files: new Map([
        ["design.md", { path: "design.md", size: 20, mimeType: "text/markdown", deletedAt: null, seq: 3 }],
      ]),
      activeTurnStartSeq: null,
      pendingFileOpen: null,
    });

    root.innerHTML = "";
    mountedRoot = createRoot(root);
    act(() => mountedRoot?.render(node));
    act(() => (root.querySelector("a") as HTMLElement).click());
    expect(clicked).toHaveBeenCalledWith("design.md", { waitForReady: true });
  });

  it("keeps a historical post-write link eligible after a later rewrite", () => {
    const root = installDom();
    root.innerHTML = "<code>design.md</code>";
    const clicked = mock((_path: string, _options?: { waitForReady?: boolean }) => undefined);
    const node = renderSafeMarkdownNode(root.querySelector("code") as unknown as ChildNode, "rewritten-design", {
      sessionId: "session-1",
      onFileClick: clicked,
      messageSeq: 4,
      files: new Map([
        ["design.md", { path: "design.md", size: 30, mimeType: "text/markdown", deletedAt: null, seq: 5 }],
      ]),
      firstFileWriteSeqs: new Map([["design.md", 3]]),
      activeTurnStartSeq: null,
      pendingFileOpen: null,
    });

    root.innerHTML = "";
    mountedRoot = createRoot(root);
    act(() => mountedRoot?.render(node));
    act(() => (root.querySelector("a") as HTMLElement).click());
    expect(clicked).toHaveBeenCalledWith("design.md", { waitForReady: true });
  });

  it("opens the current nested path after a file move and keeps the deleted path inert", () => {
    const root = installDom();
    const currentPath = "deck/slide-1.html";
    const oldPath = "file-system-awesomic-studio/slide-1.html";
    root.innerHTML = [
      `<a href="/vercel/sandbox/artifacts/projects/3d72c41b-5c04-4b74-ae01-2f541cc4e24d/${oldPath}">Old</a>`,
      `<a href="/vercel/sandbox/artifacts/projects/3d72c41b-5c04-4b74-ae01-2f541cc4e24d/${currentPath}">Current</a>`,
    ].join("");
    const clicked = mock((_path: string, _options?: { waitForReady?: boolean }) => undefined);
    const files = new Map([
      [oldPath, { path: oldPath, size: 0, mimeType: "text/html", deletedAt: "2026-08-04", seq: 4 }],
      [currentPath, { path: currentPath, size: 20, mimeType: "text/html", deletedAt: null, seq: 5 }],
    ]);
    const firstFileWriteSeqs = new Map([[currentPath, 5]]);
    const nodes = Array.from(root.querySelectorAll("a")).map((node, index) =>
      renderSafeMarkdownNode(node as unknown as ChildNode, `moved-${index}`, {
        sessionId: "session-1",
        onFileClick: clicked,
        messageSeq: 6,
        files,
        firstFileWriteSeqs,
        activeTurnStartSeq: null,
        pendingFileOpen: null,
      }),
    );

    root.innerHTML = "";
    mountedRoot = createRoot(root);
    act(() => mountedRoot?.render(nodes));
    expect(root.querySelectorAll("a")).toHaveLength(1);
    expect(root.querySelector("a")?.getAttribute("href")).toEndWith(
      "/api/agent/sessions/session-1/files/deck/slide-1.html",
    );
    act(() => (root.querySelector("a") as HTMLElement).click());
    expect(clicked).toHaveBeenCalledWith(currentPath, { waitForReady: true });
  });

  it("shows readable paths in assistant output, copies the raw text, and authorizes only workspace links", async () => {
    const writeText = mock(async (_text: string) => {});
    const clicked = mock((_path: string) => undefined);
    const absolute = "/vercel/sandbox/artifacts/projects/3d72c41b-5c04-4b74-ae01-2f541cc4e24d/deck/slide-1.html";
    const container = renderChat(
      [
        env(1, "file_write", {
          type: "file_write",
          path: "deck/slide-1.html",
          size: 20,
          mimeType: "text/html",
          deletedAt: null,
        }),
        env(2, "message", {
          type: "message",
          role: "assistant",
          text: `Open [${absolute}](${absolute}).\n/vercel/sandbox/artifacts/3d72c41b-5c04-4b74-ae01-2f541cc4e24d/.codex/session.jsonl\n[/etc/passwd](/etc/passwd)`,
        }),
      ],
      null,
      "claude-sonnet-5",
      false,
      false,
      clicked,
    );
    Object.defineProperty(globalThis.navigator, "clipboard", {
      value: { writeText },
      configurable: true,
    });

    // The display layer reads machine roots plainly; the link target and the copy stay raw.
    expect(container.textContent).toContain("Open ./deck/slide-1.html.");
    expect(container.textContent).toContain("./.codex/session.jsonl");
    expect(container.textContent).not.toContain("/vercel/");
    expect(container.textContent).toContain("/etc/passwd");
    expect(container.querySelector("a")?.getAttribute("href")).toEndWith(
      "/api/agent/sessions/session-1/files/deck/slide-1.html",
    );
    expect(container.querySelectorAll("a")).toHaveLength(1);
    act(() => (container.querySelector("a") as HTMLElement).click());
    expect(clicked).toHaveBeenCalledWith("deck/slide-1.html", { waitForReady: true });
    const copy = container.querySelector('button[aria-label="Copy response"]');
    await act(async () => (copy as HTMLButtonElement).click());
    expect(writeText.mock.calls[0]?.[0]).toBe(
      `Open [${absolute}](${absolute}).\n/vercel/sandbox/artifacts/3d72c41b-5c04-4b74-ae01-2f541cc4e24d/.codex/session.jsonl\n[/etc/passwd](/etc/passwd)`,
    );
  });

  it("renders previewable inline-code file paths as in-app links", () => {
    const root = installDom();
    root.innerHTML = "<code>videos/demo.mp4</code>";
    const clicked = mock((_path: string) => undefined);
    const node = renderSafeMarkdownNode(root.querySelector("code") as unknown as ChildNode, "code-path", {
      sessionId: "session-1",
      onFileClick: clicked,
    });

    const html = renderToString(node);
    expect(html).toContain("/api/agent/sessions/session-1/files/videos/demo.mp4");
    expect(html).toContain("<code>videos/demo.mp4</code>");
  });

  it("keeps a finished reply's file link clickable after the next message is sent", () => {
    const finishedTurn = [
      env(1, "message", { type: "message", role: "user", text: "Write the script" }),
      env(2, "message", { type: "message", role: "assistant", text: "Files: [script.md](script.md)." }),
      env(3, "lifecycle", { type: "lifecycle", status: "idle" }),
    ];
    const nextMessage = [
      { ...env(4, "message", { type: "message", role: "user", text: "Now critique it" }), role: "user" as const },
      env(5, "lifecycle", { type: "lifecycle", status: "queued" }),
    ];
    const root = renderChat(finishedTurn, null, undefined, false, false, () => undefined);
    const scriptHref = () =>
      Array.from(root.querySelectorAll("a"))
        .find((anchor) => anchor.textContent === "script.md")
        ?.getAttribute("href");
    expect(scriptHref()).toEndWith("/api/agent/sessions/session-1/files/script.md");

    act(() => useChatSessionStore.getState().appendEnvelopes(nextMessage));

    expect(scriptHref()).toEndWith("/api/agent/sessions/session-1/files/script.md");
  });

  it("shows Studio's continuation after an update as a note, not as the person's message", () => {
    const root = renderChat(
      [
        { ...env(1, "message", { type: "message", role: "user", text: "Build the page" }), role: "user" as const },
        {
          ...env(2, "message", {
            type: "message",
            role: "user",
            text: "Studio was updated and restarted while you were working.",
            continuation: "worker_restart",
          }),
          role: "user" as const,
        },
      ],
      null,
      undefined,
      false,
      false,
      () => undefined,
    );

    expect(root.textContent).toContain("Build the page");
    expect(root.querySelector('[data-testid="studio-continuation-note"]')?.textContent).toBe(
      "Studio continued your request after an update",
    );
    expect(root.textContent).not.toContain("Studio was updated and restarted");
  });

  it("keeps a file the running turn only promises inert until the turn settles", () => {
    const root = renderChat(
      [
        { ...env(1, "message", { type: "message", role: "user", text: "Write the script" }), role: "user" as const },
        env(2, "lifecycle", { type: "lifecycle", status: "running" }),
        env(3, "message", { type: "message", role: "assistant", text: "Next I will write [script.md](script.md)." }),
      ],
      null,
      undefined,
      false,
      false,
      () => undefined,
    );

    expect(Array.from(root.querySelectorAll("a")).some((anchor) => anchor.textContent === "script.md")).toBe(false);
    expect(root.textContent).toContain("Next I will write script.md.");
  });

  it("links file-and-line references to the underlying workspace file", () => {
    const root = installDom();
    root.innerHTML = "<code>index.html:442</code>";
    const clicked = mock((_path: string) => undefined);
    const node = renderSafeMarkdownNode(root.querySelector("code") as unknown as ChildNode, "code-line", {
      sessionId: "session-1",
      onFileClick: clicked,
    });

    root.innerHTML = "";
    mountedRoot = createRoot(root);
    act(() => mountedRoot?.render(node));
    const link = root.querySelector("a");
    expect(link?.getAttribute("href")).toEndWith("/api/agent/sessions/session-1/files/index.html");
    expect(link?.textContent).toBe("index.html:442");

    act(() => (link as HTMLElement).click());
    expect(clicked).toHaveBeenCalledWith("index.html");
  });

  it("keeps ordinary inline code non-clickable", () => {
    const root = installDom();
    root.innerHTML = "<code>bunx</code>";
    const node = renderSafeMarkdownNode(root.querySelector("code") as unknown as ChildNode, "code-token", {
      sessionId: "session-1",
      onFileClick: mock((_path: string) => undefined),
    });

    const html = renderToString(node);
    expect(html).toContain("<code>bunx</code>");
    expect(html).not.toContain("<a ");
  });

  it("opens an available absolute workspace folder href in Files", () => {
    const root = installDom();
    root.innerHTML = '<a href="/vercel/sandbox/artifacts/3d72c41b-5c04-4b74-ae01-2f541cc4e24d/test">test</a>';
    const opened = mock((_path: string) => undefined);
    const fileOpened = mock((_path: string) => undefined);
    const node = renderSafeMarkdownNode(root.querySelector("a") as unknown as ChildNode, "absolute-folder", {
      sessionId: "session-1",
      onFileClick: fileOpened,
      onFolderClick: opened,
      workspaceTargetKind: () => "folder",
      messageSeq: 4,
    });

    root.innerHTML = "";
    mountedRoot = createRoot(root);
    act(() => mountedRoot?.render(node));
    const button = root.querySelector("button");
    expect(button?.getAttribute("aria-label")).toBe("Open test/ in Files");

    act(() => (button as HTMLButtonElement).click());
    expect(opened).toHaveBeenCalledWith("test");
    expect(fileOpened).not.toHaveBeenCalled();
  });

  it("resolves a not-yet-known absolute workspace href in Files on tap", () => {
    const root = installDom();
    root.innerHTML =
      '<a href="/vercel/sandbox/artifacts/3d72c41b-5c04-4b74-ae01-2f541cc4e24d/tools/test">tools/test</a>';
    const filesOpened = mock((_path: string) => undefined);
    const node = renderSafeMarkdownNode(root.querySelector("a") as unknown as ChildNode, "pending-absolute-folder", {
      sessionId: "session-1",
      onFileClick: mock((_path: string) => undefined),
      onFolderClick: filesOpened,
      workspaceTargetKind: () => "pending",
      messageSeq: 4,
    });

    root.innerHTML = "";
    mountedRoot = createRoot(root);
    act(() => mountedRoot?.render(node));
    const button = root.querySelector("button");
    expect(button?.getAttribute("aria-label")).toBe("Open tools/test in Files");
    act(() => (button as HTMLButtonElement).click());
    expect(filesOpened).toHaveBeenCalledWith("tools/test");
  });

  it("opens an extensionless file the project lists in Files, not in the preview", () => {
    const root = installDom();
    root.innerHTML = '<a href="/vercel/sandbox/artifacts/3d72c41b-5c04-4b74-ae01-2f541cc4e24d/test">test</a>';
    const fileOpened = mock((_path: string, _options?: { waitForReady?: boolean }) => undefined);
    const filesOpened = mock((_path: string) => undefined);
    const node = renderSafeMarkdownNode(root.querySelector("a") as unknown as ChildNode, "extensionless-file", {
      sessionId: "session-1",
      onFileClick: fileOpened,
      onFolderClick: filesOpened,
      workspaceTargetKind: (path) => (path === "test" ? "file" : "missing"),
      messageSeq: 4,
      files: new Map([["test", { seq: 3, deletedAt: null }]]),
      firstFileWriteSeqs: new Map([["test", 3]]),
      activeTurnStartSeq: null,
      pendingFileOpen: null,
    });

    root.innerHTML = "";
    mountedRoot = createRoot(root);
    act(() => mountedRoot?.render(node));
    const link = root.querySelector("a");
    expect(link?.getAttribute("href")).toEndWith("/api/agent/sessions/session-1/files/test");

    act(() => (link as HTMLElement).click());
    expect(filesOpened).toHaveBeenCalledWith("test");
    expect(fileOpened).not.toHaveBeenCalled();
  });

  it("links an unlisted extensionless file this session wrote straight to its bytes", () => {
    const root = installDom();
    root.innerHTML = '<a href="/vercel/sandbox/artifacts/3d72c41b-5c04-4b74-ae01-2f541cc4e24d/test">test</a>';
    const fileOpened = mock((_path: string) => undefined);
    const filesOpened = mock((_path: string) => undefined);
    const node = renderSafeMarkdownNode(root.querySelector("a") as unknown as ChildNode, "unlisted-extensionless", {
      sessionId: "session-1",
      onFileClick: fileOpened,
      onFolderClick: filesOpened,
      workspaceTargetKind: () => "missing",
      messageSeq: 4,
      files: new Map([["test", { seq: 3, deletedAt: null }]]),
      firstFileWriteSeqs: new Map([["test", 3]]),
      activeTurnStartSeq: null,
      pendingFileOpen: null,
    });

    root.innerHTML = "";
    mountedRoot = createRoot(root);
    act(() => mountedRoot?.render(node));
    const link = root.querySelector("a");
    expect(link?.getAttribute("href")).toEndWith("/api/agent/sessions/session-1/files/test");
    expect(link?.getAttribute("target")).toBe("_blank");

    act(() => (link as HTMLElement).click());
    expect(fileOpened).not.toHaveBeenCalled();
    expect(filesOpened).not.toHaveBeenCalled();
  });

  it("opens a real folder whose name looks like a previewable file", () => {
    const root = installDom();
    const path = "slides/slide-01/index.html";
    root.innerHTML = `<a href="/vercel/sandbox/artifacts/3d72c41b-5c04-4b74-ae01-2f541cc4e24d/${path}">Slide</a>`;
    const fileOpened = mock((_path: string, _options?: { waitForReady?: boolean }) => undefined);
    const folderOpened = mock((_path: string) => undefined);
    const node = renderSafeMarkdownNode(root.querySelector("a") as unknown as ChildNode, "absolute-file", {
      sessionId: "session-1",
      onFileClick: fileOpened,
      onFolderClick: folderOpened,
      workspaceTargetKind: () => "folder",
      messageSeq: 4,
      files: new Map([[path, { seq: 3, deletedAt: null }]]),
      firstFileWriteSeqs: new Map([[path, 3]]),
      activeTurnStartSeq: null,
      pendingFileOpen: null,
    });

    root.innerHTML = "";
    mountedRoot = createRoot(root);
    act(() => mountedRoot?.render(node));
    const button = root.querySelector("button");
    expect(button?.getAttribute("aria-label")).toBe(`Open ${path}/ in Files`);

    act(() => button?.click());
    expect(folderOpened).toHaveBeenCalledWith(path);
    expect(fileOpened).not.toHaveBeenCalled();
  });

  it("renders an available trailing-slash folder target as a native button", () => {
    const root = installDom();
    root.innerHTML = "<code>AI Workshop/slides/</code>";
    const opened = mock((_path: string) => undefined);
    const node = renderSafeMarkdownNode(root.querySelector("code") as unknown as ChildNode, "folder-path", {
      sessionId: "session-1",
      onFileClick: undefined,
      onFolderClick: opened,
      workspaceTargetKind: () => "folder",
      messageSeq: 4,
    });

    root.innerHTML = "";
    mountedRoot = createRoot(root);
    act(() => mountedRoot?.render(node));
    const button = root.querySelector("button");
    expect(button?.getAttribute("type")).toBe("button");
    expect(button?.getAttribute("aria-label")).toBe("Open AI Workshop/slides/ in Files");

    act(() => (button as HTMLButtonElement).click());
    expect(opened).toHaveBeenCalledWith("AI Workshop/slides");
  });

  it("resolves a folder that is not known yet when it is tapped", () => {
    const root = installDom();
    root.innerHTML = "<code>AI Workshop/slides/</code>";
    const opened = mock((_path: string) => undefined);
    const node = renderSafeMarkdownNode(root.querySelector("code") as unknown as ChildNode, "pending-folder", {
      sessionId: "session-1",
      onFileClick: undefined,
      onFolderClick: opened,
      workspaceTargetKind: () => "pending",
      messageSeq: 4,
    });

    root.innerHTML = "";
    mountedRoot = createRoot(root);
    act(() => mountedRoot?.render(node));
    const button = root.querySelector("button");
    expect(button?.getAttribute("aria-label")).toBe("Open AI Workshop/slides in Files");
    act(() => (button as HTMLButtonElement).click());
    expect(opened).toHaveBeenCalledWith("AI Workshop/slides");
  });

  it("keeps modifier folder clicks and unavailable or non-assistant targets inert", () => {
    const root = installDom();
    root.innerHTML = "<code>AI Workshop/slides/</code>";
    const opened = mock((_path: string) => undefined);
    const code = root.querySelector("code") as unknown as ChildNode;
    const available = renderSafeMarkdownNode(code, "available-folder", {
      sessionId: "session-1",
      onFileClick: undefined,
      onFolderClick: opened,
      workspaceTargetKind: () => "folder",
      messageSeq: 4,
    });
    const unavailable = renderSafeMarkdownNode(code, "missing-folder", {
      sessionId: "session-1",
      onFileClick: undefined,
      onFolderClick: opened,
      workspaceTargetKind: () => "missing",
      messageSeq: 4,
    });
    const reasoning = renderSafeMarkdownNode(code, "reasoning-folder", {
      sessionId: "session-1",
      onFileClick: undefined,
      onFolderClick: opened,
      workspaceTargetKind: () => "folder",
    });

    root.innerHTML = "";
    mountedRoot = createRoot(root);
    act(() => mountedRoot?.render(available));
    const event = dispatchClick(root.querySelector("button"), { metaKey: true });
    expect(event.defaultPrevented).toBe(false);
    expect(opened).not.toHaveBeenCalled();

    expect(renderToString(unavailable)).toBe("<code>AI Workshop/slides/</code>");
    expect(renderToString(reasoning)).toBe("<code>AI Workshop/slides/</code>");
  });

  it("keeps streaming folder targets inert", () => {
    const root = installDom();
    root.innerHTML = "<code>AI Workshop/slides/</code>";
    const opened = mock((_path: string) => undefined);
    const node = renderSafeMarkdownNode(root.querySelector("code") as unknown as ChildNode, "streaming-folder", {
      sessionId: "session-1",
      onFileClick: undefined,
      onFolderClick: opened,
      workspaceTargetKind: () => "folder",
      messageSeq: null,
    });

    expect(renderToString(node)).toBe("<code>AI Workshop/slides/</code>");
    expect(opened).not.toHaveBeenCalled();
  });

  it("does not make fenced code-block paths clickable", () => {
    const root = installDom();
    root.innerHTML = "<pre><code>videos/demo.mp4</code></pre>";
    const node = renderSafeMarkdownNode(root.querySelector("code") as unknown as ChildNode, "code-block", {
      sessionId: "session-1",
      onFileClick: mock((_path: string) => undefined),
    });

    const html = renderToString(node);
    expect(html).toContain("videos/demo.mp4");
    expect(html).not.toContain("<a ");
  });

  it("does not create a nested anchor when inline code is already linked", () => {
    const root = installDom();
    root.innerHTML = '<a href="images/hero.png"><code>images/hero.png</code></a>';
    const node = renderSafeMarkdownNode(root.querySelector("a") as unknown as ChildNode, "linked-code", {
      sessionId: "session-1",
      onFileClick: mock((_path: string) => undefined),
      messageSeq: 4,
      files: new Map(),
      activeTurnStartSeq: null,
      pendingFileOpen: null,
    });

    const html = renderToString(node);
    expect(html.match(/<a\b/g)).toHaveLength(1);
    expect(html).toContain("<code>images/hero.png</code>");
  });

  it("shows bounded deduplicated imagegen-owned paths below an assistant response", () => {
    const paths = [
      "`images/hero.png`",
      "`images/./hero.png`",
      "[same](images//hero.png)",
      "`images/card.png`",
      "`images/third.png`",
      "`images/fourth.png`",
      "`images/fifth.png`",
      "`references/source.png`",
      "",
      "```text",
      "images/fenced.png",
      "```",
    ].join(" ");
    const container = renderChat([
      env(1, "file_write", {
        type: "file_write",
        path: "images/hero.png",
        size: 10,
        mimeType: "image/png",
        deletedAt: null,
      }),
      env(2, "file_write", {
        type: "file_write",
        path: "images/card.png",
        size: 10,
        mimeType: "image/png",
        deletedAt: null,
      }),
      env(3, "file_write", {
        type: "file_write",
        path: "images/third.png",
        size: 10,
        mimeType: "image/png",
        deletedAt: null,
      }),
      env(4, "file_write", {
        type: "file_write",
        path: "images/fourth.png",
        size: 10,
        mimeType: "image/png",
        deletedAt: null,
      }),
      env(5, "file_write", {
        type: "file_write",
        path: "images/fifth.png",
        size: 10,
        mimeType: "image/png",
        deletedAt: null,
      }),
      env(6, "message", { type: "message", role: "assistant", text: paths }),
    ]);

    expect(container.querySelectorAll('button[aria-label="Open hero.png full screen"] img')).toHaveLength(1);
    expect(container.querySelectorAll('button[aria-label$=" full screen"] img')).toHaveLength(4);
    expect(container.querySelector('button[aria-label="Open fifth.png full screen"]')).toBeNull();
    expect(container.querySelector('button[aria-label="Open source.png full screen"]')).toBeNull();
    expect(container.querySelector('button[aria-label="Open fenced.png full screen"]')).toBeNull();
  });

  it("keeps pre-write and missing generated-image mentions card-free", () => {
    const container = renderChat([
      env(1, "message", {
        type: "message",
        role: "assistant",
        text: "`images/future.png` and `images/missing.png`",
      }),
      env(2, "file_write", {
        type: "file_write",
        path: "images/future.png",
        size: 10,
        mimeType: "image/png",
        deletedAt: null,
      }),
    ]);

    expect(container.querySelector('button[aria-label="Open future.png full screen"]')).toBeNull();
    expect(container.querySelector('button[aria-label="Open missing.png full screen"]')).toBeNull();
  });

  it("shows a later-turn custom image path only when this session produced it", () => {
    const container = renderChat(
      [
        env(1, "tool_use", {
          type: "tool_use",
          toolName: "mcp__imagegen__generate_image",
          toolUseId: "generate-hero",
          input: {},
        }),
        env(
          2,
          "tool_result",
          {
            type: "tool_result",
            toolUseId: "generate-hero",
            output: [{ type: "text", text: JSON.stringify({ url: "src/assets/hero.png", image_id: "hero" }) }],
            isError: false,
          },
          "env-1",
        ),
        env(3, "message", { type: "message", role: "assistant", text: "Generated the hero image." }),
        env(4, "message", { type: "message", role: "user", text: "Where is it?" }),
        env(5, "file_write", {
          type: "file_write",
          path: "src/assets/hero.png",
          size: 20,
          mimeType: "image/png",
          deletedAt: null,
        }),
        env(6, "message", { type: "message", role: "assistant", text: "Use `src/assets/hero.png`." }),
        env(7, "lifecycle", { type: "lifecycle", status: "idle" }),
      ],
      null,
      "claude-sonnet-5",
      false,
      false,
      mock((_path: string) => undefined),
    );

    expect(
      container.querySelector('button[aria-label="Open hero.png full screen"] img')?.getAttribute("src"),
    ).toContain("/api/agent/sessions/session-1/files/src/assets/hero.png");
  });

  it("dedupes a custom path-only preview against its richer imagegen card", () => {
    const container = renderChat(
      [
        env(1, "tool_use", {
          type: "tool_use",
          toolName: "mcp__imagegen__generate_image",
          toolUseId: "generate-hero",
          input: {},
        }),
        env(
          2,
          "tool_result",
          {
            type: "tool_result",
            toolUseId: "generate-hero",
            output: [{ type: "text", text: JSON.stringify({ url: "src/assets/hero.png", image_id: "hero" }) }],
            isError: false,
          },
          "env-1",
        ),
        env(3, "file_write", {
          type: "file_write",
          path: "src/assets/hero.png",
          size: 20,
          mimeType: "image/png",
          deletedAt: null,
        }),
        env(4, "message", { type: "message", role: "assistant", text: "Use `src/assets/hero.png`." }),
        env(5, "lifecycle", { type: "lifecycle", status: "idle" }),
      ],
      null,
      "claude-sonnet-5",
      false,
      false,
      mock((_path: string) => undefined),
    );

    expect(container.querySelector('a[aria-label="Open generated image in a new tab"] img')).toBeNull();
    expect(container.querySelector('button[aria-label="Open hero.png full screen"] img')).toBeNull();
  });

  it("keeps arbitrary non-default image prose link-only", () => {
    const container = renderChat(
      [
        env(1, "file_write", {
          type: "file_write",
          path: "src/assets/not-produced.png",
          size: 20,
          mimeType: "image/png",
          deletedAt: null,
        }),
        env(2, "message", { type: "message", role: "assistant", text: "Try `src/assets/not-produced.png`." }),
        env(3, "lifecycle", { type: "lifecycle", status: "idle" }),
      ],
      null,
      "claude-sonnet-5",
      false,
      false,
      mock((_path: string) => undefined),
    );

    expect(container.querySelector('button[aria-label="Open not-produced.png full screen"] img')).toBeNull();
  });

  it("folds Studio Plan MCP events into one Agent plan card without raw tool cards", () => {
    const container = renderChat([
      env(0, "lifecycle", { type: "lifecycle", status: "running" }),
      env(1, "message", { type: "message", role: "user", text: "Build a provider plan" }),
      env(2, "tool_use", {
        type: "tool_use",
        toolName: "mcp__studio_plan__plan_create",
        toolUseId: "plan-create-1",
        input: { subject: "Inspect runtime wiring", activeForm: "Inspecting runtime wiring" },
      }),
      env(
        3,
        "tool_result",
        {
          type: "tool_result",
          toolUseId: "plan-create-1",
          output: JSON.stringify({
            task_id: "1",
            subject: "Inspect runtime wiring",
            active_form: "Inspecting runtime wiring",
            status: "pending",
          }),
          isError: false,
        },
        "env-2",
      ),
      env(4, "tool_use", {
        type: "tool_use",
        toolName: "mcp__studio_plan__plan_update",
        toolUseId: "plan-update-1",
        input: { taskId: "1", status: "completed" },
      }),
      env(
        5,
        "tool_result",
        {
          type: "tool_result",
          toolUseId: "plan-update-1",
          output: JSON.stringify({ task_id: "1", status: "completed" }),
          isError: false,
        },
        "env-4",
      ),
    ]);

    expect(container.querySelectorAll('[aria-label="Agent plan"]')).toHaveLength(1);
    expect(container.textContent).toContain("1/1");
    expect(container.textContent).toContain("Inspect runtime wiring");
    expect(container.textContent).not.toContain("mcp__studio_plan__plan_create");
    expect(container.textContent).not.toContain("plan-create-1");
  });

  it("keeps the active plan attached to the live transcript tail", async () => {
    const container = renderChat([
      env(1, "message", { type: "message", role: "user", text: "Build it" }),
      env(2, "tool_use", {
        type: "tool_use",
        toolName: "mcp__studio_plan__plan_create",
        toolUseId: "plan-create-1",
        input: { subject: "Inspect runtime wiring", activeForm: "Inspecting runtime wiring" },
      }),
      env(
        3,
        "tool_result",
        {
          type: "tool_result",
          toolUseId: "plan-create-1",
          output: JSON.stringify({
            task_id: "1",
            subject: "Inspect runtime wiring",
            active_form: "Inspecting runtime wiring",
            status: "in_progress",
          }),
          isError: false,
        },
        "env-2",
      ),
      env(4, "message", { type: "message", role: "assistant", text: "The source is ready." }),
      env(5, "tool_use", { type: "tool_use", toolName: "Read", toolUseId: "tool-1", input: {} }),
      env(6, "tool_result", { type: "tool_result", toolUseId: "tool-1", output: "ok", isError: false }, "env-5"),
      env(7, "tool_use", { type: "tool_use", toolName: "Grep", toolUseId: "tool-2", input: {} }),
      env(8, "tool_result", { type: "tool_result", toolUseId: "tool-2", output: "ok", isError: false }, "env-7"),
      env(9, "thinking", { type: "thinking", text: "Validating the result" }),
      env(10, "lifecycle", { type: "lifecycle", status: "running" }),
    ]);

    act(() => {
      useChatSessionStore.getState().appendMessageDelta({
        type: "message.delta",
        sessionId: "session-1",
        messageId: "provider-message-1",
        textDelta: "Finishing the live run",
      });
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 5));
    });

    const workDetailsTrigger = Array.from(container.querySelectorAll("button")).find((button) =>
      button.textContent?.includes("Behind the scenes"),
    );
    expect(container.querySelectorAll('[aria-label="Agent plan"]')).toHaveLength(1);
    const activePlan = container.querySelector('[aria-label="Agent plan"]') as HTMLElement;
    const liveTranscript = container.querySelector('[role="log"] > div');
    const streamingMessage = container.querySelector("[data-streaming-message-id='provider-message-1']");
    expect(activePlan.parentElement).toBe(liveTranscript?.lastElementChild);
    expect(streamingMessage?.nextElementSibling).toBe(activePlan.parentElement);
    expect(container.textContent).not.toContain("mcp__studio_plan__plan_create");
    expect(container.textContent).toContain("The source is ready.");
    expect(container.textContent).toContain("Finishing the live run");

    expect(workDetailsTrigger?.getAttribute("aria-expanded")).toBe("false");
    act(() => (workDetailsTrigger as HTMLButtonElement).click());

    expect(workDetailsTrigger?.getAttribute("aria-expanded")).toBe("true");
    expect(container.querySelectorAll('[aria-label="Agent plan"]')).toHaveLength(1);
    expect(container.textContent).toContain("Inspecting runtime wiring");
    expect(container.textContent).not.toContain("mcp__studio_plan__plan_create");
    expect(
      Array.from(container.querySelectorAll("button")).some((button) => button.textContent?.includes("Read")),
    ).toBe(true);

    act(() => {
      useChatSessionStore.getState().appendEnvelope(env(11, "lifecycle", { type: "lifecycle", status: "idle" }));
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    expect(container.querySelectorAll('[aria-label="Agent plan"]')).toHaveLength(1);
    expect(container.textContent).toContain("Inspecting runtime wiring");
    const terminalPlanTrigger = Array.from(container.querySelectorAll("button")).find((button) =>
      button.textContent?.includes("Behind the scenes"),
    );
    // The turn completing keeps the details the user opened.
    expect(terminalPlanTrigger?.getAttribute("aria-expanded")).toBe("true");
    act(() => (terminalPlanTrigger as HTMLButtonElement).click());
    expect(terminalPlanTrigger?.getAttribute("aria-expanded")).toBe("false");
    expect(container.querySelectorAll('[aria-label="Agent plan"]')).toHaveLength(1);
    expect(container.textContent).not.toContain("mcp__studio_plan__plan_create");
  });

  it("keeps a completed plan with the previous turn after a new prompt", () => {
    const container = renderChat([
      env(1, "message", { type: "message", role: "user", text: "Build a landing page" }),
      env(2, "tool_use", {
        type: "tool_use",
        toolName: "mcp__studio_plan__plan_create",
        toolUseId: "plan-create-1",
        input: { subject: "Draft hero", activeForm: "Drafting hero" },
      }),
      env(
        3,
        "tool_result",
        {
          type: "tool_result",
          toolUseId: "plan-create-1",
          output: JSON.stringify({
            task_id: "1",
            subject: "Draft hero",
            active_form: "Drafting hero",
            status: "completed",
          }),
          isError: false,
        },
        "env-2",
      ),
      env(4, "message", { type: "message", role: "assistant", text: "Landing page is ready." }),
      env(5, "lifecycle", { type: "lifecycle", status: "idle" }),
      env(6, "message", { type: "message", role: "user", text: "Make another one" }),
      env(7, "lifecycle", { type: "lifecycle", status: "running" }),
    ]);

    expect(container.textContent).toContain("Make another one");
    expect(container.querySelectorAll('[aria-label="Agent plan"]')).toHaveLength(1);
    expect(container.textContent).toContain("Draft hero");
    expect(container.textContent).not.toContain("mcp__studio_plan__plan_create");

    const liveTranscript = container.querySelector('[role="log"] > div');
    expect(liveTranscript?.lastElementChild?.querySelector('[aria-label="Agent plan"]')).toBeNull();
    const beforeExpand = container.textContent ?? "";
    expect(beforeExpand.indexOf("Draft hero")).toBeLessThan(beforeExpand.indexOf("Make another one"));

    const historicalTrigger = Array.from(container.querySelectorAll("button")).find((button) =>
      button.textContent?.includes("Behind the scenes"),
    );
    expect(historicalTrigger).toBeTruthy();
    expect(historicalTrigger?.getAttribute("aria-expanded")).toBe("false");
    act(() => (historicalTrigger as HTMLButtonElement).click());

    expect(container.querySelectorAll('[aria-label="Agent plan"]')).toHaveLength(1);
    expect(container.textContent).toContain("Draft hero");
    expect(container.textContent).not.toContain("mcp__studio_plan__plan_create");
    expect(liveTranscript?.lastElementChild?.querySelector('[aria-label="Agent plan"]')).toBeNull();
  });

  it("keeps a completed 2/2 plan visible on turn 1 when turn 2 starts without a plan", () => {
    const container = renderChat([
      env(1, "message", { type: "message", role: "user", text: "Create two checkpoints" }),
      env(2, "tool_use", {
        type: "tool_use",
        toolName: "mcp__studio_plan__plan_create",
        toolUseId: "plan-create-1",
        input: { subject: "First checkpoint", activeForm: "Creating first checkpoint" },
      }),
      env(
        3,
        "tool_result",
        {
          type: "tool_result",
          toolUseId: "plan-create-1",
          output: JSON.stringify({
            task_id: "1",
            subject: "First checkpoint",
            active_form: "Creating first checkpoint",
            status: "pending",
          }),
          isError: false,
        },
        "env-2",
      ),
      env(4, "tool_use", {
        type: "tool_use",
        toolName: "mcp__studio_plan__plan_create",
        toolUseId: "plan-create-2",
        input: { subject: "Second checkpoint", activeForm: "Creating second checkpoint" },
      }),
      env(
        5,
        "tool_result",
        {
          type: "tool_result",
          toolUseId: "plan-create-2",
          output: JSON.stringify({
            task_id: "2",
            subject: "Second checkpoint",
            active_form: "Creating second checkpoint",
            status: "pending",
          }),
          isError: false,
        },
        "env-4",
      ),
      env(6, "tool_use", {
        type: "tool_use",
        toolName: "mcp__studio_plan__plan_update",
        toolUseId: "plan-update-1",
        input: { taskId: "1", status: "completed" },
      }),
      env(
        7,
        "tool_result",
        {
          type: "tool_result",
          toolUseId: "plan-update-1",
          output: JSON.stringify({ task_id: "1", status: "completed" }),
          isError: false,
        },
        "env-6",
      ),
      env(8, "tool_use", {
        type: "tool_use",
        toolName: "mcp__studio_plan__plan_update",
        toolUseId: "plan-update-2",
        input: { taskId: "2", status: "completed" },
      }),
      env(
        9,
        "tool_result",
        {
          type: "tool_result",
          toolUseId: "plan-update-2",
          output: JSON.stringify({ task_id: "2", status: "completed" }),
          isError: false,
        },
        "env-8",
      ),
      env(10, "message", { type: "message", role: "assistant", text: "Both are complete." }),
      env(11, "lifecycle", { type: "lifecycle", status: "idle" }),
      env(12, "message", { type: "message", role: "user", text: "Second turn complete." }),
      env(13, "lifecycle", { type: "lifecycle", status: "running" }),
    ]);

    const plans = container.querySelectorAll('[aria-label="Agent plan"]');
    expect(plans).toHaveLength(1);
    expect(plans[0]?.textContent).toContain("2/2");
    expect(plans[0]?.textContent).toContain("First checkpoint");
    expect(plans[0]?.textContent).toContain("Second checkpoint");
    const liveTranscript = container.querySelector('[role="log"] > div');
    expect(liveTranscript?.lastElementChild?.querySelector('[aria-label="Agent plan"]')).toBeNull();
    const visible = container.textContent ?? "";
    expect(visible.indexOf("2/2")).toBeLessThan(visible.indexOf("Second turn complete."));
    const historicalTrigger = Array.from(container.querySelectorAll("button")).find((button) =>
      button.textContent?.includes("Behind the scenes"),
    );
    expect(historicalTrigger?.getAttribute("aria-expanded")).toBe("false");
    act(() => (historicalTrigger as HTMLButtonElement).click());
    expect(container.querySelectorAll('[aria-label="Agent plan"]')).toHaveLength(1);
  });

  it("keeps each turn's Studio Plan on its own turn and only the live turn at the tail", () => {
    const container = renderChat([
      env(1, "message", { type: "message", role: "user", text: "Build a landing page" }),
      env(2, "tool_use", {
        type: "tool_use",
        toolName: "mcp__studio_plan__plan_create",
        toolUseId: "plan-create-1",
        input: { subject: "Draft hero", activeForm: "Drafting hero" },
      }),
      env(
        3,
        "tool_result",
        {
          type: "tool_result",
          toolUseId: "plan-create-1",
          output: JSON.stringify({
            task_id: "1",
            subject: "Draft hero",
            active_form: "Drafting hero",
            status: "completed",
          }),
          isError: false,
        },
        "env-2",
      ),
      env(4, "message", { type: "message", role: "assistant", text: "Landing page is ready." }),
      env(5, "lifecycle", { type: "lifecycle", status: "idle" }),
      env(6, "message", { type: "message", role: "user", text: "Make another one" }),
      env(7, "tool_use", {
        type: "tool_use",
        toolName: "mcp__studio_plan__plan_create",
        toolUseId: "plan-create-2",
        input: { subject: "Draft footer", activeForm: "Drafting footer" },
      }),
      env(
        8,
        "tool_result",
        {
          type: "tool_result",
          toolUseId: "plan-create-2",
          output: JSON.stringify({
            task_id: "1",
            subject: "Draft footer",
            active_form: "Drafting footer",
            status: "in_progress",
          }),
          isError: false,
        },
        "env-7",
      ),
      env(9, "lifecycle", { type: "lifecycle", status: "running" }),
    ]);

    const visiblePlans = container.querySelectorAll('[aria-label="Agent plan"]');
    expect(visiblePlans).toHaveLength(2);
    expect(visiblePlans[0]?.textContent).toContain("Draft hero");
    expect(visiblePlans[1]?.textContent).toContain("Drafting footer");
    const beforeExpand = container.textContent ?? "";
    expect(beforeExpand.indexOf("Draft hero")).toBeLessThan(beforeExpand.indexOf("Make another one"));
    expect(beforeExpand.indexOf("Make another one")).toBeLessThan(beforeExpand.indexOf("Drafting footer"));
    const liveTranscript = container.querySelector('[role="log"] > div');
    expect(liveTranscript?.lastElementChild?.querySelector('[aria-label="Agent plan"]')?.textContent).toContain(
      "Drafting footer",
    );
    expect(container.textContent).not.toContain("mcp__studio_plan__plan_create");

    const historicalTrigger = Array.from(container.querySelectorAll("button")).find((button) =>
      button.textContent?.includes("Behind the scenes"),
    );
    expect(historicalTrigger).toBeTruthy();
    expect(historicalTrigger?.getAttribute("aria-expanded")).toBe("false");
    act(() => (historicalTrigger as HTMLButtonElement).click());

    const allPlans = container.querySelectorAll('[aria-label="Agent plan"]');
    expect(allPlans).toHaveLength(2);
    expect(container.textContent).not.toContain("mcp__studio_plan__plan_create");
  });

  it("partitions a legacy TodoWrite plan by turn the same way", () => {
    const container = renderChat([
      env(1, "message", { type: "message", role: "user", text: "Build a landing page" }),
      env(2, "tool_use", {
        type: "tool_use",
        toolName: "TodoWrite",
        toolUseId: "todo-1",
        input: {
          todos: [{ content: "Draft hero", status: "completed", activeForm: "Drafting hero" }],
        },
      }),
      env(3, "tool_result", { type: "tool_result", toolUseId: "todo-1", output: "ok", isError: false }, "env-2"),
      env(4, "message", { type: "message", role: "assistant", text: "Landing page is ready." }),
      env(5, "lifecycle", { type: "lifecycle", status: "idle" }),
      env(6, "message", { type: "message", role: "user", text: "Make another one" }),
      env(7, "lifecycle", { type: "lifecycle", status: "running" }),
    ]);

    expect(container.querySelectorAll('[aria-label="Agent plan"]')).toHaveLength(1);
    expect(container.textContent).toContain("Draft hero");
    const liveTranscript = container.querySelector('[role="log"] > div');
    expect(liveTranscript?.lastElementChild?.querySelector('[aria-label="Agent plan"]')).toBeNull();
    const historicalTrigger = Array.from(container.querySelectorAll("button")).find((button) =>
      button.textContent?.includes("Behind the scenes"),
    );
    expect(historicalTrigger?.getAttribute("aria-expanded")).toBe("false");
    act(() => (historicalTrigger as HTMLButtonElement).click());
    expect(container.querySelectorAll('[aria-label="Agent plan"]')).toHaveLength(1);
    expect(container.textContent).not.toContain("TodoWrite");
  });

  it("copies a user-sent prompt from the prompt copy button", async () => {
    const writeText = mock(async (_text: string) => {});
    const container = renderChat([
      env(1, "message", {
        type: "message",
        role: "user",
        text: "Draft a 5-slide Cerebras presentation",
      }),
    ]);

    Object.defineProperty(globalThis.navigator, "clipboard", {
      value: { writeText },
      configurable: true,
    });

    const button = container.querySelector('button[aria-label="Copy prompt"]');
    expect(button).toBeInstanceOf(HTMLButtonElement);

    await act(async () => {
      (button as HTMLButtonElement).click();
    });

    expect(writeText).toHaveBeenCalledTimes(1);
    expect(writeText.mock.calls[0]).toEqual(["Draft a 5-slide Cerebras presentation"]);
    expect((button as HTMLButtonElement).getAttribute("aria-label")).toBe("Prompt copied");
  });

  it("exposes stable checkpoint anchors only on user message rows", () => {
    const container = renderChat([
      env(1, "message", { type: "message", role: "user", text: "First prompt" }),
      env(2, "message", { type: "message", role: "assistant", text: "First response" }),
      env(3, "message", { type: "message", role: "user", text: "Second prompt" }),
    ]);

    const anchors = container.querySelectorAll("[data-chat-checkpoint-id]");
    expect(anchors).toHaveLength(2);
    expect(anchors[0]?.getAttribute("data-chat-checkpoint-id")).toBe("env-1");
    expect(anchors[1]?.getAttribute("data-chat-checkpoint-id")).toBe("env-3");
    expect(anchors[0]?.textContent).toContain("First prompt");
    expect(anchors[0]?.textContent).not.toContain("First response");
  });

  it("resets the chat to a selected message and removes later transcript rows", async () => {
    const originalFetch = globalThis.fetch;
    const container = renderChat([
      env(1, "message", { type: "message", role: "user", text: "Keep this" }),
      env(2, "message", { type: "message", role: "assistant", text: "Remove this response" }),
      env(3, "message", { type: "message", role: "user", text: "Remove this follow-up" }),
    ]);
    globalThis.fetch = mock((url: string, init?: RequestInit) => {
      expect(url).toContain("/agent/sessions/session-1/messages/env-1/reset");
      expect(init?.method).toBe("POST");
      return Promise.resolve({
        ok: true,
        status: 200,
        json: () =>
          Promise.resolve({
            session_id: "session-1",
            reset_to_message_id: "env-1",
            status: "idle",
            envelopes: [
              {
                id: "env-1",
                session_id: "session-1",
                seq: 1,
                role: "user",
                message_type: "message",
                parent_id: null,
                subagent_id: null,
                created_at: "2026-05-28T12:00:01.000Z",
                content: { type: "message", role: "user", text: "Keep this" },
              },
            ],
          }),
      } as unknown as Response);
    }) as unknown as typeof fetch;

    const resetButton = container.querySelector('button[aria-label="Reset chat to this message"]');
    expect(resetButton).toBeInstanceOf(HTMLButtonElement);

    // Opening the destructive confirm dialog must NOT fire the request on its own.
    await act(async () => {
      (resetButton as HTMLButtonElement).click();
    });
    expect(globalThis.fetch).not.toHaveBeenCalled();

    const confirmAction = container.querySelector('[data-testid="confirm-action"]');
    expect(confirmAction).toBeInstanceOf(HTMLButtonElement);

    await act(async () => {
      (confirmAction as HTMLButtonElement).click();
    });

    expect(globalThis.fetch).toHaveBeenCalledTimes(1);
    expect(container.textContent).toContain("Keep this");
    expect(container.textContent).not.toContain("Remove this response");
    expect(container.textContent).not.toContain("Remove this follow-up");
    expect(useChatSessionStore.getState().envelopes.map((envelope) => envelope.id)).toEqual(["env-1"]);
    globalThis.fetch = originalFetch;
  });

  it("disables the reset button while the session is in flight", async () => {
    const container = renderChat([
      env(1, "message", { type: "message", role: "user", text: "Working on it" }),
      env(2, "lifecycle", { type: "lifecycle", status: "running" }),
    ]);

    const resetButton = container.querySelector(
      'button[aria-label="Reset chat to this message"]',
    ) as HTMLButtonElement | null;
    expect(resetButton).toBeInstanceOf(HTMLButtonElement);
    expect(resetButton?.disabled).toBe(true);
  });

  it("keeps live questions and reset controls read-only for a task viewer", () => {
    const container = renderChat(
      [
        env(1, "message", { type: "message", role: "user", text: "Continue here" }),
        env(2, "agent_question", {
          type: "agent_question",
          questionId: "question-1",
          header: "Direction",
          question: "Which direction?",
          options: [],
          multiSelect: false,
          allowFreeText: false,
          status: "pending",
        }),
      ],
      null,
      "gpt-5.5",
      false,
      false,
      undefined,
      undefined,
      false,
      { canEditTask: false },
    );

    expect(container.textContent).toContain("View only");
    expect(
      Array.from(container.querySelectorAll<HTMLButtonElement>("button")).find(
        (button) => button.textContent === "Submit",
      )?.disabled,
    ).toBe(true);
    expect(container.querySelector('button[aria-label="Reset chat to this message"]')).toBeNull();
  });

  it.each([
    ["desktop", false],
    ["phone", true],
  ])("pins an open question as the last transcript row on %s", (_layout, testMobileViewport) => {
    const laterWrites = Array.from({ length: 30 }, (_, index) =>
      env(index + 3, "file_write", {
        type: "file_write",
        path: `plan/step-${index}.md`,
        size: 20,
        mimeType: "text/markdown",
        deletedAt: null,
      }),
    );
    const container = renderChat(
      [
        env(1, "message", { type: "message", role: "user", text: "Plan the build" }),
        env(2, "agent_question", {
          type: "agent_question",
          questionId: "question-1",
          header: "Approval",
          question: "The plan is ready to build.",
          options: [],
          multiSelect: false,
          allowFreeText: true,
          status: "pending",
        }),
        ...laterWrites,
        env(33, "message", { type: "message", role: "assistant", text: "Pick an option on the approval question." }),
        env(34, "lifecycle", { type: "lifecycle", status: "awaiting_user" }),
      ],
      null,
      "gpt-5.5",
      false,
      false,
      undefined,
      undefined,
      false,
      { testMobileViewport },
    );

    const submits = Array.from(container.querySelectorAll<HTMLButtonElement>("button")).filter(
      (button) => button.textContent === "Submit",
    );
    expect(submits).toHaveLength(1);
    const transcript = container.querySelector('[role="log"] > div');
    expect(transcript?.lastElementChild?.textContent).toContain("The plan is ready to build.");
    expect(container.textContent?.indexOf("Pick an option on the approval question.")).toBeLessThan(
      container.textContent?.indexOf("The plan is ready to build.") ?? -1,
    );
  });

  it("renders side avatars and copies an assistant response", async () => {
    const writeText = mock(async (_text: string) => {});
    const container = renderChat(
      [
        env(1, "message", {
          type: "message",
          role: "user",
          text: "Draft a 5-slide Cerebras presentation",
        }),
        env(2, "message", {
          type: "message",
          role: "assistant",
          text: "Here is a tight five-slide outline.",
        }),
      ],
      { id: "viewer-1", email: "copy@example.com", name: "Copy Smoke", avatarUrl: null },
    );

    Object.defineProperty(globalThis.navigator, "clipboard", {
      value: { writeText },
      configurable: true,
    });

    expect(container.querySelector('[aria-label="Your avatar"]')).toBeTruthy();
    expect(container.querySelector('[aria-label="Sonnet 5 assistant avatar"]')).toBeTruthy();
    expect(container.textContent).toContain("Sonnet 5");
    expect(container.textContent).toContain("CS");

    const responseButton = container.querySelector('button[aria-label="Copy response"]');
    expect(responseButton).toBeInstanceOf(HTMLButtonElement);

    await act(async () => {
      (responseButton as HTMLButtonElement).click();
    });

    expect(writeText).toHaveBeenCalledTimes(1);
    expect(writeText.mock.calls[0]).toEqual(["Here is a tight five-slide outline."]);
    expect((responseButton as HTMLButtonElement).getAttribute("aria-label")).toBe("Response copied");
  });

  it("renders the authored user avatar instead of the current viewer for another user's chat", () => {
    const container = renderChat(
      [
        env(1, "message", {
          type: "message",
          role: "user",
          text: "Build the checklist",
          author: {
            id: "author-1",
            email: "riley@example.test",
            name: "Riley Smith",
            avatarUrl: "/api/users/author-1/avatar?v=1",
          },
        }),
      ],
      { id: "viewer-1", email: "viewer@example.test", name: "Viewer Person", avatarUrl: null },
    );

    const avatar = container.querySelector('[aria-label="Riley Smith avatar"]');
    expect(container.textContent).toContain("Riley Smith");
    expect(container.textContent).toContain("RS");
    expect(container.textContent).not.toContain("VP");
    expect(avatar?.getAttribute("title")).toBe("Riley Smith");
  });

  it("renders the selected model provider logo as the assistant avatar", () => {
    const container = renderChat(
      [
        env(1, "message", {
          type: "message",
          role: "assistant",
          text: "Ready.",
        }),
      ],
      null,
      "gpt-5.3-codex",
    );

    const avatar = container.querySelector('[aria-label="Codex Spark 5.3 assistant avatar"]');
    const image = avatar?.querySelector("img");

    expect(avatar).toBeTruthy();
    expect(logoFile(image?.getAttribute("src"))).toBe("codex.svg");
    expect(container.textContent).toContain("Codex Spark 5.3");
    expect(container.querySelector('[aria-label="Assistant avatar"]')).toBeFalsy();
  });

  it("renders the OpenCode brand logo as the GLM assistant avatar", () => {
    const container = renderChat(
      [
        env(1, "message", {
          type: "message",
          role: "assistant",
          text: "Ready.",
        }),
      ],
      null,
      "z-ai/glm-5.2",
    );

    const avatar = container.querySelector('[aria-label="GLM 5.2 assistant avatar"]');
    const image = avatar?.querySelector("img");

    expect(avatar).toBeTruthy();
    expect(logoFile(image?.getAttribute("src"))).toBe("opencode.svg");
  });

  it("uses the assistant message model over the currently selected model", () => {
    const container = renderChat(
      [
        env(1, "message", {
          type: "message",
          role: "assistant",
          text: "I was generated by Claude.",
          model: "claude-opus-4-7",
        }),
      ],
      null,
      "gpt-5.3-codex",
    );

    const avatar = container.querySelector('[aria-label="Opus 4.7 assistant avatar"]');
    const image = avatar?.querySelector("img");

    expect(avatar).toBeTruthy();
    expect(logoFile(image?.getAttribute("src"))).toBe("claude-code.svg");
    expect(container.textContent).toContain("Opus 4.7");
    expect(container.querySelector('[aria-label="Codex Spark 5.3 assistant avatar"]')).toBeFalsy();
    expect(container.querySelector('[data-chat-reading-anchor-id="message:env-1"]')).toBeTruthy();
  });

  it("labels a Cursor-routed reply with the Cursor model that actually ran", () => {
    const container = renderChat(
      [
        env(1, "message", {
          type: "message",
          role: "assistant",
          text: "Built with GPT-5.6 Sol.",
          model: "cursor/gpt-5.6-sol-high",
        }),
      ],
      null,
      "gpt-5.5",
    );

    // The generated catalog names this exact Cursor token, so the transcript
    // names it too. It used to be relabelled as the nearest picker entry, which
    // is the substitution this stack exists to remove.
    const avatar = container.querySelector('[aria-label="Cursor GPT-5.6 Sol High assistant avatar"]');
    expect(avatar).toBeTruthy();
    expect(logoFile(avatar?.querySelector("img")?.getAttribute("src"))).toBe("codex.svg");
    expect(container.textContent).toContain("Cursor GPT-5.6 Sol High");
    expect(container.textContent).not.toContain("GPT-5.5");
  });

  it("draws no provider mark for a model nothing recognises", () => {
    // The avatar mark is a stronger claim than the label: a reader skims the
    // logo and never re-reads the id. An id outside every known family used to
    // fall through to MODELS[0] and draw the Codex mark regardless of who ran.
    const container = renderChat(
      [
        env(1, "message", {
          type: "message",
          role: "assistant",
          text: "Built by something new.",
          model: "grok-5",
        }),
      ],
      null,
      "gpt-5.5",
    );

    const avatar = container.querySelector('[aria-label="grok-5 assistant avatar"]');
    expect(avatar).toBeTruthy();
    expect(avatar?.querySelector("img")).toBeNull();
    expect(container.querySelector('[aria-label="GPT-5.5 assistant avatar"]')).toBeFalsy();
  });

  it("renders fusion child participants as sequential behind-the-scenes lines", () => {
    const container = renderChat([
      env(1, "lifecycle", { type: "lifecycle", status: "running" }),
      env(2, "message", { type: "message", role: "user", text: "@codex @codex @claude review this" }),
      env(3, "thinking", { type: "thinking", text: "Reading context", subagentId: "codex-a" }, null, "codex-a"),
      env(
        4,
        "message",
        { type: "message", role: "assistant", text: "First Codex notes", model: "gpt-5.5", subagentId: "codex-a" },
        null,
        "codex-a",
      ),
      env(
        5,
        "message",
        {
          type: "message",
          role: "assistant",
          text: "Second Codex notes",
          model: "gpt-5.3-codex",
          subagentId: "codex-b",
        },
        null,
        "codex-b",
      ),
      env(
        6,
        "message",
        {
          type: "message",
          role: "assistant",
          text: "Claude notes",
          model: "claude-opus-4-8",
          subagentId: "claude-a",
        },
        null,
        "claude-a",
      ),
      env(7, "message", { type: "message", role: "assistant", text: "Final answer" }),
    ]);

    const behindTheScenes = Array.from(container.querySelectorAll("button")).find(
      (button) => button.textContent?.includes("Behind the scenes") && !button.closest("[data-work-preview-id]"),
    );
    expect(behindTheScenes).toBeInstanceOf(HTMLButtonElement);
    act(() => {
      (behindTheScenes as HTMLButtonElement).click();
    });
    expect(container.querySelector('[data-testid="agent-fusion-timeline"]')).toBeTruthy();
    expect(container.textContent).toContain("Behind the scenes");
    expect(container.textContent).toContain("Codex #1");
    expect(container.textContent).toContain("Codex #2");
    expect(container.textContent).toContain("Claude #1");
    expect(container.textContent).toContain("GPT-5.5");
    expect(container.textContent).toContain("Codex Spark 5.3");
    expect(container.textContent).toContain("Opus 4.8");
    expect(container.textContent).not.toContain("Synthesis");

    const images = Array.from(container.querySelectorAll('[data-testid="agent-fusion-timeline"] img')).map((image) =>
      logoFile(image.getAttribute("src")),
    );
    expect(images).toEqual(["codex.svg", "codex.svg", "claude-code.svg"]);
  });

  it("keeps the root agent's own activity alongside the fusion timeline (does not erase it)", () => {
    const container = renderChat([
      env(1, "lifecycle", { type: "lifecycle", status: "running" }),
      env(2, "message", { type: "message", role: "user", text: "@codex review this" }),
      // Fusion child participant…
      env(3, "thinking", { type: "thinking", text: "Reading context", subagentId: "codex-a" }, null, "codex-a"),
      env(
        4,
        "message",
        { type: "message", role: "assistant", text: "Codex notes", model: "gpt-5.5", subagentId: "codex-a" },
        null,
        "codex-a",
      ),
      // …and the ROOT agent's own tool work in the same activity group (no subagentId).
      env(5, "tool_use", { type: "tool_use", toolName: "Grep", toolUseId: "root-tool-1", input: {} }),
      env(
        6,
        "tool_result",
        { type: "tool_result", toolUseId: "root-tool-1", output: "matched", isError: false },
        "env-5",
      ),
      env(7, "message", { type: "message", role: "assistant", text: "Final answer" }),
    ]);

    const behindTheScenes = Array.from(container.querySelectorAll("button")).find(
      (button) => button.textContent?.includes("Behind the scenes") && !button.closest("[data-work-preview-id]"),
    );
    act(() => {
      (behindTheScenes as HTMLButtonElement).click();
    });

    // Both render: the participant timeline and the root's summarized routine work.
    expect(container.querySelector('[data-testid="agent-fusion-timeline"]')).toBeTruthy();
    expect(container.textContent).toContain("Codex #1");
    expect(container.textContent).toContain("Searched the project 1 time");
  });

  it("shows an immediate Work Preview while a running turn has no visible agent output", () => {
    const container = renderChat([
      env(1, "message", { type: "message", role: "user", text: "Build it" }),
      env(2, "lifecycle", { type: "lifecycle", status: "running" }),
    ]);

    expect(container.textContent).toContain("Working");
    expect(container.textContent).toContain("Getting the work ready");
    expect(container.querySelector('[data-work-preview-id="work-preview:env-1"]')).not.toBeNull();

    act(() => {
      useChatSessionStore.getState().appendEnvelope(env(3, "thinking", { type: "thinking", text: "Reading context" }));
    });

    expect(container.textContent).not.toContain("Getting started");
  });

  it("uses the provider-neutral Working state for accepted turns waiting on the worker", () => {
    const container = renderChat([
      env(1, "message", { type: "message", role: "user", text: "Build it" }),
      env(2, "lifecycle", { type: "lifecycle", status: "queued" }),
    ]);

    expect(container.textContent).toContain("Working");
    expect(container.textContent).toContain("Getting the work ready");
    expect(container.textContent).not.toContain("Queued");
  });

  // Issue #2007: the header badge and the transcript used to read two different
  // status producers, so a terminal probe could settle the badge while the
  // transcript kept spinning on the last `running` lifecycle envelope.
  it("stops spinning the transcript once the resolved status settles, even with a running lifecycle on the wire", () => {
    const settledWhileWireSaysRunning = resolveAgentSessionDisplayState({
      fallbackStatus: "idle",
      sessionStatus: "running",
      initialStatus: null,
    });
    expect(settledWhileWireSaysRunning.status).toBe("idle");

    const container = renderChat(
      [
        env(1, "message", { type: "message", role: "user", text: "Build it" }),
        env(2, "lifecycle", { type: "lifecycle", status: "running" }),
      ],
      null,
      "claude-sonnet-5",
      false,
      false,
      undefined,
      [],
      false,
      { canEditTask: true, displayState: settledWhileWireSaysRunning },
    );

    expect(container.querySelector(".agent-activity-dots")).toBeNull();
    expect(container.textContent).not.toContain("Getting started");
    const resetButton = container.querySelector<HTMLButtonElement>('[aria-label="Reset chat to this message"]');
    expect(resetButton).not.toBeNull();
    expect(resetButton?.disabled).toBe(false);
  });

  it("keeps the guarded Retry action on errors rendered inside the current Work Preview", () => {
    const envelopes = [
      env(1, "message", { type: "message", role: "user", text: "Build it" }),
      env(2, "lifecycle", { type: "lifecycle", status: "running" }),
      env(3, "error", { type: "error", message: "provider failed", recoverable: true }),
      env(4, "lifecycle", { type: "lifecycle", status: "error" }),
    ];
    useChatSessionStore.getState().setSessionId("session-1");
    useChatSessionStore.getState().rememberSentRequest("env-1", {
      idempotencyKey: "logical-request-1",
      sentAtMs: Date.now() - 5_000,
    });
    const container = renderChat(envelopes, null, "claude-sonnet-5", false, false, undefined, undefined, false, {
      taskId: "task-1",
      onRetrySent: () => undefined,
    });

    expect(container.querySelector('[data-work-preview-id="work-preview:env-1"]')).not.toBeNull();
    expect(container.textContent).not.toContain("Something went wrong on the AI provider");
  });

  it("renders a root provider failure as one transparent assistant-style message", () => {
    const container = renderChat([
      env(1, "message", { type: "message", role: "user", text: "Build it" }),
      env(2, "error", {
        type: "error",
        message: "The selected model is at capacity. Please try another model or try again later.",
        recoverable: false,
        provider: "codex",
      }),
      env(3, "lifecycle", { type: "lifecycle", status: "error" }),
    ]);

    const errors = container.querySelectorAll('[data-testid="provider-error-message"]');
    expect(errors).toHaveLength(1);
    expect(container.textContent).toContain("OpenAI");
    expect(container.textContent).toContain(
      "The selected model is at capacity. Please try another model or try again later.",
    );
    expect(container.textContent).not.toContain("Details");
    expect(errors[0]?.closest("[data-work-preview-id]")).toBeNull();
    expect(container.textContent).not.toContain("Working");
  });

  it("shows Studio's folder-limit guidance for a project that could not load", () => {
    const capMessage =
      'This generation could not start: your project has more than 5,000 folders. Add folders you don\'t need (like generated/ or tmp/) to "ignore" in somic.runtime.json. Send a new message once that is fixed.';
    const container = renderChat([
      env(1, "message", { type: "message", role: "user", text: "Build it" }),
      env(2, "error", {
        type: "error",
        message: capMessage,
        recoverable: false,
        causeCode: "workspace_restore_failed",
        provider: "codex",
      }),
      env(3, "lifecycle", { type: "lifecycle", status: "error" }),
    ]);

    const errors = container.querySelectorAll('[data-testid="provider-error-message"]');
    expect(errors).toHaveLength(1);
    expect(errors[0]?.textContent).toContain("Studio could not get this chat ready");
    expect(errors[0]?.textContent).toContain(capMessage);
    expect(container.textContent).not.toContain("OpenAI");
    expect(errors[0]?.querySelector("a")).toBeNull();
  });

  it("does not restore a chat error for a Studio-owned failure without reviewed copy", () => {
    const container = renderChat([
      env(1, "message", { type: "message", role: "user", text: "Build it" }),
      env(2, "error", {
        type: "error",
        message: "PERSISTENT_RESTORE_INCOMPLETE: marker missing at /vercel/sandbox/.somic",
        recoverable: false,
        causeCode: "workspace_restore_failed",
        provider: "codex",
      }),
    ]);

    expect(container.querySelector('[data-testid="provider-error-message"]')).toBeNull();
    expect(container.textContent).not.toContain("PERSISTENT_RESTORE_INCOMPLETE");
    expect(container.textContent).not.toContain("OpenAI");
  });

  it("shows trusted provider failure text without rewriting it", () => {
    const message = "request req_abc: upstream exploded\nretry later";
    const container = renderChat([
      env(1, "message", { type: "message", role: "user", text: "Build it" }),
      env(2, "error", {
        type: "error",
        message,
        recoverable: false,
        provider: "codex",
      }),
    ]);

    expect(container.textContent).toContain("OpenAI");
    expect(container.textContent).toContain(message);
  });

  it("does not duplicate an error already owned by the durable transcript", () => {
    const userTurn = env(1, "message", { type: "message", role: "user", text: "Build it" });
    const error = env(2, "error", {
      type: "error",
      message: "The provider timed out. Please retry.",
      recoverable: true,
      provider: "cursor",
    });
    const container = renderChat(
      [userTurn, error],
      null,
      "claude-sonnet-5",
      false,
      false,
      undefined,
      undefined,
      false,
      {
        activeOverlaysOnly: true,
        durableEnvelopeIds: new Set([userTurn.id, error.id]),
      },
    );

    expect(container.querySelectorAll('[data-testid="provider-error-message"]')).toHaveLength(0);
  });

  // The stream replayed the tail of a settled turn without its root; the REST "Used N tools" group shows these rows.
  const settledReplay = () => [
    env(2, "tool_use", { type: "tool_use", toolUseId: "tool-2", toolName: "Read", input: {} }),
    env(3, "tool_result", { type: "tool_result", toolUseId: "tool-2", output: "ok" }),
    env(4, "tool_use", { type: "tool_use", toolUseId: "tool-4", toolName: "Edit", input: {} }),
    env(5, "lifecycle", { type: "lifecycle", status: "idle" }),
  ];
  const renderOverlay = (replayed: readonly AgentEventEnvelope[], drawnByHistory: number, mobile: boolean) =>
    renderChat(replayed, null, "claude-sonnet-5", false, false, undefined, [], false, {
      activeOverlaysOnly: true,
      durableEnvelopeIds: new Set(replayed.slice(0, drawnByHistory).map((envelope) => envelope.id)),
      testMobileViewport: mobile,
    });

  it.each([
    ["desktop", false],
    ["mobile", true],
  ] as const)("draws no work panel on %s for a settled chat's replayed rows the loaded history already shows", (_layout, mobile) => {
    const container = renderOverlay(settledReplay(), 4, mobile);

    expect(container.textContent).not.toContain("Working on it");
    expect(container.textContent).not.toContain("Read file");
    expect(container.querySelectorAll("[data-slot='collapsible']")).toHaveLength(0);
  });

  it.each([
    ["desktop", false],
    ["mobile", true],
  ] as const)("still draws a row after the loaded head live on %s", (_layout, mobile) => {
    const newError = env(6, "error", {
      type: "error",
      message: "The provider timed out. Please retry.",
      recoverable: false,
      provider: "claude",
    });
    const container = renderOverlay([...settledReplay(), newError], 4, mobile);

    expect(container.querySelectorAll('[data-testid="provider-error-message"]')).toHaveLength(1);
    expect(container.textContent).not.toContain("Read file");
    expect(container.textContent).not.toContain("Working on it");
  });

  it("keeps a live root provider error visible in the active overlay", () => {
    const userTurn = env(1, "message", { type: "message", role: "user", text: "Build it" });
    const error = env(2, "error", {
      type: "error",
      message: "The provider timed out. Please retry.",
      recoverable: false,
      provider: "codex",
    });
    const container = renderChat(
      [userTurn, error],
      null,
      "claude-sonnet-5",
      false,
      false,
      undefined,
      undefined,
      false,
      { activeOverlaysOnly: true, durableEnvelopeIds: new Set([userTurn.id]) },
    );

    expect(container.querySelectorAll('[data-testid="provider-error-message"]')).toHaveLength(1);
    expect(container.textContent).toContain("OpenAI");
  });

  it("keeps a provider error visible after a later assistant reply exists", () => {
    const container = renderChat([
      env(1, "message", { type: "message", role: "user", text: "Build it" }),
      env(2, "error", {
        type: "error",
        message: "The provider rate limit was reached. Please retry.",
        recoverable: true,
        provider: "claude",
      }),
      env(3, "message", { type: "message", role: "assistant", text: "Done", model: "claude-sonnet-5" }),
    ]);

    expect(container.querySelectorAll('[data-testid="provider-error-message"]')).toHaveLength(1);
    expect(container.textContent).toContain("The provider rate limit was reached. Please retry.");
    expect(container.textContent).toContain("Done");
  });

  it("replaces the generic pending row with the Instant Read boot experience", () => {
    const container = renderChat(
      [
        env(1, "message", { type: "message", role: "user", text: "Build a dark pricing page" }),
        env(2, "lifecycle", { type: "lifecycle", status: "queued" }),
        env(3, "boot_note", {
          type: "boot_note",
          kind: "instant_read",
          text: "A dark pricing page with a focused checkout path — got it.",
          turnId: "env-1",
        }),
        env(4, "lifecycle", {
          type: "lifecycle",
          status: "running",
          providerInit: {
            provider: "claude",
            model: "claude-sonnet-5",
            toolCount: 34,
            toolNames: [],
            mcpServerCount: 2,
            mcpServerNames: ["browser", "quality"],
          },
        }),
      ],
      null,
      "claude-sonnet-5",
      false,
      false,
      undefined,
      undefined,
      true,
    );

    expect(container.querySelector('[data-testid="instant-read-live"]')).not.toBeNull();
    expect(container.querySelector('[data-work-preview-id="work-preview:env-1"]')).toBeNull();
    const instantReadMessage = container.querySelector('[data-beat="read"]');
    expect(container.querySelector('[aria-label="Awesomic assistant avatar"]')).not.toBeNull();
    expect(container.textContent).toContain("Awesomic");
    expect(container.textContent).not.toContain("Sonnet 5");
    expect(container.textContent).not.toContain("StudioStarting");
    expect(instantReadMessage?.className).toContain("max-w-prose");
    expect(instantReadMessage?.className).not.toContain("rounded-2xl");
    expect(instantReadMessage?.className).not.toContain("bg-muted");
    expect(instantReadMessage?.className).toContain("text-sm");
    expect(instantReadMessage?.className).toContain("motion-reduce:animate-none");
    expect(instantReadMessage?.className).not.toContain("font-serif");
    expect(instantReadMessage?.className).not.toContain("italic");
    expect(container.textContent).toContain("A dark pricing page with a focused checkout path — got it.");
    expect(container.textContent).toContain("Warming up your studio — claude-sonnet-5 ready, 34 tools online.");
    expect(container.textContent).toContain("Claude · claude-sonnet-5 · 2 MCP servers");
    expect(container.textContent).not.toContain("Getting started");
  });

  // Value: protects the chat's search on the newest instant read — counted while it
  // is still the live note, it must be a target the search can find and mark.
  it("makes the live Instant Read note a searchable row", () => {
    const container = renderChat(
      [
        env(1, "message", { type: "message", role: "user", text: "Build a dark pricing page" }),
        env(2, "lifecycle", { type: "lifecycle", status: "queued" }),
        env(3, "boot_note", {
          type: "boot_note",
          kind: "instant_read",
          text: "A dark pricing page with a focused checkout path — got it.",
          turnId: "env-1",
        }),
        env(4, "lifecycle", { type: "lifecycle", status: "running" }),
      ],
      null,
      "claude-sonnet-5",
      false,
      false,
      undefined,
      undefined,
      true,
    );

    const live = container.querySelector('[data-testid="instant-read-live"]');
    expect(live).not.toBeNull();
    const body = live?.querySelector("[data-chat-search-body]");
    expect(body?.textContent).toBe("A dark pricing page with a focused checkout path — got it.");
    expect(body?.closest("[data-conversation-item-id]")?.getAttribute("data-conversation-item-id")).toBe("env-3");
  });

  it("keeps live Instant Read in overlay mode without duplicating the durable user turn", () => {
    const userTurn = env(1, "message", {
      type: "message",
      role: "user",
      text: "Build the continuous chat surface",
    });
    const container = renderChat(
      [
        userTurn,
        env(2, "lifecycle", { type: "lifecycle", status: "queued" }),
        env(3, "boot_note", {
          type: "boot_note",
          kind: "instant_read",
          text: "Got it — I’m reading the continuity brief now.",
          turnId: userTurn.id,
        }),
      ],
      null,
      "claude-sonnet-5",
      false,
      false,
      undefined,
      undefined,
      true,
      { activeOverlaysOnly: true, durableEnvelopeIds: new Set([userTurn.id]) },
    );

    expect(container.querySelector('[data-testid="instant-read-live"]')).not.toBeNull();
    expect(container.textContent).toContain("Got it — I’m reading the continuity brief now.");
    expect(container.textContent).not.toContain("Build the continuous chat surface");
    expect(container.querySelector(`[data-work-preview-id="work-preview:${userTurn.id}"]`)).toBeNull();
  });

  it("hands Instant Read ownership to the durable timeline without rendering a second live copy", () => {
    const userTurn = env(1, "message", {
      type: "message",
      role: "user",
      text: "Build the continuous chat surface",
    });
    const bootNote = env(3, "boot_note", {
      type: "boot_note",
      kind: "instant_read",
      text: "Got it — I’m reading the continuity brief now.",
      turnId: userTurn.id,
    });
    const container = renderChat(
      [userTurn, env(2, "lifecycle", { type: "lifecycle", status: "queued" }), bootNote],
      null,
      "claude-sonnet-5",
      false,
      false,
      undefined,
      undefined,
      true,
      {
        activeOverlaysOnly: true,
        durableEnvelopeIds: new Set([userTurn.id, bootNote.id]),
      },
    );

    expect(container.querySelector('[data-testid="instant-read-live"]')).toBeNull();
    expect(container.querySelector('[aria-label="Agent is starting"]')).toBeNull();
    expect(container.textContent).not.toContain("Got it — I’m reading the continuity brief now.");
  });

  it("shows the pending row when a durable Instant Read belongs to an earlier turn", () => {
    const firstUserTurn = env(1, "message", {
      type: "message",
      role: "user",
      text: "Build the first version",
    });
    const historicalBootNote = env(2, "boot_note", {
      type: "boot_note",
      kind: "instant_read",
      text: "Got it — Awesomic is starting the remote computer.",
      turnId: firstUserTurn.id,
    });
    const historicalReply = env(3, "message", {
      type: "message",
      role: "assistant",
      text: "The first version is ready.",
    });
    const currentUserTurn = env(4, "message", {
      type: "message",
      role: "user",
      text: "Change the heading",
    });
    const running = env(5, "lifecycle", { type: "lifecycle", status: "running" });
    const container = renderChat(
      [firstUserTurn, historicalBootNote, historicalReply, currentUserTurn, running],
      null,
      "claude-sonnet-5",
      false,
      false,
      undefined,
      [],
      false,
      {
        activeOverlaysOnly: true,
        durableEnvelopeIds: new Set([firstUserTurn.id, historicalBootNote.id, historicalReply.id, currentUserTurn.id]),
      },
    );

    expect(container.textContent).toContain("Getting started");
    expect(container.textContent).not.toContain(historicalBootNote.content.text);
  });

  it("turns the live acknowledgement into one static transcript message on the first visible agent envelope", () => {
    const container = renderChat(
      [
        env(1, "message", { type: "message", role: "user", text: "Build it" }),
        env(2, "boot_note", {
          type: "boot_note",
          kind: "instant_read",
          text: "Got it — I’m reading through the request and shaping the first pass now.",
          turnId: "env-1",
        }),
        env(3, "lifecycle", { type: "lifecycle", status: "running" }),
      ],
      null,
      "claude-sonnet-5",
      false,
      false,
      undefined,
      undefined,
      true,
    );

    expect(container.querySelector('[data-testid="instant-read-live"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="instant-read-message"]')).toBeNull();

    act(() => {
      useChatSessionStore.getState().appendEnvelope(env(4, "thinking", { type: "thinking", text: "Reading context" }));
    });

    expect(container.querySelector('[data-testid="instant-read-live"]')).toBeNull();
    const message = container.querySelector('[data-testid="instant-read-message"]');
    const preview = container.querySelector('[data-work-preview-id="work-preview:env-1"]');
    expect(message?.textContent).toBe("Got it — I’m reading through the request and shaping the first pass now.");
    expect(preview).not.toBeNull();
    expect(
      Array.from(
        container.querySelectorAll('[data-testid="instant-read-message"], [data-work-preview-id="work-preview:env-1"]'),
      ),
    ).toEqual([message, preview]);
    expect(message?.className).toContain("max-w-prose");
    expect(message?.className).not.toContain("rounded-2xl");
    expect(message?.className).not.toContain("bg-muted");
    expect(message?.className).not.toContain("animate-in");
    expect(message?.getAttribute("aria-live")).toBe("off");
    expect(message?.parentElement?.className).not.toContain("animate-in");
    expect(message?.parentElement?.querySelector('[aria-label="Awesomic assistant avatar"]')).not.toBeNull();
  });

  it("keeps one static acknowledgement after a message delta is reset on reconnect", () => {
    const container = renderChat(
      [
        env(1, "message", { type: "message", role: "user", text: "Build it" }),
        env(2, "boot_note", {
          type: "boot_note",
          kind: "instant_read",
          text: "On it — I’m reviewing the brief and getting oriented now.",
          turnId: "env-1",
        }),
        env(3, "lifecycle", { type: "lifecycle", status: "running" }),
      ],
      null,
      "claude-sonnet-5",
      false,
      false,
      undefined,
      undefined,
      true,
    );

    expect(container.querySelector('[data-testid="instant-read-live"]')).not.toBeNull();

    act(() => {
      useChatSessionStore.getState().appendMessageDelta({
        type: "message.delta",
        sessionId: "session-1",
        messageId: "provider-message-1",
        textDelta: "H",
      });
    });
    expect(container.querySelector('[data-testid="instant-read-live"]')).toBeNull();
    expect(container.querySelectorAll('[data-testid="instant-read-message"]')).toHaveLength(1);

    act(() => {
      useChatSessionStore.getState().clearMessageDeltas("session-1");
    });
    expect(container.querySelector('[data-testid="instant-read-live"]')).toBeNull();
    const messages = container.querySelectorAll('[data-testid="instant-read-message"]');
    expect(messages).toHaveLength(1);
    expect(messages[0]?.textContent).toBe("On it — I’m reviewing the brief and getting oriented now.");
  });

  it("renders a persisted Instant Read as a static first assistant-style message on replay", () => {
    const container = renderChat([
      env(1, "message", { type: "message", role: "user", text: "Build it" }),
      env(2, "boot_note", {
        type: "boot_note",
        kind: "instant_read",
        text: "Got it — I’m reviewing the brief and working through the key details now.",
        turnId: "env-1",
      }),
      env(3, "message", { type: "message", role: "assistant", text: "Done." }),
      env(4, "lifecycle", { type: "lifecycle", status: "idle" }),
    ]);

    expect(container.querySelector('[data-testid="instant-read-live"]')).toBeNull();
    expect(container.querySelector("details")).toBeNull();
    expect(container.textContent).not.toContain("Instant Read");
    const message = container.querySelector('[data-testid="instant-read-message"]');
    expect(message?.className).toContain("text-sm");
    expect(message?.className).toContain("max-w-prose");
    expect(message?.className).not.toContain("font-serif");
    expect(message?.className).not.toContain("animate-in");
    expect(message?.textContent).toBe("Got it — I’m reviewing the brief and working through the key details now.");
    expect(message?.parentElement?.querySelector('[aria-label="Awesomic assistant avatar"]')).not.toBeNull();
    expect(container.querySelectorAll('[data-testid="message-action-slot"]')).toHaveLength(3);
    expect(message?.parentElement?.querySelector('[data-testid="message-action-slot"]')?.className).toContain(
      "min-h-6",
    );
  });

  it("keeps one stable Instant Read identity when the active epoch also owns a Work Preview", () => {
    const envelopes = [
      env(1, "message", { type: "message", role: "user", text: "Build the combined active timeline" }),
      env(2, "boot_note", {
        type: "boot_note",
        kind: "instant_read",
        text: "Got it — I’m reviewing the active timeline now.",
        turnId: "env-1",
      }),
      env(3, "thinking", { type: "thinking", text: "Reconciling the active task epoch." }),
      env(4, "lifecycle", { type: "lifecycle", status: "running" }),
    ];
    const workPreviews = buildTurnWorkPreviews(envelopes);
    // The page hands only rows the loaded history still draws; the replayed turn's rows left it.
    const container = renderChat(envelopes, null, "gpt-5.5", false, false, undefined, workPreviews, false, {
      activeOverlaysOnly: false,
      durableEnvelopeIds: new Set(["history-row"]),
    });

    expect(container.querySelectorAll('[data-testid="instant-read-message"]')).toHaveLength(1);
    expect(container.querySelectorAll('[data-work-preview-id="work-preview:env-1"]')).toHaveLength(1);
    const instantRead = container.querySelector('[data-testid="instant-read-message"]');
    expect(instantRead?.parentElement?.textContent).toContain("Awesomic");
    expect(instantRead?.parentElement?.textContent).not.toContain("GPT-5.5");
    expect(container.textContent?.match(/Build the combined active timeline/g)).toHaveLength(1);
  });

  it.each([
    ["Claude", "claude-sonnet-5"],
    ["Codex", "gpt-5.5"],
    ["OpenCode", "z-ai/glm-5.2"],
  ])("keeps the Awesomic identity for a persisted Instant Read in a %s chat", (_provider, model) => {
    const container = renderChat(
      [
        env(1, "message", { type: "message", role: "user", text: "Build it" }),
        env(2, "boot_note", {
          type: "boot_note",
          kind: "instant_read",
          text: "Got it — I’m reviewing the request now.",
          turnId: "env-1",
        }),
        env(3, "message", { type: "message", role: "assistant", text: "Done." }),
        env(4, "lifecycle", { type: "lifecycle", status: "idle" }),
      ],
      null,
      model,
    );

    const instantRead = container.querySelector('[data-testid="instant-read-message"]');
    const avatar = instantRead?.parentElement?.querySelector('[aria-label="Awesomic assistant avatar"]');

    expect(logoFile(avatar?.querySelector("img")?.getAttribute("src"))).toBe("awesomic-symbol.svg");
    expect(instantRead?.parentElement?.textContent).toContain("Awesomic");
    expect(instantRead?.parentElement?.textContent).not.toContain("GPT-5.5");
  });

  it("does not add an Instant Read message to an older transcript that has no persisted boot note", () => {
    const container = renderChat([
      env(1, "message", { type: "message", role: "user", text: "Earlier request" }),
      env(2, "message", { type: "message", role: "assistant", text: "Earlier answer" }),
      env(3, "lifecycle", { type: "lifecycle", status: "idle" }),
    ]);

    expect(container.querySelector('[data-testid="instant-read-live"]')).toBeNull();
    expect(container.querySelector('[data-testid="instant-read-message"]')).toBeNull();
  });

  it("keeps message rows shrinkable for long chat content", () => {
    const longToken = `https://example.test/${"a".repeat(600)}`;
    const container = renderChat([
      env(1, "message", { type: "message", role: "user", text: longToken }),
      env(2, "message", { type: "message", role: "assistant", text: `Reviewed ${longToken}` }),
    ]);

    const log = container.querySelector('[role="log"]');
    const userBubble = container.querySelector(".rounded-2xl");
    const assistantBody = container.querySelector(".prose-chat-markdown");

    expect(log?.className).toContain("min-w-0");
    // Message rows carry min-w-0 so long unbreakable tokens can shrink instead of overflowing.
    expect(userBubble?.closest(".items-end")?.className).toContain("min-w-0");
    expect(assistantBody?.closest(".items-start")?.className).toContain("min-w-0");
  });

  it("renders bare assistant URLs as clickable external links", () => {
    const url = "https://try.studio.example.test/";
    const container = renderChat([env(1, "message", { type: "message", role: "assistant", text: `Done: ${url}` })]);

    const link = container.querySelector(".prose-chat-markdown a");

    expect(link?.textContent).toBe(url);
    expect(link?.getAttribute("href")).toBe(url);
    expect(link?.getAttribute("target")).toBe("_blank");
    expect(link?.getAttribute("rel")).toBe("noreferrer noopener");
  });

  it("does not render blank when only the running lifecycle has replayed", () => {
    const container = renderChat([env(1, "lifecycle", { type: "lifecycle", status: "running" })]);

    expect(container.textContent).toContain("Getting started");
    expect(container.textContent).not.toContain("No messages yet");
  });

  it("renders task VM reconnect progress and honest terminal recovery facts from lifecycle envelopes", () => {
    const reconnecting = renderChat([
      env(1, "lifecycle", {
        type: "lifecycle",
        status: "running",
        taskVmRecovery: {
          state: "reconnecting",
          publishedCount: 0,
          syncedCount: 0,
          skippedCount: 0,
          loss: "unknown",
          knownLossCount: 0,
        },
      }),
    ]);
    expect(reconnecting.textContent).toContain("Reconnecting…");

    act(() => {
      useChatSessionStore.getState().appendEnvelope(
        env(2, "lifecycle", {
          type: "lifecycle",
          status: "running",
          taskVmRecovery: {
            state: "failed",
            publishedCount: 2,
            syncedCount: 3,
            skippedCount: 4,
            loss: "unknown",
            knownLossCount: 1,
          },
        }),
      );
    });
    expect(reconnecting.textContent).toContain("We couldn’t reconnect this workspace");
    expect(reconnecting.textContent).toContain("Published 2 · Synced 3 · Skipped 4");
    expect(reconnecting.textContent).toContain("Loss unknown");
    expect(reconnecting.textContent).not.toMatch(/security|credential|token/i);

    act(() => {
      useChatSessionStore
        .getState()
        .appendEnvelope(env(3, "message", { type: "message", role: "user", text: "Start the next turn" }));
    });
    expect(reconnecting.textContent).not.toContain("We couldn’t reconnect this workspace");
  });

  it.each([
    ["continued assistant output", env(3, "message", { type: "message", role: "assistant", text: "Done." })],
    ["the turn terminal", env(3, "lifecycle", { type: "lifecycle", status: "idle" })],
  ])("hides a successful task VM recovery after %s in the same turn", (_name, laterEnvelope) => {
    const container = renderChat([
      env(1, "lifecycle", {
        type: "lifecycle",
        status: "running",
        taskVmRecovery: {
          state: "reconnecting",
          publishedCount: 0,
          syncedCount: 0,
          skippedCount: 0,
          loss: "unknown",
          knownLossCount: 0,
        },
      }),
      env(2, "lifecycle", {
        type: "lifecycle",
        status: "running",
        taskVmRecovery: {
          state: "reconnected",
          publishedCount: 0,
          syncedCount: 0,
          skippedCount: 0,
          loss: "unknown",
          knownLossCount: 0,
        },
      }),
    ]);

    expect(container.textContent).toContain("Reconnected.");
    act(() => useChatSessionStore.getState().appendEnvelope(laterEnvelope));
    expect(container.textContent).not.toContain("Reconnected.");
  });

  it.each([
    ["continued assistant output", env(2, "message", { type: "message", role: "assistant", text: "Done." })],
    ["the turn terminal", env(2, "lifecycle", { type: "lifecycle", status: "idle" })],
  ])("clears stale reconnecting after %s when the reconnected write was lost", (_name, laterEnvelope) => {
    const container = renderChat([
      env(1, "lifecycle", {
        type: "lifecycle",
        status: "running",
        taskVmRecovery: {
          state: "reconnecting",
          publishedCount: 0,
          syncedCount: 0,
          skippedCount: 0,
          loss: "unknown",
          knownLossCount: 0,
        },
      }),
    ]);

    expect(container.textContent).toContain("Reconnecting…");
    act(() => useChatSessionStore.getState().appendEnvelope(laterEnvelope));
    expect(container.textContent).not.toContain("Reconnecting…");
  });

  it("keeps reconnecting visible through a later non-terminal running lifecycle", () => {
    const container = renderChat([
      env(1, "lifecycle", {
        type: "lifecycle",
        status: "running",
        taskVmRecovery: {
          state: "reconnecting",
          publishedCount: 0,
          syncedCount: 0,
          skippedCount: 0,
          loss: "unknown",
          knownLossCount: 0,
        },
      }),
      env(2, "lifecycle", { type: "lifecycle", status: "running" }),
    ]);

    expect(container.textContent).toContain("Reconnecting…");
  });

  it("transitions the stable Work Preview to its completed collapsed row after an assistant message arrives", async () => {
    const container = renderChat([
      env(1, "lifecycle", { type: "lifecycle", status: "running" }),
      env(2, "message", { type: "message", role: "user", text: "Build it" }),
      env(3, "tool_use", { type: "tool_use", toolName: "Read", toolUseId: "tool-1", input: {} }),
      env(4, "tool_result", { type: "tool_result", toolUseId: "tool-1", output: "ok", isError: false }, "env-3"),
    ]);

    const previewNode = container.querySelector('[data-work-preview-id="work-preview:env-2"]');
    expect(previewNode).not.toBeNull();
    expect(container.textContent).toContain("Reviewed 1 file");

    act(() => {
      useChatSessionStore
        .getState()
        .appendEnvelope(env(5, "message", { type: "message", role: "assistant", text: "I checked it." }));
      useChatSessionStore.getState().appendEnvelope(env(6, "lifecycle", { type: "lifecycle", status: "idle" }));
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    expect(container.querySelector('[data-work-preview-id="work-preview:env-2"]')).toBe(previewNode);
    expect(container.textContent).toContain("Behind the scenes");
    expect(container.textContent).not.toContain("Reviewed files · 1");
  });

  it("keeps an open activity group open when the next message lands below it", async () => {
    const container = renderChat([
      env(1, "lifecycle", { type: "lifecycle", status: "running" }),
      env(2, "tool_use", { type: "tool_use", toolName: "Read", toolUseId: "tool-1", input: {} }),
    ]);
    expect(activityContentStates(container)[0]).toBe("open");

    act(() => {
      useChatSessionStore
        .getState()
        .appendEnvelope(
          env(3, "tool_result", { type: "tool_result", toolUseId: "tool-1", output: "ok", isError: false }, "env-2"),
        );
      useChatSessionStore
        .getState()
        .appendEnvelope(env(4, "message", { type: "message", role: "assistant", text: "Reading on." }));
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    expect(activityContentStates(container)[0]).toBe("open");
  });

  async function foldFinishedGroupAboveView(groupBottoms: number[]): Promise<HTMLElement> {
    const observers: Array<{ callback: IntersectionObserverCallback; root: Element | Document | null }> = [];
    const globals = globalThis as unknown as {
      IntersectionObserver?: unknown;
      getComputedStyle: typeof getComputedStyle;
    };
    const originalObserver = globals.IntersectionObserver;
    globals.IntersectionObserver = class {
      constructor(callback: IntersectionObserverCallback, options?: IntersectionObserverInit) {
        observers.push({ callback, root: options?.root ?? null });
      }
      observe() {}
      disconnect() {}
    };
    try {
      const container = renderChat([
        env(1, "lifecycle", { type: "lifecycle", status: "running" }),
        env(2, "tool_use", { type: "tool_use", toolName: "Read", toolUseId: "tool-1", input: {} }),
      ]);
      globals.getComputedStyle = ((node: Element) => ({
        animationName: "none",
        overflowY: node === container ? "auto" : "visible",
      })) as unknown as typeof getComputedStyle;
      const group = container.querySelector("[data-slot='collapsible']") as HTMLElement;
      // Each read is one layout: the first is the open 300px group, the rest are after it folds to 40px.
      const bottoms = [...groupBottoms];
      let reads = 0;
      group.getBoundingClientRect = () => {
        reads += 1;
        return { bottom: bottoms.length > 1 ? bottoms.shift() : bottoms[0], height: reads === 1 ? 300 : 40 } as DOMRect;
      };
      container.getBoundingClientRect = () => ({ top: 0 }) as DOMRect;
      container.scrollTop = 500;

      act(() => {
        useChatSessionStore
          .getState()
          .appendEnvelope(
            env(3, "tool_result", { type: "tool_result", toolUseId: "tool-1", output: "ok", isError: false }, "env-2"),
          );
        useChatSessionStore
          .getState()
          .appendEnvelope(env(4, "message", { type: "message", role: "assistant", text: "Reading on." }));
      });
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 0));
      });
      const watcher = observers.at(-1);
      if (!watcher) throw new Error("finished group is not watched");
      expect(watcher.root).toBe(container);
      const entry = (bottom: number) =>
        [{ boundingClientRect: { bottom }, rootBounds: { top: 100 } }] as unknown as IntersectionObserverEntry[];

      act(() => watcher.callback(entry(101), {} as IntersectionObserver));
      expect(activityContentStates(container)[0]).toBe("open");

      act(() => watcher.callback(entry(100), {} as IntersectionObserver));
      expect(activityContentStates(container)[0]).toBe("closed");
      return container;
    } finally {
      globals.IntersectionObserver = originalObserver;
    }
  }

  it("folds a finished group only after the reader scrolls past it, pulling up by what the fold removed", async () => {
    // No native scroll anchoring (iOS 26 and older): the folded group's bottom
    // rises 260px with everything below it, so the view follows it up.
    const container = await foldFinishedGroupAboveView([100, -160]);
    expect(container.scrollTop).toBe(240);
  });

  it("leaves the scroll position alone when the browser already anchored the fold", async () => {
    // Chromium and iOS 27 kept the rows below in place themselves; pulling up
    // again would jump by exactly the folded height.
    const container = await foldFinishedGroupAboveView([100, 100]);
    expect(container.scrollTop).toBe(500);
  });

  it("does not materialize closed activity details for long completed transcripts", () => {
    const largeToolOutput = `base64-image-payload-${"x".repeat(40_000)}`;
    const container = renderChat([
      env(1, "message", { type: "message", role: "user", text: "Build it" }),
      env(2, "tool_use", { type: "tool_use", toolName: "Read", toolUseId: "tool-1", input: {} }),
      env(
        3,
        "tool_result",
        { type: "tool_result", toolUseId: "tool-1", output: largeToolOutput, isError: false },
        "env-2",
      ),
      env(4, "message", { type: "message", role: "assistant", text: "Done." }),
      env(5, "lifecycle", { type: "lifecycle", status: "idle" }),
    ]);

    expect(activityContentStates(container)[0]).toBe("closed");
    expect(container.textContent).toContain("Behind the scenes");
    expect(container.textContent).not.toContain("base64-image-payload");
  });

  it("previews generated image variants on the assistant response when activity is collapsed", () => {
    const variants = ["a", "b", "c", "d"].map((id) => ({
      url: `images/${id}.png`,
      image_id: `img-${id}`,
    }));
    const container = renderChat([
      env(1, "message", { type: "message", role: "user", text: "Generate 4 trippy images" }),
      env(2, "tool_use", {
        type: "tool_use",
        toolName: "mcp__imagegen__generate_image",
        toolUseId: "tool-image",
        input: { prompt: "trippy dreamscape", n: 4 },
      }),
      env(
        3,
        "tool_result",
        {
          type: "tool_result",
          toolUseId: "tool-image",
          output: [
            {
              type: "text",
              text: JSON.stringify({
                variants,
                model: "google/gemini-3.1-flash-image",
                returned_n: 4,
                total_cost_usd: 0.273,
              }),
            },
          ],
          isError: false,
        },
        "env-2",
      ),
      env(4, "file_write", {
        type: "file_write",
        path: "images/extra.png",
        size: 10,
        mimeType: "image/png",
        deletedAt: null,
      }),
      env(5, "message", {
        type: "message",
        role: "assistant",
        text: "Done. Here are four variants. Files: `images/a.png` and `images/extra.png`.",
      }),
      env(6, "lifecycle", { type: "lifecycle", status: "idle" }),
    ]);

    expect(activityContentStates(container)[0]).toBe("closed");
    expect(container.textContent).toContain("4 variants");
    expect(container.textContent).toContain("google/gemini-3.1-flash-image");
    expect(container.querySelectorAll('img[src*="/api/agent/sessions/session-1/files/images/a.png"]')).toHaveLength(1);
    // Four variant previews, the assistant response's own inline preview of the
    // path it named, and the finished turn's file card for that same write. The
    // card is a different affordance from the preview — it carries the name,
    // size, and the click that opens the file — so both surfaces are expected.
    expect(container.querySelectorAll('img[src*="/api/agent/sessions/session-1/files/images/"]')).toHaveLength(6);
  });

  it("keeps a finished turn's file card visible instead of folding it into the disclosure", () => {
    // The production shape this fixes: the agent writes one file, answers, and
    // the `file_write` envelope lands after that answer because a sandboxed
    // turn can only report its writes once the bridge has pulled them back.
    const container = renderChat([
      env(1, "message", { type: "message", role: "user", text: "create a landing page" }),
      env(2, "tool_use", {
        type: "tool_use",
        toolName: "Write",
        toolUseId: "tool-write",
        input: { file_path: "index.html", content: "<!doctype html>" },
      }),
      env(3, "tool_result", { type: "tool_result", toolUseId: "tool-write", output: "ok", isError: false }, "env-2"),
      env(4, "message", { type: "message", role: "assistant", text: "Done. The landing page is ready." }),
      env(5, "file_write", {
        type: "file_write",
        path: "index.html",
        size: 6256,
        mimeType: "text/html",
        deletedAt: null,
      }),
      env(6, "lifecycle", { type: "lifecycle", status: "idle" }),
    ]);

    // The turn is finished and the disclosure is shut, which is exactly when the
    // card used to disappear.
    expect(activityContentStates(container)).toEqual(["closed"]);
    expect(container.textContent).toContain("Updated 1 file");

    const card = Array.from(container.querySelectorAll("span")).find(
      (node) => node.textContent === "index.html" && node.className.includes("font-mono"),
    );
    expect(card).toBeTruthy();
    expect(card?.closest("[data-slot='collapsible-content']")).toBeNull();
    expect(container.textContent).toContain("6.1 KB");
  });

  it("shows one card per file on a finished turn — the latest version — when the agent edits it three times", () => {
    // Codex reports one `file_write` per patch, so a turn that edits a page
    // three times carries three writes for the same path.
    const write = (seq: number, size: number) =>
      env(seq, "file_write", { type: "file_write", path: "index.html", size, mimeType: "text/html", deletedAt: null });
    const container = renderChat([
      env(1, "message", { type: "message", role: "user", text: "polish the landing page" }),
      write(2, 100),
      write(3, 200),
      write(4, 300),
      env(5, "message", { type: "message", role: "assistant", text: "Done." }),
      env(6, "lifecycle", { type: "lifecycle", status: "idle" }),
    ]);

    const cards = Array.from(container.querySelectorAll("span")).filter(
      (node) => node.textContent === "index.html" && node.className.includes("font-mono"),
    );
    expect(cards).toHaveLength(1);
    expect(container.textContent).toContain("300 B");
    expect(container.textContent).not.toContain("100 B");
    expect(container.textContent).not.toContain("200 B");
    expect(container.textContent).toContain("Updated 1 file");

    // With the card outside, opening "Behind the scenes" says there is nothing
    // else to show rather than opening onto an empty panel.
    act(() => (container.querySelector("[data-slot='collapsible-trigger']") as HTMLElement).click());
    expect(activityContentStates(container)).toEqual(["open"]);
    expect(container.textContent).toContain("No routine activity to show.");
  });

  it("keeps tool detail collapsed by default, even for pending and errored calls", () => {
    const container = renderChat([
      env(1, "lifecycle", { type: "lifecycle", status: "running" }),
      env(2, "message", { type: "message", role: "user", text: "Build it" }),
      // Errored call — previously auto-expanded; now collapsed until clicked.
      env(3, "tool_use", { type: "tool_use", toolName: "Read", toolUseId: "tool-1", input: {} }),
      env(4, "tool_result", { type: "tool_result", toolUseId: "tool-1", output: "boom", isError: true }, "env-3"),
      // Pending call — no result yet; also collapsed by default.
      env(5, "tool_use", { type: "tool_use", toolName: "Bash", toolUseId: "tool-2", input: {} }),
    ]);

    // Behind the scenes and each consequential tool card stay closed by default.
    const toolStates = activityContentStates(container);
    expect(toolStates.length).toBe(2);
    expect(toolStates.every((state) => state === "closed")).toBe(true);
  });

  it("pairs replayed tool results by toolUseId when parentId is absent", () => {
    const container = renderChat([
      env(1, "message", { type: "message", role: "user", text: "Run it" }),
      env(2, "tool_use", {
        type: "tool_use",
        toolName: "Bash",
        toolUseId: "orphaned-tool-1",
        input: { command: "bun test" },
      }),
      env(3, "tool_result", {
        type: "tool_result",
        toolUseId: "orphaned-tool-1",
        output: "escaped failure",
        isError: true,
      }),
      env(4, "lifecycle", { type: "lifecycle", status: "running" }),
    ]);

    // The paired errored call renders as a calm row: normal title, one-word status.
    expect(container.textContent).toContain("bun test");
    expect(container.textContent).toContain("failed");
    expect(container.textContent).not.toContain("needs attention");
    expect(container.textContent).not.toContain("awaiting result");
  });

  it("settles a call that never reported back once its session is over, instead of pulsing forever", () => {
    const orphan = (status: AgentSessionStatus) => [
      env(1, "message", { type: "message", role: "user", text: "Run it" }),
      env(2, "tool_use", { type: "tool_use", toolName: "Bash", toolUseId: "cut-off", input: { command: "bun test" } }),
      env(3, "lifecycle", { type: "lifecycle", status }),
    ];
    const running = renderChat(orphan("running"));
    expect(running.querySelector(".animate-pulse.bg-running")).not.toBeNull();
    act(() => mountedRoot?.unmount());
    mountedRoot = null;
    useChatSessionStore.getState().reset();

    const ended = renderChat(orphan("interrupted"));
    expect(ended.textContent).toContain("bun test");
    expect(ended.textContent).toContain("stopped");
    expect(ended.querySelector(".animate-pulse.bg-running")).toBeNull();
  });
});

describe("AgentChatView provider auth transcript", () => {
  it("keeps routine funding provenance out of the transcript", () => {
    const container = renderChat([
      env(1, "message", { type: "message", role: "user", text: "Build it" }),
      env(2, "lifecycle", {
        type: "lifecycle",
        status: "running",
        authSource: "user_subscription",
        provider: "claude",
      }),
      env(3, "message", { type: "message", role: "assistant", text: "Done" }),
    ]);

    expect(container.textContent).not.toContain("Personal Claude subscription");
    expect(container.querySelector('[aria-label$="provenance"]')).toBeNull();
    expect(container.textContent).not.toContain("Work account");
  });

  it("renders account-in-use recovery and sends the explicit Studio override", async () => {
    const originalFetch = globalThis.fetch;
    const requests: Array<{ url: string; body: Record<string, unknown>; headers: Headers }> = [];
    const retryResults: Array<Record<string, unknown>> = [];
    globalThis.fetch = mock(async (url: string, init?: RequestInit) => {
      const body = typeof init?.body === "string" ? JSON.parse(init.body) : {};
      requests.push({ url, body, headers: new Headers(init?.headers) });
      if (url.includes("/provider-subscription-provenance/")) {
        return new Response(JSON.stringify({ code: "not_found" }), {
          status: 404,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (url.includes("/agent/tasks/task-1/session?session_id=session-1")) {
        return new Response(
          JSON.stringify({
            session_id: "session-1",
            status: "idle",
            provider: "claude",
            model: "claude-sonnet-5",
          }),
          {
            status: 200,
            headers: { "Content-Type": "application/json" },
          },
        );
      }
      return new Response(
        JSON.stringify({ session_id: "session-2", message_id: "retry-1", queued: false, fresh_attempt: true }),
        {
          status: 202,
          headers: { "Content-Type": "application/json" },
        },
      );
    }) as unknown as typeof fetch;

    const container = renderChat(
      [
        env(1, "message", {
          type: "message",
          role: "user",
          text: "Build it",
          skills: [{ id: "skill-1", slug: "review", name: "Review", insertAt: 0 }],
          attachments: [{ type: "file", fileId: "file-1", name: "brief.pdf", mimeType: "application/pdf" }],
          videoContext: {
            videoProjectId: "video-project-1",
            graphRevision: 7,
            nodeId: "video-node-1",
            nodeType: "video_generation",
            assetId: "video-asset-1",
          },
        }),
        env(
          2,
          "lifecycle",
          {
            type: "lifecycle",
            status: "error",
            authSource: "user_subscription",
            provider: "claude",
            errorCode: "account_in_use",
          },
          "env-1",
        ),
      ],
      null,
      "claude-sonnet-5",
      false,
      false,
      undefined,
      undefined,
      false,
      { taskId: "task-1", onRetrySent: (result) => retryResults.push(result) },
    );

    expect(container.textContent).toContain("A personal Claude account is already in use");
    const studioRetry = Array.from(container.querySelectorAll("button")).find((button) =>
      button.textContent?.startsWith("Retry with "),
    );
    expect(studioRetry).toBeInstanceOf(HTMLButtonElement);
    await act(async () => {
      (studioRetry as HTMLButtonElement).click();
      // The retry is sent after async session work; poll for it instead of one
      // macrotask, which lost the race on a loaded CI runner.
      const deadline = Date.now() + 1_000;
      while (!requests.some((request) => request.url.includes("/agent/message")) && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
    });
    const retryRequest = requests.find((request) => request.url.includes("/agent/message"));
    // Name the timeout, rather than surfacing it as a body mismatch on undefined.
    expect(retryRequest).toBeDefined();
    expect(retryRequest?.body).toEqual({
      task_id: "task-1",
      content: "Build it",
      auth_source: "studio",
      retry_of_message_id: "env-1",
    });
    expect(retryRequest?.headers.get("Idempotency-Key")).toBe("provider-auth-retry:studio:env-1");
    expect(retryResults).toHaveLength(1);
    expect(retryResults[0]).toMatchObject({
      sessionId: "session-2",
      messageId: "retry-1",
      content: "Build it",
      queued: false,
      attachments: [{ type: "file", fileId: "file-1", name: "brief.pdf", mimeType: "application/pdf" }],
      idempotencyKey: "provider-auth-retry:studio:env-1",
      freshAttempt: true,
    });
    globalThis.fetch = originalFetch;
  });

  it("shows personal provider limits as one ordinary provider message", () => {
    const stillRunning = resolveAgentSessionDisplayState({
      fallbackStatus: null,
      sessionStatus: "running",
      initialStatus: null,
    });
    const cases = [
      {
        provider: "claude" as const,
        label: "Anthropic",
      },
      {
        provider: "codex" as const,
        label: "OpenAI",
      },
    ];

    for (const row of cases) {
      if (mountedRoot) {
        act(() => mountedRoot?.unmount());
        mountedRoot = null;
      }
      useChatSessionStore.getState().reset();
      const container = renderChat(
        [
          env(1, "message", { type: "message", role: "user", text: "Build it" }),
          env(2, "error", {
            type: "error",
            message: "  429 quota exhausted\n  ",
            recoverable: false,
            provider: row.provider,
          }),
          env(3, "lifecycle", {
            type: "lifecycle",
            status: "error",
            authSource: "user_subscription",
            provider: row.provider,
            errorCode: "provider_limit",
          }),
        ],
        null,
        "gpt-6.1-terra",
        false,
        false,
        undefined,
        [],
        false,
        { displayState: stillRunning },
      );

      expect(container.querySelectorAll('[data-testid="provider-error-message"]')).toHaveLength(1);
      expect(container.textContent).toContain(row.label);
      expect(container.textContent).toContain("  429 quota exhausted\n  ");
      expect(container.querySelector('a[href="/settings/models#ai-accounts"]')).toBeNull();
      expect(container.querySelector(".agent-activity-dots")).toBeNull();
      expect(container.textContent).not.toContain("GPT-6.1 Terra");
      expect(container.textContent).not.toContain("Getting started");
      expect(container.textContent).not.toContain("Try again");
      expect(container.textContent).not.toContain("Retry with ");
    }
  });

  it("shows provider-reported auth errors as ordinary provider messages", () => {
    const container = renderChat(
      [
        env(1, "message", { type: "message", role: "user", text: "Build it" }),
        env(2, "error", {
          type: "error",
          message: "401 access token expired",
          recoverable: false,
          provider: "codex",
        }),
        env(
          3,
          "lifecycle",
          {
            type: "lifecycle",
            status: "error",
            authSource: "user_subscription",
            provider: "codex",
            errorCode: "auth_expired",
          },
          "env-1",
        ),
      ],
      null,
      "gpt-6.1-terra",
      false,
      false,
      undefined,
      undefined,
      false,
      { taskId: "task-1", onRetrySent: () => undefined },
    );

    expect(container.querySelectorAll('[data-testid="provider-error-message"]')).toHaveLength(1);
    expect(container.textContent).toContain("OpenAI");
    expect(container.textContent).toContain("401 access token expired");
    expect(Array.from(container.querySelectorAll("button")).some((button) => button.textContent === "Try again")).toBe(
      false,
    );
    expect(
      Array.from(container.querySelectorAll("button")).some((button) => button.textContent?.startsWith("Retry with ")),
    ).toBe(false);
    expect(container.querySelector('a[href="/settings/models#ai-accounts"]')).toBeNull();
  });

  // Provider-reported too, yet unlike a limit or an expired login the account is parked,
  // so the provider's text alone leaves the reader with nothing they can act on.
  it("keeps the organization-block card under the provider's own text", () => {
    const container = renderChat(
      [
        env(1, "message", { type: "message", role: "user", text: "Build it" }),
        env(2, "error", {
          type: "error",
          message:
            "Your organization has disabled Claude subscription access for Claude Code · Use an Anthropic API key instead, or ask your admin to enable access",
          recoverable: false,
          provider: "claude",
        }),
        env(
          3,
          "lifecycle",
          {
            type: "lifecycle",
            status: "error",
            authSource: "user_subscription",
            provider: "claude",
            errorCode: "org_access_disabled",
          },
          "env-1",
        ),
      ],
      null,
      "claude-sonnet-5",
      false,
      false,
      undefined,
      undefined,
      false,
      { taskId: "task-1", onRetrySent: () => undefined },
    );

    expect(container.querySelectorAll('[data-testid="provider-error-message"]')).toHaveLength(1);
    expect(container.textContent).toContain("Your organization has disabled Claude subscription access");
    expect(container.textContent).toContain("A personal Claude account's organization blocks Claude Code");
    const buttons = Array.from(container.querySelectorAll("button")).map((button) => button.textContent);
    expect(buttons.some((text) => text?.startsWith("Retry with "))).toBe(true);
    expect(buttons).not.toContain("Try again");
    expect(container.querySelector('a[href="/settings/models#ai-accounts"]')?.textContent).toBe(
      "Manage in Models settings",
    );
  });

  // The rows the worker writes when a runner turn needs the current terms (the
  // pre-turn refusal: an error line plus the terminal lifecycle that names the
  // owner's provider and no funding source). The lifecycle must become the card.
  it("renders a runner-terms refusal as the provider-auth card with the Agent Settings link", () => {
    const container = renderChat(
      [
        env(1, "message", { type: "message", role: "user", text: "Build it" }),
        env(2, "error", { type: "error", message: "Review and accept the latest account terms.", recoverable: true }),
        env(
          3,
          "lifecycle",
          { type: "lifecycle", status: "error", provider: "claude", errorCode: "risk_ack_required" },
          "env-1",
        ),
      ],
      null,
      "claude-sonnet-5",
      false,
      false,
      undefined,
      undefined,
      false,
      { taskId: "task-1", onRetrySent: () => undefined },
    );

    expect(container.querySelector('[role="alert"]')?.textContent).toContain(
      "A personal Claude account needs updated terms",
    );
    expect(container.querySelector('a[href="/settings/models#ai-accounts"]')?.textContent).toBe(
      "Manage in Models settings",
    );
    const buttons = Array.from(container.querySelectorAll("button")).map((button) => button.textContent);
    expect(buttons).not.toContain("Try again");
    expect(buttons.some((text) => text?.startsWith("Retry with "))).toBe(false);
  });
});

describe("AgentChatView reasoning disclosures", () => {
  it("renders and consumes the Work Previews supplied by its page owner", () => {
    const storedEnvelopes = [
      env(1, "message", { type: "message", role: "user", text: "Build it" }),
      env(2, "thinking", { type: "thinking", text: "Store-derived narration must not render." }),
      env(3, "lifecycle", { type: "lifecycle", status: "running" }),
    ];
    const suppliedPreviews = buildTurnWorkPreviews([
      storedEnvelopes[0] as AgentEventEnvelope,
      env(2, "thinking", { type: "thinking", text: "Page-owned narration renders once." }),
      storedEnvelopes[2] as AgentEventEnvelope,
    ]);

    const container = renderChat(storedEnvelopes, null, "claude-sonnet-5", false, false, undefined, suppliedPreviews);

    expect(container.textContent).toContain("Page-owned narration renders once.");
    expect(container.textContent).not.toContain("Store-derived narration must not render.");
    expect(container.querySelectorAll('[data-work-preview-id="work-preview:env-1"]')).toHaveLength(1);
  });

  it("renders one stable, human-labeled Work Preview for the active root turn", async () => {
    const container = renderChat([
      env(1, "message", { type: "message", role: "user", text: "Build it" }),
      env(2, "thinking", { type: "thinking", text: "Reviewing the current implementation." }),
      env(3, "tool_use", { type: "tool_use", toolName: "Read", toolUseId: "tool-1", input: {} }),
      env(4, "lifecycle", { type: "lifecycle", status: "running" }),
    ]);

    const first = container.querySelector('[data-work-preview-id="work-preview:env-1"]');
    expect(first).not.toBeNull();
    expect(container.textContent).toContain("Working");
    expect(container.textContent).toContain("Reviewing the current implementation.");
    expect(container.textContent).toContain("Reviewed 1 file");
    expect(container.textContent).not.toContain("Reasoning");
    expect(first?.textContent).toContain("Behind the scenes");

    act(() => {
      useChatSessionStore
        .getState()
        .appendEnvelope(env(5, "thinking", { type: "thinking", text: "Tracing the next dependency." }));
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    expect(container.querySelector('[data-work-preview-id="work-preview:env-1"]')).toBe(first);
    expect(container.textContent).toContain("Tracing the next dependency.");
  });

  it("keeps streaming, error, and fallback content out of the sole atomic Work Preview announcer", async () => {
    const container = renderChat([
      env(1, "message", { type: "message", role: "user", text: "Build it" }),
      env(2, "thinking", { type: "thinking", text: "Reviewing private implementation details." }),
      env(3, "error", { type: "error", message: "Provider connection failed.", recoverable: true }),
      env(4, "model_fallback", {
        type: "model_fallback",
        trigger: "refusal",
        direction: "retry",
        originalModel: "model-a",
        fallbackModel: "model-b",
        category: "policy",
        explanation: "Continuing with the configured fallback.",
      }),
      env(5, "lifecycle", { type: "lifecycle", status: "running" }),
    ]);

    act(() => {
      useChatSessionStore.getState().appendMessageDelta({
        type: "message.delta",
        sessionId: "session-1",
        messageId: "streaming-live-region-check",
        textDelta: "Streamed response text must remain visually readable only.",
      });
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 5));
    });

    const log = container.querySelector('[role="log"]');
    expect(log?.getAttribute("aria-live")).toBe("off");
    const liveRegions = container.querySelectorAll(
      '[role="status"], [role="alert"], [aria-live="polite"], [aria-live="assertive"]',
    );
    expect(liveRegions).toHaveLength(1);
    expect(liveRegions[0]?.getAttribute("aria-atomic")).toBe("true");
    expect(liveRegions[0]?.textContent).toBe("");
    expect(liveRegions[0]?.textContent).not.toContain("private implementation");
    expect(liveRegions[0]?.textContent).not.toContain("Streamed response text");
    expect(liveRegions[0]?.textContent).not.toContain("Continuing with the configured fallback");
    expect(container.textContent).toContain("Streamed response text must remain visually readable only.");
    expect(container.textContent).not.toContain("Provider connection failed.");
    expect(container.textContent).toContain("Continuing with the configured fallback.");
  });

  it("seeds the first page-owned projection after replay without announcing stale completion", async () => {
    const container = installDom();
    useChatSessionStore.getState().setSessionId("session-1");
    mountedRoot = createRoot(container);
    const completedPreview = buildTurnWorkPreviews([
      env(1, "message", { type: "message", role: "user", text: "Build it" }),
      env(2, "thinking", { type: "thinking", text: "Reviewing the current implementation." }),
      env(3, "lifecycle", { type: "lifecycle", status: "idle" }),
    ])[0];
    if (!completedPreview) throw new Error("missing completed Work Preview fixture");

    const renderState = (
      loading: boolean,
      workPreviews: readonly TurnWorkPreview[],
      announcementReplayActive = loading,
    ) => {
      act(() => {
        mountedRoot?.render(
          <MemoryRouter>
            <TooltipProvider>
              <AgentChatViewTestHost
                currentUser={null}
                fallbackModel="claude-sonnet-5"
                suppliedWorkPreviews={workPreviews}
                loading={loading}
                announcementReplayActive={announcementReplayActive}
              />
            </TooltipProvider>
          </MemoryRouter>,
        );
      });
    };

    renderState(true, []);
    renderState(false, []);
    renderState(false, [completedPreview]);
    expect(container.querySelector('[role="status"]')?.textContent).toBe("");

    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 5));
    });
    expect(container.querySelector('[role="status"]')?.textContent).toBe("");

    renderState(false, [
      {
        ...completedPreview,
        status: "working",
        announcement: {
          stateKey: `${completedPreview.id}:working`,
          stateText: "Working",
          blockingText: null,
          blockingEventId: null,
        },
      },
    ]);
    expect(container.querySelector('[role="status"]')?.textContent).toBe("Working");
  });

  it("seeds warm cached history while replay remains active without flashing a skeleton", async () => {
    const container = installDom();
    useChatSessionStore.getState().setSessionId("session-1");
    mountedRoot = createRoot(container);
    const completedPreview = buildTurnWorkPreviews([
      env(1, "message", { type: "message", role: "user", text: "Build it" }),
      env(2, "thinking", { type: "thinking", text: "Reviewing the cached implementation." }),
      env(3, "lifecycle", { type: "lifecycle", status: "idle" }),
    ])[0];
    if (!completedPreview) throw new Error("missing cached Work Preview fixture");

    const renderState = (announcementReplayActive: boolean, workPreview: TurnWorkPreview) => {
      act(() => {
        mountedRoot?.render(
          <MemoryRouter>
            <TooltipProvider>
              <AgentChatViewTestHost
                currentUser={null}
                fallbackModel="claude-sonnet-5"
                suppliedWorkPreviews={[workPreview]}
                loading={false}
                announcementReplayActive={announcementReplayActive}
              />
            </TooltipProvider>
          </MemoryRouter>,
        );
      });
    };

    renderState(true, completedPreview);
    expect(container.querySelector('[aria-label="Loading chat history"]')).toBeNull();
    expect(container.querySelector('[role="status"]')?.textContent).toBe("");

    renderState(false, completedPreview);
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 5));
    });
    expect(container.querySelector('[role="status"]')?.textContent).toBe("");

    renderState(false, {
      ...completedPreview,
      status: "working",
      announcement: {
        stateKey: `${completedPreview.id}:working`,
        stateText: "Working",
        blockingText: null,
        blockingEventId: null,
      },
    });
    expect(container.querySelector('[role="status"]')?.textContent).toBe("Working");
  });

  it("redacts hostile narration secrets while keeping its path readable", () => {
    const container = renderChat([
      env(1, "message", { type: "message", role: "user", text: "Build it" }),
      env(2, "thinking", {
        type: "thinking",
        text: [
          "Reading `/Users/example/conductor/workspaces/somic/paramaribo-v1/ui/src/App.tsx` with api_key=secret-value-123.",
          "```json",
          String.raw`{"api_key":"prefix\\\"SECRET-SUFFIX","github_token":"prefix\\\\SECRET-TAIL"}`,
          "```",
          "Control marks: safe\u0085hidden\u202Etxt\u2066left\u2069.",
        ].join("\n"),
      }),
      env(3, "lifecycle", { type: "lifecycle", status: "running" }),
    ]);

    // A path outside the sandbox and scratch folders stays whole, however long.
    expect(container.textContent).toContain("/Users/example/conductor/workspaces/somic/paramaribo-v1/ui/src/App.tsx");
    expect(container.textContent).not.toContain("secret-value-123");
    expect(container.textContent).not.toContain("SECRET-SUFFIX");
    expect(container.textContent).not.toContain("SECRET-TAIL");
    expect(container.textContent).not.toMatch(/[\u0080-\u009F\u202A-\u202E\u2066-\u2069]/u);
    expect(container.textContent).toContain("[REDACTED]");
    expect(container.querySelector(".prose-reasoning-markdown code")?.textContent).toBe(
      "/Users/example/conductor/workspaces/somic/paramaribo-v1/ui/src/App.tsx",
    );
    expect(container.querySelector(".prose-reasoning-markdown pre code")?.textContent).toContain(
      '{"api_key":"[REDACTED]","github_token":"[REDACTED]"}',
    );
  });

  it("keeps consequential command evidence visible live and moves it into the completed disclosure", async () => {
    const container = renderChat([
      env(1, "message", { type: "message", role: "user", text: "Build it" }),
      env(2, "thinking", { type: "thinking", text: "Checking the build." }),
      env(3, "tool_use", { type: "tool_use", toolName: "Bash", toolUseId: "tool-1", input: { command: "bun test" } }),
      env(4, "tool_result", { type: "tool_result", toolUseId: "tool-1", output: "ok", isError: false }, "env-3"),
      env(5, "lifecycle", { type: "lifecycle", status: "running" }),
    ]);

    expect(container.textContent).toContain("bun test");
    act(() => {
      useChatSessionStore.getState().appendEnvelope(env(6, "lifecycle", { type: "lifecycle", status: "idle" }));
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    expect(container.textContent).toContain("Behind the scenes");
    expect(container.textContent).not.toContain("bun test");
    const trigger = Array.from(container.querySelectorAll("button")).find((button) =>
      button.textContent?.includes("Behind the scenes"),
    );
    act(() => (trigger as HTMLButtonElement).click());
    expect(container.textContent).toContain("bun test");
  });

  it("renders reasoning text as Markdown", () => {
    const container = renderChat([
      env(1, "message", { type: "message", role: "user", text: "Build it" }),
      env(2, "thinking", {
        type: "thinking",
        text: '**Inspecting workspace artifacts**\n\nReading `brief.md`.\n\n<script>alert("xss")</script>',
      }),
      env(3, "lifecycle", { type: "lifecycle", status: "running" }),
    ]);

    expect(container.querySelector("strong")?.textContent).toBe("Inspecting workspace artifacts");
    expect(container.querySelector("code")?.textContent).toBe("brief.md");
    expect(container.querySelector("script")).toBeNull();
    expect(container.textContent).toContain('<script>alert("xss")</script>');
    expect(container.textContent).not.toContain("**Inspecting workspace artifacts**");
  });

  it("opens reasoning workspace links with the chat file-preview policy", () => {
    const clicked = mock((_path: string) => undefined);
    const container = renderChat(
      [
        env(1, "message", { type: "message", role: "user", text: "Build it" }),
        env(2, "thinking", { type: "thinking", text: "Reading [the brief](brief.md)." }),
        env(3, "lifecycle", { type: "lifecycle", status: "running" }),
      ],
      null,
      "claude-sonnet-5",
      false,
      false,
      clicked,
    );

    const link = container.querySelector(".prose-reasoning-markdown a");
    expect(link?.getAttribute("href")).toEndWith("/api/agent/sessions/session-1/files/brief.md");
    const event = dispatchClick(link);
    expect(event.defaultPrevented).toBe(true);
    expect(clicked).toHaveBeenCalledWith("brief.md");
  });

  it("keeps fenced Markdown structurally valid inside the bounded narration budget", () => {
    const code = Array.from({ length: 12 }, (_, index) => `const line${index + 1} = ${index + 1};`).join("\n");
    const container = renderChat([
      env(1, "message", { type: "message", role: "user", text: "Build it" }),
      env(2, "thinking", { type: "thinking", text: `\`\`\`ts\n${code}\n\`\`\`` }),
      env(3, "lifecycle", { type: "lifecycle", status: "running" }),
    ]);

    expect(container.querySelector(".prose-reasoning-markdown pre code")?.textContent).toContain("const line7 = 7;");
    expect(container.querySelector(".prose-reasoning-markdown pre code")?.textContent).toContain("const line12 = 12;");
    expect(container.textContent).not.toContain("Show more");
  });

  it("preserves literal inline markers inside closed fences", () => {
    const prose = Array.from({ length: 160 }, () => "detail").join(" ");
    const container = renderChat([
      env(1, "message", { type: "message", role: "user", text: "Build it" }),
      env(2, "thinking", {
        type: "thinking",
        text: `\`\`\`ts\nconst marker = "\` **";\n\`\`\`\n\n${prose}`,
      }),
      env(3, "lifecycle", { type: "lifecycle", status: "running" }),
    ]);

    expect(container.querySelector(".prose-reasoning-markdown pre code")?.textContent).toContain(
      'const marker = "` **";',
    );
    const paragraphs = container.querySelectorAll(".prose-reasoning-markdown p");
    expect(paragraphs.item(paragraphs.length - 1)?.textContent).toEndWith("detail");
  });

  it("preserves emphasis markers inside closed inline code", () => {
    const prose = Array.from({ length: 160 }, () => "detail").join(" ");
    const container = renderChat([
      env(1, "message", { type: "message", role: "user", text: "Build it" }),
      env(2, "thinking", {
        type: "thinking",
        text: `Reading \`literal ** marker\` before ${prose}`,
      }),
      env(3, "lifecycle", { type: "lifecycle", status: "running" }),
    ]);

    expect(container.querySelector(".prose-reasoning-markdown code")?.textContent).toBe("literal ** marker");
    expect(container.querySelector(".prose-reasoning-markdown strong")).toBeNull();
    expect(container.querySelector(".prose-reasoning-markdown em")).toBeNull();
    expect(container.querySelector(".prose-reasoning-markdown p")?.textContent).toEndWith("detail");
  });

  it("renders a bounded italic narration span without exposing Markdown markers", () => {
    const container = renderChat([
      env(1, "message", { type: "message", role: "user", text: "Build it" }),
      env(2, "thinking", {
        type: "thinking",
        text: `*${Array.from({ length: 160 }, () => "detail").join(" ")}*`,
      }),
      env(3, "lifecycle", { type: "lifecycle", status: "running" }),
    ]);

    expect(container.querySelector(".prose-reasoning-markdown em")?.textContent).toEndWith("detail");
    expect(container.textContent).not.toContain("*detail");
  });

  it("renders one work preview per root turn and only the latest semantic narration live", () => {
    const container = renderChat([
      env(1, "message", { type: "message", role: "user", text: "Build it" }),
      env(2, "thinking", { type: "thinking", text: "Earlier turn reasoning." }),
      env(3, "message", { type: "message", role: "assistant", text: "First answer" }),
      env(4, "message", { type: "message", role: "user", text: "Continue" }),
      env(5, "thinking", { type: "thinking", text: "First current reasoning." }),
      env(6, "thinking", { type: "thinking", text: "Latest current reasoning." }),
      env(7, "lifecycle", { type: "lifecycle", status: "running" }),
    ]);

    expect(container.querySelectorAll("[data-work-preview-id]")).toHaveLength(2);
    expect(container.textContent).not.toContain("Earlier turn reasoning");
    expect(container.textContent).not.toContain("First current reasoning");
    expect(container.textContent).toContain("Latest current reasoning");
    expect(container.textContent).not.toContain("Reasoning");
  });

  it("uses assistant output instead of completed narration while revealing bounded work details on demand", () => {
    const container = renderChat([
      env(1, "message", { type: "message", role: "user", text: "Build it" }),
      env(2, "thinking", { type: "thinking", text: "Inspecting the current implementation." }),
      env(3, "tool_use", { type: "tool_use", toolName: "Read", toolUseId: "tool-1", input: {} }),
      env(4, "tool_result", { type: "tool_result", toolUseId: "tool-1", output: "ok", isError: false }, "env-3"),
      env(5, "thinking", { type: "thinking", text: "Applying the focused change." }),
      env(6, "message", { type: "message", role: "assistant", text: "Done" }),
      env(7, "lifecycle", { type: "lifecycle", status: "idle" }),
    ]);

    expect(container.textContent).not.toContain("Inspecting the current implementation");
    expect(container.textContent).not.toContain("Applying the focused change");

    const trigger = Array.from(container.querySelectorAll("button")).find((button) =>
      button.textContent?.includes("Behind the scenes"),
    );
    act(() => (trigger as HTMLButtonElement).click());

    expect(container.textContent).not.toContain("Applying the focused change");
    expect(container.textContent).not.toContain("Inspecting the current implementation");
    expect(container.textContent?.split("Done")).toHaveLength(2);
    expect(container.textContent).toContain("Reviewed files · 1");
    expect(container.querySelectorAll('[data-chat-reading-anchor-id*=":envelope:"]')).toHaveLength(1);
  });

  it("keeps the same work preview node while a turn transitions from live to completed", async () => {
    const container = renderChat([
      env(1, "message", { type: "message", role: "user", text: "Build it" }),
      env(2, "thinking", { type: "thinking", text: "Checking the implementation." }),
      env(3, "lifecycle", { type: "lifecycle", status: "running" }),
    ]);

    const preview = container.querySelector('[data-work-preview-id="work-preview:env-1"]');
    expect(preview).not.toBeNull();
    expect(container.textContent).toContain("Checking the implementation");

    act(() => {
      useChatSessionStore
        .getState()
        .appendEnvelope(env(4, "message", { type: "message", role: "assistant", text: "Done" }));
      useChatSessionStore.getState().appendEnvelope(env(5, "lifecycle", { type: "lifecycle", status: "idle" }));
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    expect(container.querySelector('[data-work-preview-id="work-preview:env-1"]')).toBe(preview);
    expect(container.textContent).not.toContain("Checking the implementation");
    const trigger = Array.from(container.querySelectorAll("button")).find((button) =>
      button.textContent?.includes("Behind the scenes"),
    );
    act(() => (trigger as HTMLButtonElement).click());
    expect(container.textContent).not.toContain("Checking the implementation");
    expect(container.textContent?.split("Done")).toHaveLength(2);
    expect(container.textContent).toContain("No routine activity to show.");
  });

  it("keeps prior completed work collapsed while a queued next turn gets its own preview", () => {
    const container = renderChat([
      env(1, "message", { type: "message", role: "user", text: "Build it" }),
      env(2, "thinking", { type: "thinking", text: "Prior reasoning." }),
      env(3, "message", { type: "message", role: "assistant", text: "Done" }),
      env(4, "message", { type: "message", role: "user", text: "One more change" }),
      env(5, "lifecycle", { type: "lifecycle", status: "queued" }),
    ]);

    expect(container.querySelectorAll("[data-work-preview-id]")).toHaveLength(2);
    expect(container.textContent).not.toContain("Prior reasoning");
    expect(container.textContent).toContain("Working");
    expect(container.textContent).toContain("Getting the work ready");
  });

  it("keeps current narration visible while awaiting user input", () => {
    const container = renderChat([
      env(1, "message", { type: "message", role: "user", text: "Build it" }),
      env(2, "thinking", { type: "thinking", text: "I need one detail." }),
      env(3, "lifecycle", { type: "lifecycle", status: "awaiting_user" }),
    ]);

    expect(container.textContent).toContain("Waiting for you");
    expect(container.textContent).toContain("I need one detail");
    expect(container.textContent).not.toContain("Reasoning");
  });

  it("shows durable-age background work while running and replaces it with the cleanup notice at a question", () => {
    const started = env(3, "sub_agent", {
      type: "sub_agent",
      kind: "started",
      subagentId: "background-build",
      agentName: "Build the preview",
    });
    started.createdAt = new Date(Date.now() - 12 * 60_000).toISOString();
    const container = renderChat([
      env(1, "message", { type: "message", role: "user", text: "Build it" }),
      env(2, "lifecycle", { type: "lifecycle", status: "running" }),
      started,
    ]);

    expect(container.textContent).toContain("Build the preview");
    expect(container.textContent).toContain("No completion reported · 12m");

    const ended = renderChat([
      env(1, "message", { type: "message", role: "user", text: "Build it" }),
      env(2, "lifecycle", { type: "lifecycle", status: "running" }),
      started,
      env(4, "lifecycle", { type: "lifecycle", status: "awaiting_user", failureStreak: "reset" }),
    ]);
    expect(ended.textContent).toContain(
      "1 background task was stopped when this turn ended. Ask the agent to start it again.",
    );
    expect(ended.textContent).not.toContain("No completion reported");
    expect(
      Array.from(ended.querySelectorAll('[role="status"]')).some(
        (node) =>
          node.textContent === "1 background task was stopped when this turn ended. Ask the agent to start it again.",
      ),
    ).toBe(true);
  });

  it("tells the person a Stop stopped the turn's background work, and how many", () => {
    const started = (seq: number, subagentId: string) =>
      env(seq, "sub_agent", { type: "sub_agent", kind: "started", subagentId, agentName: `Research ${subagentId}` });
    const container = renderChat([
      env(1, "message", { type: "message", role: "user", text: "Research both cities" }),
      env(2, "lifecycle", { type: "lifecycle", status: "running" }),
      started(3, "city-a"),
      started(4, "city-b"),
      env(5, "lifecycle", { type: "lifecycle", status: "interrupted" }),
    ]);
    expect(
      Array.from(container.querySelectorAll('[role="status"]')).some(
        (node) =>
          node.textContent ===
          "2 background tasks were stopped along with this turn. If you still need them, ask the agent to start them again.",
      ),
    ).toBe(true);
  });

  it("says why a subagent failed instead of a bare 'errored'", () => {
    const container = renderChat([
      env(1, "message", { type: "message", role: "user", text: "Fix the hero" }),
      env(2, "lifecycle", { type: "lifecycle", status: "running" }),
      env(3, "sub_agent", {
        type: "sub_agent",
        kind: "started",
        subagentId: "task-7",
        agentName: "Fix the hero section",
      }),
      env(4, "sub_agent", {
        type: "sub_agent",
        kind: "errored",
        subagentId: "task-7",
        agentName: "Fix the hero section",
        failureCause: "Edit tool failed: string to replace not found in styles.css",
      }),
      env(5, "lifecycle", { type: "lifecycle", status: "idle" }),
    ]);
    expect(container.textContent).toContain("Encountered 1 error");
    const trigger = Array.from(container.querySelectorAll("button")).find((button) =>
      button.textContent?.includes("Behind the scenes"),
    );
    act(() => trigger?.click());
    expect(container.textContent).toContain(
      "Fix the hero section errored: Edit tool failed: string to replace not found in styles.css",
    );
  });

  it("renders background-work cleanup exactly once on desktop and mobile surfaces", () => {
    const transcript = [
      env(1, "message", { type: "message", role: "user", text: "Build it" }),
      env(2, "lifecycle", { type: "lifecycle", status: "running" }),
      env(3, "sub_agent", {
        type: "sub_agent",
        kind: "started",
        subagentId: "background-build",
        agentName: "Build the preview",
      }),
      env(4, "lifecycle", { type: "lifecycle", status: "awaiting_user", failureStreak: "reset" }),
    ];

    const desktop = renderChat(transcript);
    expect(
      desktop.textContent?.match(
        /1 background task was stopped when this turn ended\. Ask the agent to start it again\./g,
      ),
    ).toHaveLength(1);
    expect(desktop.querySelector('[data-testid="mobile-tool-activity"]')).toBeNull();

    act(() => mountedRoot?.unmount());
    mountedRoot = null;
    useChatSessionStore.getState().reset();

    const mobile = renderChat(transcript, null, "claude-sonnet-5", false, false, undefined, undefined, false, {
      testMobileViewport: true,
    });
    expect(
      mobile.textContent?.match(
        /1 background task was stopped when this turn ended\. Ask the agent to start it again\./g,
      ),
    ).toHaveLength(1);
    expect(mobile.querySelectorAll('[data-testid="mobile-tool-activity"]')).toHaveLength(1);
  });

  it("keeps a Claude subagent's own work in the turn's card, not in a separate Behind the scenes list", () => {
    const transcript = [
      env(1, "message", { type: "message", role: "user", text: "Rename the runtime config" }),
      env(2, "lifecycle", { type: "lifecycle", status: "running" }),
      env(3, "sub_agent", {
        type: "sub_agent",
        kind: "started",
        subagentId: "toolu_task",
        agentName: "Map runtime config read/write paths",
      }),
      env(
        4,
        "tool_use",
        { type: "tool_use", toolName: "Bash", toolUseId: "child-bash", input: { command: "grep -rn somic.runtime ." } },
        null,
        "toolu_task",
      ),
      env(
        5,
        "thinking",
        { type: "thinking", text: "Tracing DEV_SERVER_CONFIG_FILE.", subagentId: "toolu_task" },
        null,
        "toolu_task",
      ),
      env(6, "message", { type: "message", role: "assistant", text: "Waiting on the reviewers." }),
      env(
        7,
        "tool_use",
        { type: "tool_use", toolName: "Bash", toolUseId: "child-bash-2", input: { command: "ls sandbox" } },
        null,
        "toolu_task",
      ),
    ];
    const separateActivityGroups = (container: HTMLElement) =>
      Array.from(container.querySelectorAll("button")).filter(
        (button) =>
          /Working on it|Behind the scenes/.test(button.textContent ?? "") && !button.closest("[data-work-preview-id]"),
      );

    const desktop = renderChat(transcript);
    expect(separateActivityGroups(desktop)).toHaveLength(0);
    expect(desktop.textContent).not.toContain("Tracing DEV_SERVER_CONFIG_FILE");
    expect(desktop.textContent).toContain("Waiting on the reviewers.");

    act(() => mountedRoot?.unmount());
    mountedRoot = null;
    useChatSessionStore.getState().reset();

    const mobile = renderChat(transcript, null, "claude-sonnet-5", false, false, undefined, undefined, false, {
      testMobileViewport: true,
    });
    expect(separateActivityGroups(mobile)).toHaveLength(0);
    expect(mobile.querySelectorAll('[data-testid="mobile-tool-activity"]')).toHaveLength(1);
  });
});

describe("AgentChatView phone reasoning card placement", () => {
  const mobile = { testMobileViewport: true } as const;
  // Document order through the element list: is `b` rendered after `a`?
  const follows = (a: Element | null, b: Element | null) => {
    const all = Array.from(document.querySelectorAll("*"));
    return Boolean(a && b) && all.indexOf(a as Element) < all.indexOf(b as Element);
  };

  it("keeps one card under the reply while it streams and after it is saved, without remounting", () => {
    const container = renderChat(
      [
        env(1, "message", { type: "message", role: "user", text: "Build it" }),
        env(2, "lifecycle", { type: "lifecycle", status: "running" }),
        env(3, "thinking", { type: "thinking", text: "Planning the page." }),
      ],
      null,
      "claude-sonnet-5",
      false,
      false,
      undefined,
      undefined,
      false,
      mobile,
    );
    const card = container.querySelector('[data-testid="mobile-tool-activity"]');
    expect(card?.getAttribute("data-activity-title")).toBe("Working on your request");

    act(() =>
      useChatSessionStore
        .getState()
        .appendMessageDelta({ sessionId: "session-1", messageId: "reply", textDelta: "Here is the plan" } as never),
    );
    const streaming = container.querySelector('[data-streaming-message-id="reply"]');
    expect(follows(streaming, container.querySelector('[data-testid="mobile-tool-activity"]'))).toBe(true);
    expect(container.querySelector('[data-testid="mobile-tool-activity"]')).toBe(card);

    act(() => {
      useChatSessionStore.getState().clearMessageDeltas("session-1");
      useChatSessionStore
        .getState()
        .appendEnvelopes([env(4, "message", { type: "message", role: "assistant", text: "Here is the plan" })]);
    });
    const reply = Array.from(container.querySelectorAll("p")).find((node) => node.textContent === "Here is the plan");
    expect(container.querySelectorAll('[data-testid="mobile-tool-activity"]')).toHaveLength(1);
    expect(follows(reply ?? null, container.querySelector('[data-testid="mobile-tool-activity"]'))).toBe(true);
    expect(container.querySelector('[data-testid="mobile-tool-activity"]')).toBe(card);
  });

  it("folds mid-turn activity into the one card below the reply and titles a finished turn as done", () => {
    const container = renderChat(
      [
        env(1, "message", { type: "message", role: "user", text: "Build it" }),
        env(2, "lifecycle", { type: "lifecycle", status: "running" }),
        env(3, "thinking", { type: "thinking", text: "Planning the page." }),
        env(4, "message", { type: "message", role: "assistant", text: "Starting now" }),
        env(5, "compact_boundary", {
          type: "compact_boundary",
          compactedThroughSeq: 3,
          summary: "Keep the plan.",
          trigger: "auto",
        }),
        env(6, "message", { type: "message", role: "assistant", text: "All done" }),
        env(7, "lifecycle", { type: "lifecycle", status: "idle" }),
      ],
      null,
      "claude-sonnet-5",
      false,
      false,
      undefined,
      undefined,
      false,
      mobile,
    );
    const cards = container.querySelectorAll('[data-testid="mobile-tool-activity"]');
    expect(cards).toHaveLength(1);
    expect(cards[0]?.getAttribute("data-activity-title")).toBe("Worked on your request");
    const lastReply = Array.from(container.querySelectorAll("p")).find((node) => node.textContent === "All done");
    expect(follows(lastReply ?? null, cards[0] ?? null)).toBe(true);
  });

  it("titles an answered question turn as done once the next turn starts", () => {
    const container = renderChat(
      [
        env(1, "message", { type: "message", role: "user", text: "Make a page" }),
        env(2, "lifecycle", { type: "lifecycle", status: "running" }),
        env(3, "thinking", { type: "thinking", text: "Need the product first." }),
        env(4, "message", { type: "message", role: "assistant", text: "What is the product?" }),
        env(5, "lifecycle", { type: "lifecycle", status: "awaiting_user" }),
        env(6, "message", { type: "message", role: "user", text: "A meditation app" }),
        env(7, "lifecycle", { type: "lifecycle", status: "running" }),
        env(8, "thinking", { type: "thinking", text: "Planning the page." }),
        env(9, "message", { type: "message", role: "assistant", text: "Here is the plan" }),
        env(10, "lifecycle", { type: "lifecycle", status: "idle" }),
      ],
      null,
      "claude-sonnet-5",
      false,
      false,
      undefined,
      undefined,
      false,
      mobile,
    );
    const titles = Array.from(container.querySelectorAll('[data-testid="mobile-tool-activity"]')).map((card) =>
      card.getAttribute("data-activity-title"),
    );
    expect(titles).toEqual(["Worked on your request", "Worked on your request"]);
  });
});

describe("AgentChatView live agent phase", () => {
  const user = env(1, "message", { type: "message", role: "user", text: "Find the logo" });
  const running = (providerInit = false) =>
    env(2, "lifecycle", {
      type: "lifecycle",
      status: "running",
      ...(providerInit
        ? {
            providerInit: {
              provider: "claude" as const,
              toolCount: 3,
              toolNames: [],
              mcpServerCount: 0,
              mcpServerNames: [],
            },
          }
        : {}),
    });

  /** The running turn as the app shows it: the desktop summary dock, or the phone card. */
  function startRunningTurn(options: { providerInit?: boolean; mobile?: boolean } = {}): HTMLElement {
    const envelopes = [user, running(options.providerInit)];
    if (options.mobile) {
      return renderChat(envelopes, null, "claude-sonnet-5", false, false, undefined, undefined, false, {
        testMobileViewport: true,
      });
    }
    const root = installDom(false);
    useChatSessionStore.getState().setSessionId("session-1");
    useChatSessionStore.getState().appendEnvelopes(envelopes);
    mountedRoot = createRoot(root);
    act(() => {
      mountedRoot?.render(
        <MemoryRouter>
          <TooltipProvider>
            <DesktopReasoningWorkspace enabled activePreviewId={`work-preview:${user.id}`} runningLabel="Working">
              <AgentChatViewTestHost currentUser={null} fallbackModel="claude-sonnet-5" canEditTask />
            </DesktopReasoningWorkspace>
          </TooltipProvider>
        </MemoryRouter>,
      );
    });
    return root;
  }
  const live = (activity: { phase: "thinking" } | { phase: "tool"; toolName: string }, turnId = user.id) =>
    act(() =>
      useChatSessionStore
        .getState()
        .setLiveActivity({ type: "agent.activity", sessionId: "session-1", turnId, ...activity }),
    );
  const nowLine = (container: HTMLElement) =>
    container.querySelector('[data-testid="live-activity-card"]')?.textContent ?? "";

  for (const mobile of [false, true]) {
    const viewport = mobile ? "phone" : "desktop";

    it(`the running turn's summary says Thinking, then the started tool, from the live stream (${viewport})`, () => {
      const container = startRunningTurn({ mobile });
      // A running row already owns the turn's summary card, so the live phase must reach that card.
      expect(container.querySelector('[data-testid="live-activity-card"]')).not.toBeNull();
      expect(nowLine(container)).toContain("Getting started");

      live({ phase: "thinking" });
      expect(nowLine(container)).toContain("Thinking");
      expect(nowLine(container)).not.toContain("Getting started");

      live({ phase: "tool", toolName: "Grep" });
      expect(nowLine(container)).toContain("Searching the code");
    });

    it(`the summary says Agent ready once the CLI's init row lands (${viewport})`, () => {
      const container = startRunningTurn({ providerInit: true, mobile });
      expect(nowLine(container)).toContain("Agent ready");
      expect(nowLine(container)).not.toContain("Getting started");
    });
  }

  it("a started tool keeps its wording when the finished thinking row lands just after it", () => {
    const container = startRunningTurn();
    live({ phase: "thinking" });
    live({ phase: "tool", toolName: "Write" });
    act(() =>
      useChatSessionStore.getState().appendEnvelope(env(3, "thinking", { type: "thinking", text: "Plan the page" })),
    );
    expect(nowLine(container)).toContain("Editing files");

    act(() =>
      useChatSessionStore.getState().appendEnvelope(
        env(4, "tool_use", {
          type: "tool_use",
          toolName: "Write",
          toolUseId: "toolu_1",
          input: { file_path: "index.html" },
        }),
      ),
    );
    // The durable call takes over: the card names the file it is writing.
    expect(nowLine(container)).toContain("Editing index.html");
  });

  it("a started tool keeps its wording when the short text written before it lands just after it", () => {
    const container = startRunningTurn();
    live({ phase: "tool", toolName: "Write" });
    act(() =>
      useChatSessionStore
        .getState()
        .appendEnvelope(env(3, "message", { type: "message", role: "assistant", text: "Creating the page now." })),
    );
    expect(nowLine(container)).toContain("Editing files");
  });

  it("a phase from another turn changes nothing", () => {
    const container = startRunningTurn();
    live({ phase: "thinking" }, "env-0");
    expect(nowLine(container)).toContain("Getting started");
  });
});

describe("AgentChatView empty + loading states", () => {
  it("keeps streaming generated-image mentions card-free", async () => {
    const container = renderChat([
      env(1, "message", { type: "message", role: "user", text: "Create an image" }),
      env(2, "lifecycle", { type: "lifecycle", status: "running" }),
    ]);

    act(() => {
      useChatSessionStore.getState().appendMessageDelta({
        type: "message.delta",
        sessionId: "session-1",
        messageId: "streaming-image",
        textDelta: "`images/hero.png`",
      });
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 5));
    });

    expect(container.querySelector("[data-streaming-message-id='streaming-image']")).not.toBeNull();
    expect(container.querySelector('button[aria-label="Open hero.png full screen"]')).toBeNull();
  });

  it("renders streamed assistant text and lets the durable message supersede it", async () => {
    const container = renderChat([
      env(1, "message", { type: "message", role: "user", text: "Say hello" }),
      env(2, "lifecycle", { type: "lifecycle", status: "running" }),
    ]);

    act(() => {
      useChatSessionStore.getState().appendMessageDelta({
        type: "message.delta",
        sessionId: "session-1",
        messageId: "provider-message-1",
        textDelta: "H",
      });
    });
    expect(container.textContent).toContain("H");

    act(() => {
      useChatSessionStore.getState().appendMessageDelta({
        type: "message.delta",
        sessionId: "session-1",
        messageId: "provider-message-1",
        textDelta: "el",
      });
      useChatSessionStore.getState().appendMessageDelta({
        type: "message.delta",
        sessionId: "session-1",
        messageId: "provider-message-1",
        textDelta: "lo",
      });
    });
    // The markdown subtree is rAF-coalesced, so a same-frame burst does not
    // reparse partial markdown for each delta.
    expect(container.textContent).not.toContain("Hello");
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 5));
    });

    expect(container.textContent).toContain("Hello");
    expect(container.querySelector("[data-streaming-message-id='provider-message-1']")).not.toBeNull();

    act(() => {
      useChatSessionStore.getState().appendEnvelope(
        env(3, "message", {
          type: "message",
          role: "assistant",
          text: "Hello",
          messageId: "provider-message-1",
        }),
      );
    });

    expect(container.querySelector("[data-streaming-message-id='provider-message-1']")).toBeNull();
    expect(container.textContent?.match(/Hello/g)).toHaveLength(1);
  });

  it("shows non-project absolute and traversal paths unchanged while assistant text is streaming", async () => {
    const container = renderChat([
      env(1, "message", { type: "message", role: "user", text: "Inspect it" }),
      env(2, "lifecycle", { type: "lifecycle", status: "running" }),
    ]);

    act(() => {
      useChatSessionStore.getState().appendMessageDelta({
        type: "message.delta",
        sessionId: "session-1",
        messageId: "streaming-private-path",
        textDelta: "Found /etc/passwd, ../private.txt, and %2e%2e/private.env",
      });
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 5));
    });

    expect(container.textContent).toContain("Found /etc/passwd, ../private.txt, and %2e%2e/private.env");
    expect(container.textContent).not.toContain("[internal path hidden]");
  });

  it("shows the loading skeleton (not the empty copy) while history is replaying", () => {
    const container = renderChat([], null, "claude-opus-4-8[1m]", true);

    expect(container.querySelector('[aria-label="Loading chat history"]')).not.toBeNull();
    expect(container.textContent).not.toContain("No messages yet");
  });

  it("renders no empty-state copy when there are no messages and replay is complete", () => {
    const container = renderChat([], null, "claude-opus-4-8[1m]", false);

    expect(container.textContent).toBe("");
    expect(container.querySelector('[aria-label="Loading chat history"]')).toBeNull();
  });
});

describe("AgentChatView compaction activity", () => {
  it("renders a live 'Compacting context' activity row while a manual compaction is in flight", () => {
    const container = renderChat(
      [
        env(1, "message", { type: "message", role: "user", text: "Build it" }),
        env(2, "message", { type: "message", role: "assistant", text: "Done." }),
        env(3, "lifecycle", { type: "lifecycle", status: "idle" }),
      ],
      null,
      "claude-opus-4-8[1m]",
      false,
      true,
    );

    expect(container.querySelector('[aria-label="Compacting context"]')).not.toBeNull();
    expect(container.textContent).toContain("Compacting context");
  });

  it("does not render the compaction activity row when no compaction is in flight", () => {
    const container = renderChat(
      [
        env(1, "message", { type: "message", role: "user", text: "Build it" }),
        env(2, "message", { type: "message", role: "assistant", text: "Done." }),
        env(3, "lifecycle", { type: "lifecycle", status: "idle" }),
      ],
      null,
      "claude-opus-4-8[1m]",
      false,
      false,
    );

    expect(container.querySelector('[aria-label="Compacting context"]')).toBeNull();
    expect(container.textContent).not.toContain("Compacting context");
  });

  it("renders one durable receipt with immutable estimates and a labeled recap disclosure", () => {
    const boundary = env(7, "compact_boundary", {
      type: "compact_boundary",
      compactedThroughSeq: 2,
      summary: "Keep the chosen architecture. Next, validate the UI.",
      trigger: "manual",
    });
    const container = renderChat([
      env(1, "message", { type: "message", role: "user", text: "First request with some context." }),
      env(2, "message", { type: "message", role: "assistant", text: "First response with decisions." }),
      env(3, "message", { type: "message", role: "user", text: "Preserve this recent request." }),
      env(4, "message", { type: "message", role: "assistant", text: "Preserve this recent response." }),
      env(5, "message", { type: "message", role: "user", text: "Another recent request." }),
      env(6, "message", { type: "message", role: "assistant", text: "Another recent response." }),
      boundary,
      env(8, "lifecycle", { type: "lifecycle", status: "idle" }),
    ]);

    expect(container.querySelectorAll('[aria-label="Context compacted"]')).toHaveLength(1);
    expect(container.querySelectorAll('[aria-live="polite"]')).toHaveLength(1);
    expect(container.textContent).toContain("Manual");
    expect(container.querySelector('[aria-label="Context compacted"] time')?.outerHTML).toContain(boundary.createdAt);
    expect(container.textContent).toContain("Before:");
    expect(container.textContent).toContain("After:");

    const trigger = Array.from(container.querySelectorAll("button")).find((button) =>
      button.textContent?.includes("View recap"),
    );
    act(() => trigger?.click());
    expect(container.querySelector('section[aria-label="Context compaction recap"]')?.textContent).toContain(
      "Keep the chosen architecture.",
    );

    act(() => useChatSessionStore.getState().appendEnvelope(boundary));
    expect(container.querySelectorAll('[aria-label="Context compacted"]')).toHaveLength(1);
  });
});

describe("renderSafeMarkdownNode ordered-list ordinals", () => {
  // The generic sanitizer strips every attribute; <ol start> / <li value> must
  // be re-applied explicitly or the chat re-numbers every ordered list from 1
  // (the 1,1,1 bug). These build nodes via document.createElement rather than
  // DOMParser because linkedom's DOMParser nodes fail `instanceof Element`.
  const ctx = { sessionId: null, onFileClick: undefined };

  function renderOl(items: { value: string }[], start: string): string {
    installDom();
    const ol = document.createElement("ol");
    ol.setAttribute("start", start);
    for (const item of items) {
      const li = document.createElement("li");
      li.setAttribute("value", item.value);
      li.textContent = "x";
      ol.appendChild(li);
    }
    return renderToString(renderSafeMarkdownNode(ol, "k", ctx));
  }

  it("passes <ol start> and <li value> through the sanitizer", () => {
    const html = renderOl([{ value: "1" }, { value: "2" }, { value: "3" }], "1");
    expect(html).toContain('start="1"');
    expect(html).toContain('value="1"');
    expect(html).toContain('value="2"');
    expect(html).toContain('value="3"');
  });

  it("preserves a non-1 starting ordinal", () => {
    const html = renderOl([{ value: "3" }, { value: "4" }], "3");
    expect(html).toContain('start="3"');
    expect(html).toContain('value="3"');
    expect(html).toContain('value="4"');
  });

  it("drops non-numeric and negative ordinals instead of forwarding them", () => {
    installDom();
    const ol = document.createElement("ol");
    ol.setAttribute("start", "not-a-number");
    const li = document.createElement("li");
    li.setAttribute("value", "-5");
    li.textContent = "x";
    ol.appendChild(li);
    const html = renderToString(renderSafeMarkdownNode(ol, "k", ctx));
    expect(html).not.toContain("start=");
    expect(html).not.toContain("value=");
  });
});
