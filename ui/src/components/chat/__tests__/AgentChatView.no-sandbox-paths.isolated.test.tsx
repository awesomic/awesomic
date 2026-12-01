import { afterEach, describe, expect, it, mock } from "bun:test";
import { parseHTML } from "linkedom";
import { act, createContext, createElement, forwardRef, type ReactNode, useContext } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import type { AgentEventEnvelope, AgentEventPayload } from "../../../api/agent-session";

// Runs in its own process in the per-file UI sweep: it replaces the shared UI kit's Drawer with
// an inline double, and a module mock outlives its file in a shared test process, so sibling suites
// would render that double too.
// Loaded here, not at the top: a shared test process must not load the app's modules before a
// sibling suite mocks them.
const { AGENT_MESSAGE_DELTA_EVENT } = await import("../../../api/agent-session");
const { resolveAgentSessionDisplayState } = await import("../../../lib/agent-session-display-state");
const { buildTurnWorkPreviews } = await import("../../../lib/turn-work-preview");
const { useChatSessionStore } = await import("../../../stores/chat-session-store");
const uiComponents = await import("../../ui");
const { TooltipProvider } = uiComponents;
function MockConfirmDialog({ open }: { open: boolean }) {
  return open ? createElement("div", { "data-testid": "confirm-dialog" }) : null;
}

// vaul's Drawer does not mount in linkedom; an inline double keeps the Summary sheet's real content assertable.
const DrawerState = createContext<{ open: boolean; setOpen: (open: boolean) => void }>({
  open: false,
  setOpen: () => {},
});
function MockDrawer({
  open,
  onOpenChange,
  children,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  children: ReactNode;
}) {
  return createElement(DrawerState.Provider, { value: { open, setOpen: onOpenChange } }, children);
}
const MockDrawerTrigger = forwardRef<
  HTMLButtonElement,
  { children: ReactNode; className?: string; onClick?: () => void }
>(function MockDrawerTrigger({ children, className, onClick }, ref) {
  const { setOpen } = useContext(DrawerState);
  return createElement(
    "button",
    {
      ref,
      type: "button",
      className,
      onClick: () => {
        onClick?.();
        setOpen(true);
      },
    },
    children,
  );
});
function MockDrawerContent({ children, ...props }: { children: ReactNode } & Record<string, unknown>) {
  const { open } = useContext(DrawerState);
  const sheet = props["data-mobile-tool-activity-sheet"];
  return open ? createElement("div", { "data-mobile-tool-activity-sheet": sheet }, children) : null;
}
function MockPassThrough({ children }: { children?: ReactNode }) {
  return createElement("div", null, children);
}

const mockedUi = {
  ...uiComponents,
  ConfirmDialog: MockConfirmDialog,
  Drawer: MockDrawer,
  DrawerTrigger: MockDrawerTrigger,
  DrawerContent: MockDrawerContent,
  DrawerHeader: MockPassThrough,
  DrawerTitle: MockPassThrough,
  DrawerDescription: MockPassThrough,
  DrawerClose: MockPassThrough,
};
mock.module("@/assets/provider-logos/claude-code.svg", () => ({ default: "claude-code.svg" }));
mock.module("@/assets/provider-logos/codex.svg", () => ({ default: "codex.svg" }));
mock.module("@/assets/provider-logos/opencode.svg", () => ({ default: "opencode.svg" }));
mock.module("@/components/ui", () => mockedUi);
mock.module("../../ui", () => mockedUi);
mock.module("sonner", () => ({ toast: { success: mock(() => undefined), error: mock(() => undefined) } }));

const { AgentChatView } = await import("../AgentChatView");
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

function installDom(phone: boolean): HTMLElement {
  const { window } = parseHTML('<!doctype html><html><body><div id="root"></div></body></html>');
  const globals = globalThis as unknown as Record<string, unknown>;
  for (const key of ["window", "document", "HTMLElement", "HTMLButtonElement", "Element", "Node", "DOMParser"]) {
    globals[key] = key === "window" ? window : (window as unknown as Record<string, unknown>)[key];
  }
  globals.navigator = window.navigator;
  globals.getComputedStyle = () => ({ animationName: "none" });
  globals.requestAnimationFrame = (callback: () => void) => setTimeout(callback, 0);
  globals.cancelAnimationFrame = (id: number) => clearTimeout(id);
  (window as unknown as { matchMedia: unknown }).matchMedia = () => ({
    matches: phone,
    addEventListener() {},
    removeEventListener() {},
  });
  const rootElement = window.document.getElementById("root");
  if (!rootElement) throw new Error("missing test root");
  return rootElement as unknown as HTMLElement;
}

