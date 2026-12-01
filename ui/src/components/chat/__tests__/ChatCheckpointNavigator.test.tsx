import { afterEach, describe, expect, it, mock } from "bun:test";
import { parseHTML } from "linkedom";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import type { ChatMessageCheckpoint } from "../../../lib/chat-message-checkpoints";
import { TooltipProvider } from "../../ui";
import { ChatCheckpointList, ChatCheckpointRail } from "../ChatCheckpointNavigator";

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let mountedRoot: Root | null = null;

afterEach(() => {
  if (mountedRoot) {
    act(() => mountedRoot?.unmount());
    mountedRoot = null;
  }
});

function installDom(): HTMLElement {
  const { window } = parseHTML('<!doctype html><html><body><div id="root"></div></body></html>');
  const globals = globalThis as unknown as {
    window: Window;
    document: Document;
    HTMLElement: typeof HTMLElement;
    HTMLButtonElement: typeof HTMLButtonElement;
  };
  globals.window = window as unknown as Window;
  globals.document = window.document as unknown as Document;
  globals.HTMLElement = window.HTMLElement as unknown as typeof HTMLElement;
  globals.HTMLButtonElement = window.HTMLButtonElement as unknown as typeof HTMLButtonElement;
  const root = window.document.getElementById("root");
  if (!root) throw new Error("missing test root");
  return root as unknown as HTMLElement;
}

function checkpoints(count = 3): ChatMessageCheckpoint[] {
  return Array.from({ length: count }, (_, index) => ({
    id: `message-${index + 1}`,
    sessionId: "session-1",
    label: `Prompt ${index + 1}`,
    authorName: index === 0 ? "Grace" : null,
    createdAt: `2026-07-21T12:${String(index).padStart(2, "0")}:00.000Z`,
  }));
}

describe("ChatCheckpointNavigator", () => {
  it("renders accessible compact markers, caps the rail, and selects a checkpoint", () => {
    const rootElement = installDom();
    const onSelect = mock((_id: string) => undefined);
    mountedRoot = createRoot(rootElement);

    act(() => {
      mountedRoot?.render(
        <TooltipProvider>
          <ChatCheckpointRail checkpoints={checkpoints(14)} activeCheckpointId="message-14" onSelect={onSelect} />
        </TooltipProvider>,
      );
    });

    const markers = rootElement.querySelectorAll('[data-testid="chat-checkpoint-marker"]');
    expect(markers).toHaveLength(12);
    expect(markers[0]?.getAttribute("aria-label")).toContain("Prompt 3");
    expect(markers[0]?.hasAttribute("title")).toBe(false);
    expect(markers[11]?.getAttribute("aria-current")).toBe("true");
    expect(markers[11]?.querySelector("span")?.className).toContain("group-focus-visible:w-6");

    act(() => {
      (markers[0] as HTMLButtonElement).click();
    });
    expect(onSelect).toHaveBeenCalledWith("message-3");
  });

  it("shows prompt and author metadata and highlights the active list row", () => {
    const rootElement = installDom();
    const onSelect = mock((_id: string) => undefined);
    const scrollIntoView = mock(() => undefined);
    Object.defineProperty(HTMLElement.prototype, "scrollIntoView", {
      configurable: true,
      value: scrollIntoView,
    });
    mountedRoot = createRoot(rootElement);

    act(() => {
      mountedRoot?.render(
        <ChatCheckpointList checkpoints={checkpoints()} activeCheckpointId="message-1" onSelect={onSelect} />,
      );
    });

    expect(rootElement.textContent).toContain("Prompt 1");
    expect(rootElement.textContent).toContain("Grace");
    expect(rootElement.textContent).toContain("User");
    expect(rootElement.textContent).not.toContain("You");
    const active = rootElement.querySelector('[data-checkpoint-id="message-1"]');
    expect(active?.getAttribute("aria-current")).toBe("true");
    expect(scrollIntoView).toHaveBeenCalledTimes(1);

    act(() => {
      mountedRoot?.render(
        <ChatCheckpointList checkpoints={checkpoints()} activeCheckpointId="message-1" onSelect={onSelect} />,
      );
    });
    expect(scrollIntoView).toHaveBeenCalledTimes(1);

    act(() => {
      mountedRoot?.render(
        <ChatCheckpointList checkpoints={checkpoints()} activeCheckpointId="message-2" onSelect={onSelect} />,
      );
    });
    expect(scrollIntoView).toHaveBeenCalledTimes(2);

    act(() => {
      (rootElement.querySelector('[data-checkpoint-id="message-2"]') as HTMLButtonElement).click();
    });
    expect(onSelect).toHaveBeenCalledWith("message-2");
  });

  it("renders an explicit empty state when the chat has no user messages", () => {
    const rootElement = installDom();
    mountedRoot = createRoot(rootElement);

    act(() => {
      mountedRoot?.render(<ChatCheckpointList checkpoints={[]} activeCheckpointId={null} onSelect={() => {}} />);
    });

    expect(rootElement.textContent).toContain("No message checkpoints yet");
  });
});
