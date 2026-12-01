import { afterEach, describe, expect, it, mock } from "bun:test";
import { parseHTML } from "linkedom";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { StructuredEvidence } from "../StructuredEvidence";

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
    HTMLButtonElement: typeof HTMLButtonElement;
    Event: typeof Event;
    Element: typeof Element;
    Node: typeof Node;
    navigator: Navigator;
  };
  globals.window = window as unknown as Window;
  globals.document = window.document as unknown as Document;
  globals.HTMLElement = window.HTMLElement as unknown as typeof HTMLElement;
  globals.HTMLButtonElement = window.HTMLButtonElement as unknown as typeof HTMLButtonElement;
  globals.Event = window.Event as unknown as typeof Event;
  globals.Element = window.Element as unknown as typeof Element;
  globals.Node = window.Node as unknown as typeof Node;
  globals.navigator = window.navigator as unknown as Navigator;
  const root = window.document.getElementById("root");
  if (!root) throw new Error("missing test root");
  return root as unknown as HTMLElement;
}

function lineFixture(prefix: string, count: number): string {
  return Array.from({ length: count }, (_, index) => `${prefix}-${index + 1}`).join("\n");
}

function renderEvidence(): HTMLElement {
  const container = installDom();
  mountedRoot = createRoot(container);
  act(() => {
    mountedRoot?.render(
      <StructuredEvidence toolName="Read" input={lineFixture("input", 30)} result={lineFixture("result", 30)} />,
    );
  });
  return container;
}