const PROJECT = "/vercel/sandbox/artifacts/projects/3d72c41b-5c04-4b74-ae01-2f541cc4e24d";
const CONTEXT = "/vercel/sandbox/artifacts/.somic-chat-contexts/3d72c41b-5c04-4b74-ae01-2f541cc4e24d/chat-a";
const TURNS = "/vercel/sandbox/artifacts/.somic-agent-turns/9b2e4c1a-1111-4111-8111-111111111111";
const TRACEBACK = [
  "Traceback (most recent call last):",
  `  File "${PROJECT}/tools/build.py", line 12, in main`,
  `  File "${CONTEXT}/run.py", line 3, in <module>`,
  `  File "/vercel/sandbox/.somic-cache/python/lib/site.py", line 88, in load`,
  `FileNotFoundError: [Errno 2] No such file or directory: '${TURNS}/.claude/tool-results/out.json'`,
  // Node and Vite stack frames name files by file:// URL.
  `    at render (file://${PROJECT}/ui/src/a.tsx:12:3)`,
  "    at file:///vercel/sandbox/.somic-cache/node_modules/vite/dist/node/chunks/dep.js:88:10",
].join("\n");
const AGENT_COMMAND = `cd ${PROJECT} && bun test ${PROJECT}/ui/src/a.test.ts --watch`;
const SHELL_AGENT_COMMAND = `S=${PROJECT}; cd $S && python3 $S/scripts/render_act.py --act 1`;

let seq = 0;
function envelope(content: AgentEventPayload, parentId: string | null = null): AgentEventEnvelope {
  seq += 1;
  return {
    id: `env-${seq}`,
    sessionId: "session-1",
    seq,
    role: content.type === "message" ? content.role : content.type === "tool_result" ? "tool" : "system",
    messageType: content.type,
    content,
    parentId,
    subagentId: null,
    createdAt: new Date(Date.UTC(2026, 9, 19, 9, 0, seq)).toISOString(),
  };
}

function toolPair(
  toolName: string,
  input: Record<string, unknown>,
  output: unknown,
  isError = false,
): AgentEventEnvelope[] {
  const use = envelope({ type: "tool_use", toolName, toolUseId: `call-${seq + 1}`, input });
  if (use.content.type !== "tool_use") throw new Error("tool fixture");
  if (output === undefined) return [use];
  return [use, envelope({ type: "tool_result", toolUseId: use.content.toolUseId, output, isError }, use.id)];
}

