import { afterEach, describe, expect, it, mock } from "bun:test";
import { parseHTML } from "linkedom";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import type { AgentEventEnvelope, AgentEventPayload } from "../../../api/agent-session";
import { resolveAgentSessionDisplayState } from "../../../lib/agent-session-display-state";
import { buildTurnWorkPreviews } from "../../../lib/turn-work-preview";
import { useChatSessionStore } from "../../../stores/chat-session-store";
import * as uiComponents from "../../ui";
import { TooltipProvider } from "../../ui";

function MockConfirmDialog({ open }: { open: boolean }) {
  return open ? createElement("div", { "data-testid": "confirm-dialog" }) : null;
}

const mockedUi = { ...uiComponents, ConfirmDialog: MockConfirmDialog };
mock.module("@/assets/provider-logos/claude-code.svg", () => ({ default: "claude-code.svg" }));
mock.module("@/assets/provider-logos/codex.svg", () => ({ default: "codex.svg" }));
mock.module("@/assets/provider-logos/opencode.svg", () => ({ default: "opencode.svg" }));
mock.module("@/components/ui", () => mockedUi);
mock.module("../../ui", () => mockedUi);
mock.module("sonner", () => ({ toast: { success: mock(() => undefined), error: mock(() => undefined) } }));

const { AgentChatView } = await import("../AgentChatView");

(globalThis as unknown as { localStorage: Storage }).localStorage = {
  getItem: () => null,
  setItem: () => {},
  removeItem: () => {},
  clear: () => {},
  key: () => null,
  length: 0,
} as Storage;
(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const PRODUCTION_PHRASE =
  'wanting to see "Now I\'ll" in the diary final, but it might be okay for my commentary. I’ll double-check that.';
const PROGRESS_MESSAGE = "I’m reading only the requested paths, scanning Markdown once, and running `pwd`.";
const FINAL_MESSAGE =
  "Done. I reviewed the three requested files, scanned Markdown once, and confirmed the workspace path.";

let mountedRoot: Root | null = null;

afterEach(() => {
  if (mountedRoot) {
    act(() => mountedRoot?.unmount());
    mountedRoot = null;
  }
  useChatSessionStore.getState().reset();
});

function installDom(): HTMLElement {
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
  globals.requestAnimationFrame = (callback) => setTimeout(callback, 0) as unknown as number;
  globals.cancelAnimationFrame = (id) => clearTimeout(id);
  const rootElement = window.document.getElementById("root");
  if (!rootElement) throw new Error("missing test root");
  return rootElement as unknown as HTMLElement;
}

function envelope(seq: number, content: AgentEventPayload, parentId: string | null = null): AgentEventEnvelope {
  return {
    id: `env-${seq}`,
    sessionId: "session-1",
    seq,
    role: content.type === "message" ? content.role : content.type === "tool_result" ? "tool" : "system",
    messageType: content.type,
    content,
    parentId,
    subagentId: null,
    createdAt: new Date(Date.UTC(2026, 6, 27, 7, 0, 0, seq)).toISOString(),
  };
}

function tool(seq: number, toolName: string, toolUseId: string, input: Record<string, unknown>): AgentEventEnvelope {
  return envelope(seq, { type: "tool_use", toolName, toolUseId, input });
}

function result(seq: number, toolEnvelope: AgentEventEnvelope, output: string): AgentEventEnvelope {
  if (toolEnvelope.content.type !== "tool_use") throw new Error("tool result fixture requires a tool use");
  return envelope(
    seq,
    {
      type: "tool_result",
      toolUseId: toolEnvelope.content.toolUseId,
      output,
      isError: false,
    },
    toolEnvelope.id,
  );
}

function productionCanaryTranscript(): AgentEventEnvelope[] {
  const readOne = tool(6, "readToolCall", "read-1", { path: "one.md" });
  const readTwo = tool(8, "read_file", "read-2", { path: "two.md" });
  const readThree = tool(10, "Read", "read-3", { path: "three.md" });
  const glob = tool(12, "globToolCall", "glob-1", { pattern: "**/*.md" });
  const shell = tool(14, "shellToolCall", "shell-1", { command: "pwd" });
  return [
    envelope(1, { type: "message", role: "user", text: "Inspect only the requested paths" }),
    envelope(2, { type: "lifecycle", status: "running" }),
    envelope(3, { type: "thinking", text: "I’ll inspect only the requested files and report what I find." }),
    envelope(4, { type: "thinking", text: PRODUCTION_PHRASE }),
    envelope(5, { type: "message", role: "assistant", text: PROGRESS_MESSAGE }),
    readOne,
    result(7, readOne, "first file"),
    readTwo,
    result(9, readTwo, "second file"),
    readThree,
    result(11, readThree, "third file"),
    glob,
    result(13, glob, "README.md"),
    shell,
    result(15, shell, "/workspace"),
    envelope(16, { type: "message", role: "assistant", text: FINAL_MESSAGE }),
    envelope(17, { type: "lifecycle", status: "idle" }),
  ];
}

function occurrences(value: string, needle: string): number {
  return value.split(needle).length - 1;
}

describe("AgentChatView completed narration authority", () => {
  it("renders assistant output once and keeps the exact canary evidence without completed thinking narration", () => {
    const transcript = productionCanaryTranscript();
    const workPreviews = buildTurnWorkPreviews(transcript);
    const container = installDom();
    useChatSessionStore.getState().setSessionId("session-1");
    useChatSessionStore.getState().appendEnvelopes(transcript);
    mountedRoot = createRoot(container);

    act(() => {
      mountedRoot?.render(
        <MemoryRouter>
          <TooltipProvider>
            <AgentChatView
              fallbackModel="claude-sonnet-5"
              currentUser={null}
              displayState={resolveAgentSessionDisplayState({
                fallbackStatus: null,
                sessionStatus: "idle",
                initialStatus: null,
              })}
              workPreviews={workPreviews}
            />
          </TooltipProvider>
        </MemoryRouter>,
      );
    });

    const details = Array.from(container.querySelectorAll("button")).find((button) =>
      button.textContent?.includes("Behind the scenes"),
    );
    if (!details) throw new Error("missing Work details disclosure");
    act(() => (details as HTMLButtonElement).click());

    const preview = container.querySelector('[data-work-preview-id="work-preview:env-1"]');
    const commandEvidence = Array.from(preview?.querySelectorAll("button") ?? []).find((button) =>
      button.textContent?.includes("pwd"),
    );
    if (!commandEvidence) throw new Error("missing command evidence disclosure");
    act(() => (commandEvidence as HTMLButtonElement).click());

    const text = container.textContent ?? "";
    expect(text).not.toContain(PRODUCTION_PHRASE);
    expect(preview?.querySelector('[data-chat-reading-anchor-id$=":narration"]')).toBeNull();
    expect(occurrences(text, PROGRESS_MESSAGE.replaceAll("`", ""))).toBe(1);
    expect(occurrences(text, FINAL_MESSAGE)).toBe(1);
    expect(preview?.textContent).not.toContain(PROGRESS_MESSAGE.replaceAll("`", ""));
    expect(preview?.textContent).not.toContain(FINAL_MESSAGE);
    expect(preview?.textContent).toContain("Reviewed files · 3");
    expect(preview?.textContent).toContain("File scans · 1");
    expect(preview?.textContent).toContain("Ran 1 command");
    expect(preview?.textContent).toContain("pwd");
    expect(preview?.querySelectorAll('[data-chat-reading-anchor-id*=":envelope:"]')).toHaveLength(5);
    expect(preview?.textContent).toContain("Result");
    expect(preview?.textContent).toContain("Input");
  });
});
