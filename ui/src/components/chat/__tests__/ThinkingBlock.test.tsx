import { afterEach, describe, expect, test } from "bun:test";
import { parseHTML } from "linkedom";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { AssistantMarkdown } from "../assistant-markdown";
import { ThinkingBlock, type ThinkingContentRendererProps } from "../ThinkingBlock";

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let mountedRoot: Root | null = null;

afterEach(() => {
  if (!mountedRoot) return;
  act(() => mountedRoot?.unmount());
  mountedRoot = null;
});

function installDom(): HTMLElement {
  const { window } = parseHTML('<!doctype html><html><body><div id="root"></div></body></html>');
  const globals = globalThis as unknown as {
    window: Window;
    document: Document;
    HTMLElement: typeof HTMLElement;
    Element: typeof Element;
    Node: typeof Node;
  };
  globals.window = window as unknown as Window;
  globals.document = window.document as unknown as Document;
  globals.HTMLElement = window.HTMLElement as unknown as typeof HTMLElement;
  globals.Element = window.Element as unknown as typeof Element;
  globals.Node = window.Node as unknown as typeof Node;
  const rootElement = window.document.getElementById("root");
  if (!rootElement) throw new Error("missing test root");
  return rootElement as unknown as HTMLElement;
}

function PlainContentRenderer({ text }: ThinkingContentRendererProps) {
  return <p>{text}</p>;
}

describe("ThinkingBlock", () => {
  test("renders already-bounded narration directly without a nested disclosure", () => {
    const container = installDom();
    mountedRoot = createRoot(container);
    act(() => {
      mountedRoot?.render(
        <ThinkingBlock
          text="Inspecting the current implementation."
          sessionId="session-1"
          onFileClick={undefined}
          ContentRenderer={PlainContentRenderer}
        />,
      );
    });

    expect(container.textContent).toBe("Inspecting the current implementation.");
    expect(container.querySelector("button")).toBeNull();
    expect(container.textContent).not.toContain("Reasoning");
  });

  test("shows sandbox paths readably through the markdown renderer, link syntax intact", () => {
    const container = installDom();
    const store = new Map<string, string>();
    const { window } = globalThis as unknown as { window: { DOMParser: typeof DOMParser } };
    Object.assign(globalThis, {
      DOMParser: window.DOMParser,
      localStorage: {
        getItem: (key: string) => store.get(key) ?? null,
        setItem: (key: string, value: string) => store.set(key, value),
        removeItem: (key: string) => store.delete(key),
      },
    });
    mountedRoot = createRoot(container);
    const context = "/vercel/sandbox/artifacts/.somic-chat-contexts/3d72c41b-5c04-4b74-ae01-2f541cc4e24d";
    act(() => {
      mountedRoot?.render(
        <ThinkingBlock
          text={`I will cd into /vercel/sandbox/artifacts/projects/d10bc013-7e14-4838-8f0b-0c6c0c1f9a3e/app and read [the notes](${context}/chat-a/notes.md).`}
          sessionId={null}
          onFileClick={undefined}
          ContentRenderer={AssistantMarkdown}
        />,
      );
    });

    // A label with spaces (`chat context/…`) would break `[…](…)` if paths were rewritten before parsing.
    expect(container.textContent).toBe("I will cd into ./app and read the notes.");
  });

  test("forwards workspace-relative text, session and file-preview policy to the narration renderer", () => {
    const onFileClick = (_path: string) => undefined;
    let received: ThinkingContentRendererProps | null = null;
    function CapturingContentRenderer(props: ThinkingContentRendererProps) {
      received = props;
      return <p>{props.text}</p>;
    }
    const container = installDom();
    mountedRoot = createRoot(container);
    act(() => {
      mountedRoot?.render(
        <ThinkingBlock
          text="Reading /vercel/sandbox/artifacts/projects/d10bc013-7e14-4838-8f0b-0c6c0c1f9a3e/brief.md."
          sessionId="session-1"
          onFileClick={onFileClick}
          ContentRenderer={CapturingContentRenderer}
        />,
      );
    });

    expect(received).toEqual({
      // Only the workspace root is cut before parsing, so `./brief.md` stays a linkable project path.
      text: "Reading ./brief.md.",
      sessionId: "session-1",
      onFileClick,
    });
    expect(container.textContent).toBe("Reading ./brief.md.");
  });
});