/** A finished turn and a running one, both full of machine paths in every field the chat shows. */
function sandboxTranscript(): AgentEventEnvelope[] {
  seq = 0;
  return [
    envelope({ type: "message", role: "user", text: "Fix the build" }),
    envelope({ type: "lifecycle", status: "running" }),
    envelope({
      type: "thinking",
      text: `I'll read \`${PROJECT}/ui/src/a.tsx\` and the notes in ${CONTEXT}/notes.md.`,
    }),
    ...toolPair("Read", { file_path: `${PROJECT}/ui/src/a.tsx` }, `${PROJECT}/ui/src/a.tsx: 12 lines`),
    ...toolPair("Bash", { command: `cd ${PROJECT} && python3 tools/build.py` }, TRACEBACK, true),
    ...toolPair("Grep", { pattern: "render", path: `${PROJECT}/ui/src` }, `${PROJECT}/ui/src/b.tsx:3: render()`),
    ...toolPair(
      "Task",
      { description: `Audit ${PROJECT}/ui/src paths`, prompt: `Look at ${PROJECT}`, subagent_type: "Explore" },
      `Done in ${TURNS}/out.md`,
    ),
    envelope({ type: "sub_agent", kind: "completed", agentName: AGENT_COMMAND, subagentId: "toolu_01AbCdEfGh" }),
    envelope({
      type: "sub_agent",
      kind: "errored",
      agentName: "",
      subagentId: "toolu_02FailedAgent",
      failureCause: `ENOENT: no such file '${PROJECT}/ui/src/missing.ts'`,
    }),
    envelope({ type: "tool_summary", summary: `Edited ${PROJECT}/ui/src/a.tsx and ${CONTEXT}/notes.md` }),
    envelope({ type: "error", message: `Command failed:\n${TRACEBACK}`, recoverable: true, provider: "claude" }),
    envelope({
      type: "message",
      role: "assistant",
      text: `Fixed \`${PROJECT}/ui/src/a.tsx\`; logs in ${TURNS}/.claude/projects/x/tool-results/b3hlwiwl4.txt.`,
    }),
    envelope({ type: "lifecycle", status: "idle" }),
    envelope({ type: "message", role: "user", text: "Now run the checks" }),
    envelope({ type: "lifecycle", status: "running" }),
    envelope({
      type: "thinking",
      text: `Running the suite from ${PROJECT}/ui with /tmp/pytest-of-root/pytest-12/x/out.json.`,
    }),
    ...toolPair(
      "TodoWrite",
      {
        todos: [
          { content: `Fix ${PROJECT}/ui/src/a.tsx`, status: "completed", activeForm: "Fixing a.tsx" },
          { content: "Run checks", status: "in_progress", activeForm: `Running checks in ${PROJECT}/ui` },
        ],
      },
      "ok",
    ),
    ...toolPair("Task", { description: "Explore chat renderers", prompt: `Read ${PROJECT}` }, undefined),
    envelope({ type: "sub_agent", kind: "started", agentName: "Explore chat renderers", subagentId: "sub-1" }),
    envelope({ type: "sub_agent", kind: "started", agentName: AGENT_COMMAND, subagentId: "sub-2" }),
    envelope({ type: "sub_agent", kind: "started", agentName: `${CONTEXT}/agents/review.md`, subagentId: "sub-3" }),
    // A background shell Claude names by its own command.
    envelope({ type: "sub_agent", kind: "started", agentName: SHELL_AGENT_COMMAND, subagentId: "sub-4" }),
    ...toolPair(
      "Bash",
      { command: `cd ${PROJECT}/ui && bun run typecheck` },
      `${PROJECT}/ui/src/a.tsx(3,1): error`,
      true,
    ),
    ...toolPair("Bash", { command: `python3 /tmp/pytest-of-root/pytest-12/test_build0/output/run.py` }, undefined),
  ];
}

function renderChat(transcript: AgentEventEnvelope[], options: { phone?: boolean; docked?: boolean } = {}) {
  const container = installDom(options.phone ?? false);
  const workPreviews = buildTurnWorkPreviews(transcript, { resolvedCurrentStatus: "running" });
  const livePreview = workPreviews.at(-1)?.id ?? null;
  useChatSessionStore.getState().setSessionId("session-1");
  useChatSessionStore.getState().appendEnvelopes(transcript);
  // A reply still being written renders outside the transcript rows.
  useChatSessionStore.getState().appendMessageDelta({
    type: AGENT_MESSAGE_DELTA_EVENT,
    sessionId: "session-1",
    messageId: "streaming-1",
    textDelta: `Writing \`${PROJECT}/ui/src/c.tsx\` from ${CONTEXT}/notes.md now.`,
  });
  mountedRoot = createRoot(container);
  const wrap = (children: ReactNode) =>
    options.docked ? (
      <DesktopReasoningWorkspace enabled activePreviewId={livePreview}>
        {children}
      </DesktopReasoningWorkspace>
    ) : (
      children
    );
  act(() => {
    mountedRoot?.render(
      <MemoryRouter>
        <TooltipProvider>
          {wrap(
            <AgentChatView
              fallbackModel="claude-sonnet-5"
              currentUser={null}
              displayState={resolveAgentSessionDisplayState({
                fallbackStatus: null,
                sessionStatus: "running",
                initialStatus: null,
              })}
              workPreviews={workPreviews}
            />,
          )}
        </TooltipProvider>
      </MemoryRouter>,
    );
  });
  return container;
}

/** Opens every closed disclosure (cards, Summary rows, tool cards) until nothing is left to open. */
function expandEverything(scope: ParentNode): void {
  for (let pass = 0; pass < 8; pass += 1) {
    const closed = Array.from(
      scope.querySelectorAll<HTMLElement>('button[aria-expanded="false"], button[data-state="closed"]'),
    );
    if (closed.length === 0) return;
    for (const button of closed) act(() => button.click());
  }
}