describe("StructuredEvidence", () => {
  it("shows readable sandbox paths but copies the raw evidence", async () => {
    const writeText = mock(async (_text: string) => {});
    const root = "/vercel/sandbox/artifacts/projects/3d72c41b-5c04-4b74-ae01-2f541cc4e24d";
    const traceback = [
      "Traceback (most recent call last):",
      `  File "${root}/tools/build.py", line 12, in main`,
      `  File "/vercel/sandbox/artifacts/.somic-chat-contexts/3d72c41b-5c04-4b74-ae01-2f541cc4e24d/ctx/run.py", line 3`,
      "FileNotFoundError: /tmp/pytest-of-root/pytest-12/test_build0/output/report/summary.json",
    ].join("\n");
    const container = installDom();
    mountedRoot = createRoot(container);
    act(() => {
      mountedRoot?.render(
        <StructuredEvidence
          toolName="Bash"
          input={{ command: `cd ${root} && python3 tools/build.py` }}
          result={traceback}
        />,
      );
    });
    Object.defineProperty(globalThis.navigator, "clipboard", { configurable: true, value: { writeText } });

    const shown = container.querySelector("code")?.textContent ?? "";
    expect(shown).not.toContain("/vercel/");
    expect(shown).toContain('File "./tools/build.py", line 12');
    expect(shown).toContain('File "chat context/run.py", line 3');
    expect(shown.split("\n")).toHaveLength(4);

    await act(async () =>
      (container.querySelector('button[aria-label="Copy visible result"]') as HTMLButtonElement).click(),
    );
    expect(writeText).toHaveBeenLastCalledWith(traceback);

    act(() => (container.querySelector('[data-evidence-tab="input"]') as HTMLButtonElement).click());
    expect(container.querySelector("code")?.textContent).toContain("cd ./ && python3 tools/build.py");
    await act(async () =>
      (container.querySelector('button[aria-label="Copy visible input"]') as HTMLButtonElement).click(),
    );
    expect(writeText.mock.calls.at(-1)?.[0]).toContain(`cd ${root} && python3 tools/build.py`);
  });

  it("copies exactly the initially mounted 24 lines, then expands within the bounded projection", async () => {
    const writeText = mock(async (_text: string) => {});
    const container = renderEvidence();
    Object.defineProperty(globalThis.navigator, "clipboard", { configurable: true, value: { writeText } });

    const code = container.querySelector("code");
    expect(code?.textContent).toContain("result-23");
    expect(code?.textContent).not.toContain("result-24");
    expect(code?.textContent).toContain("[… 7 more lines]");

    const copy = container.querySelector('button[aria-label="Copy visible result"]') as HTMLButtonElement;
    await act(async () => copy.click());
    expect(writeText).toHaveBeenCalledWith(code?.textContent ?? "");

    const showMore = Array.from(container.querySelectorAll("button")).find((button) =>
      button.textContent?.includes("Show more"),
    ) as HTMLButtonElement;
    act(() => showMore.click());
    expect(container.querySelector("code")?.textContent).toContain("result-30");
    expect(container.querySelector("code")?.textContent).not.toContain("more lines");
  });

  it("switches tabs without mounting both payloads and reports copy failure", async () => {
    const container = renderEvidence();
    Object.defineProperty(globalThis.navigator, "clipboard", {
      configurable: true,
      value: { writeText: mock(async () => Promise.reject(new Error("denied"))) },
    });

    const inputTab = container.querySelector('button[role="tab"][data-evidence-tab="input"]') as HTMLButtonElement;
    act(() => inputTab.click());
    expect(container.querySelectorAll("code")).toHaveLength(1);
    expect(container.querySelector("code")?.textContent).toContain("input-1");
    expect(container.querySelector("code")?.textContent).not.toContain("result-1");

    const copy = container.querySelector('button[aria-label="Copy visible input"]') as HTMLButtonElement;
    await act(async () => copy.click());
    expect(container.textContent).toContain("Copy failed");
  });

  it("switches tabs with arrow keys", () => {
    const container = renderEvidence();
    const resultTab = container.querySelector('button[data-evidence-tab="result"]') as HTMLButtonElement;
    const event = new Event("keydown", { bubbles: true });
    Object.defineProperty(event, "key", { value: "ArrowRight" });

    act(() => resultTab.dispatchEvent(event));

    const inputTab = container.querySelector('button[data-evidence-tab="input"]') as HTMLButtonElement;
    expect(inputTab.getAttribute("aria-selected")).toBe("true");
    expect(container.querySelector("code")?.textContent).toContain("input-1");
  });

  it("copies secret-redacted evidence with exact paths", async () => {
    const writeText = mock(async (_text: string) => {});
    const auditUrl =
      "https://example.com/workspace/src/app.ts?next=/workspace/private/file.ts&log=/app/worker-engine/debug.log#trace=/workspace/final.txt";
    const container = installDom();
    Object.defineProperty(globalThis.navigator, "clipboard", { configurable: true, value: { writeText } });
    mountedRoot = createRoot(container);
    act(() => {
      mountedRoot?.render(
        <StructuredEvidence
          toolName="Read"
          input={{
            apiKey: "secret-value",
            webhook_secret: "webhook-value",
            github_token: "github-value",
            private_token: "private-value",
            sessionToken: "session-value",
            path: "/workspace/src/app.ts",
            note: "OPENAI_API_KEY=sk-live-secret Compared,/workspace/src/secret.ts then;/app/worker-engine/private.ts",
            url: auditUrl,
          }}
        />,
      );
    });

    const codeText = container.querySelector("code")?.textContent ?? "";
    expect(codeText).toContain("[REDACTED]");
    expect(codeText).not.toContain("secret-value");
    expect(codeText).not.toContain("webhook-value");
    expect(codeText).not.toContain("github-value");
    expect(codeText).not.toContain("private-value");
    expect(codeText).not.toContain("session-value");
    expect(codeText).not.toContain("sk-live-secret");
    expect(codeText).toContain('"path": "/workspace/src/app.ts"');
    expect(codeText).toContain("Compared,/workspace/src/secret.ts");
    expect(codeText).toContain("then;/app/worker-engine/private.ts");
    expect(codeText).toContain(auditUrl);

    await act(async () => {
      (container.querySelector('button[aria-label="Copy visible input"]') as HTMLButtonElement).click();
    });
    expect(writeText).toHaveBeenCalledWith(codeText);
  });

  it("uses keyboard-operable mobile-safe controls and contains hostile HTML as text", () => {
    const container = installDom();
    mountedRoot = createRoot(container);
    act(() => {
      mountedRoot?.render(
        <StructuredEvidence
          toolName="Write"
          input={{ html_code: '<script>alert("x")</script><img src=x onerror=alert(1)>' }}
          result="done"
        />,
      );
    });
    const inputTab = container.querySelector('button[data-evidence-tab="input"]') as HTMLButtonElement;
    act(() => inputTab.click());

    expect(container.querySelector("script")).toBeNull();
    expect(container.querySelector("img")).toBeNull();
    expect(container.querySelector("code")?.textContent).toContain("<script>");
    expect(inputTab.className).toContain("min-h-11");
    expect(container.querySelector("[data-evidence-scroll]")?.className).toContain("overflow-auto");
  });
});