function openFullProcess(body: HTMLElement): void {
  const viewFull = Array.from(body.querySelectorAll("button")).find((button) =>
    button.textContent?.includes("View full process"),
  );
  expect(viewFull).toBeDefined();
  act(() => viewFull?.click());
  expect(body.querySelector('[data-mobile-tool-activity-sheet="true"] [aria-label="Activity history"]')).not.toBeNull();
}

function clickAll(scope: ParentNode, selector: string): number {
  const buttons = Array.from(scope.querySelectorAll<HTMLElement>(selector));
  for (const button of buttons) act(() => button.click());
  return buttons.length;
}

/** Everything a person can read: the text and every title / aria-label. */
function readable(scope: ParentNode): string {
  const attributes = Array.from(scope.querySelectorAll("[title], [aria-label]")).flatMap((element) => [
    element.getAttribute("title") ?? "",
    element.getAttribute("aria-label") ?? "",
  ]);
  return [(scope as unknown as HTMLElement).textContent ?? "", ...attributes].join("\n");
}

function expectNoSandboxPaths(scope: ParentNode): void {
  const text = readable(scope);
  const leaks = text.split("\n").filter((line) => line.includes("/vercel/"));
  expect(leaks).toEqual([]);
}

describe("the chat never shows /vercel/ paths", () => {
  it("desktop: history card, expanded steps, tool cards with Input and Result, errors", () => {
    const container = renderChat(sandboxTranscript());
    expect(container.textContent).toContain("./ui/src/a.tsx");
    expect(container.querySelector("[data-streaming-message-id]")?.textContent).toContain("./ui/src/c.tsx");
    expectNoSandboxPaths(container);

    expandEverything(container);
    expect(container.textContent).toContain("Audit ./ui/src paths");
    expectNoSandboxPaths(container);

    // The finished turn's error and every tool card open, Result then Input. (Its full-process
    // sheet is the phone's surface, checked below.)
    const body = container.ownerDocument.body;
    expect(body.textContent).toContain('File "chat context/run.py", line 3');
    expect(body.textContent).toContain("Command failed:");
    expect(body.textContent).toContain("at render (./ui/src/a.tsx:12:3)");
    expectNoSandboxPaths(body);
    expect(clickAll(body, '[data-evidence-tab="input"]')).toBeGreaterThan(0);
    expectNoSandboxPaths(body);
  });

  it("desktop Summary dock: every command expanded, with Input and Result", () => {
    const container = renderChat(sandboxTranscript(), { docked: true });
    // The live card (the desktop shows it inside the reasoning workspace) names its agents plainly.
    const live = container.querySelector('[data-testid="live-activity-card"]');
    expect(live?.textContent).toContain("Explore chat renderers");
    expect(live?.textContent).toContain("Run bun test");
    expect(live?.textContent).toContain("Review agent");
    const control = container.querySelector('[data-testid="desktop-reasoning-control"] button') as HTMLElement | null;
    expect(control).not.toBeNull();
    act(() => control?.click());
    expect(container.querySelector('[aria-label="Activity history"]')).not.toBeNull();
    expandEverything(container);
    expect(container.textContent).toContain("cd ./ && python3 tools/build.py");
    expect(container.textContent).toContain("Audit ./ui/src paths");
    // The background shell agent reads by what it runs, never its `S=…` command.
    expect(container.textContent).toContain("Run render_act.py");
    expect(container.textContent).not.toContain("S=");
    expectNoSandboxPaths(container);
    expect(clickAll(container, '[data-evidence-tab="input"]')).toBeGreaterThan(0);
    expectNoSandboxPaths(container);
  });

  it("phone: the activity cards and the Summary sheet with every row expanded", () => {
    const container = renderChat(sandboxTranscript(), { phone: true });
    expandEverything(container);
    const body = container.ownerDocument.body;
    expectNoSandboxPaths(body);
    openFullProcess(body);
    expandEverything(body);
    expect(body.textContent).toContain("cd ./ && python3 tools/build.py");
    expect(clickAll(body, '[data-evidence-tab="input"]')).toBeGreaterThan(0);
    expectNoSandboxPaths(body);
  });
});
