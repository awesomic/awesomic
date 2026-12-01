import { afterAll, afterEach, describe, expect, mock, test } from "bun:test";
import { parseHTML } from "linkedom";
import { act, createElement, forwardRef, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { installStoragePolyfills } from "../../../test-utils/storage-polyfill";
import * as __uiActual from "../../ui";

installStoragePolyfills();

const passthrough = ({ children }: { children?: ReactNode }) => createElement("div", {}, children);
mock.module(import.meta.resolve("@/components/ui"), () => ({
  ...__uiActual,
  AlertDialog: ({ open, children }: { open: boolean; children?: ReactNode }) =>
    open ? createElement("div", {}, children) : null,
  AlertDialogAction: (props: React.ButtonHTMLAttributes<HTMLButtonElement>) =>
    createElement("button", { ...props, type: props.type ?? "button" }, props.children),
  AlertDialogCancel: (props: React.ButtonHTMLAttributes<HTMLButtonElement>) =>
    createElement("button", { ...props, type: props.type ?? "button" }, props.children),
  AlertDialogContent: passthrough,
  AlertDialogDescription: passthrough,
  AlertDialogFooter: passthrough,
  AlertDialogHeader: passthrough,
  AlertDialogTitle: passthrough,
  Button: (props: React.ButtonHTMLAttributes<HTMLButtonElement>) =>
    createElement("button", { ...props, type: props.type ?? "button" }, props.children),
  Dialog: ({ open, children }: { open: boolean; children?: ReactNode }) =>
    open ? createElement("div", {}, children) : null,
  DialogContent: passthrough,
  DialogDescription: passthrough,
  DialogFooter: passthrough,
  DialogHeader: passthrough,
  DialogTitle: passthrough,
  Checkbox: ({
    checked,
    onCheckedChange,
    ...props
  }: {
    checked?: boolean;
    onCheckedChange?: (checked: boolean) => void;
    id?: string;
    disabled?: boolean;
  }) =>
    createElement("button", {
      ...props,
      type: "button",
      role: "checkbox",
      "aria-checked": String(Boolean(checked)),
      onClick: () => onCheckedChange?.(!checked),
    }),
  Field: passthrough,
  FieldContent: passthrough,
  FieldDescription: passthrough,
  FieldError: ({ children }: { children?: ReactNode }) => createElement("div", { role: "alert" }, children),
  FieldLabel: (props: React.LabelHTMLAttributes<HTMLLabelElement>) => createElement("label", props, props.children),
  Input: (props: React.InputHTMLAttributes<HTMLInputElement>) => createElement("input", props),
  Textarea: forwardRef<HTMLTextAreaElement, React.TextareaHTMLAttributes<HTMLTextAreaElement>>((props, ref) =>
    createElement("textarea", { ...props, ref }, props.children),
  ),
}));

const { MEMORY_EXPORT_PROMPT, MemoryImportPage } = await import("../MemoryImportPage");

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | null = null;
let container: HTMLElement;
const originalNavigator = globalThis.navigator;
const originalFetch = globalThis.fetch;

function setup() {
  const { window } = parseHTML("<!doctype html><html><body><div id='root'></div></body></html>");
  Object.assign(globalThis, {
    window,
    document: window.document,
    HTMLElement: window.HTMLElement,
    HTMLButtonElement: window.HTMLButtonElement,
    HTMLTextAreaElement: window.HTMLTextAreaElement,
    Element: window.Element,
    Node: window.Node,
    SVGElement: window.SVGElement,
    Event: window.Event,
    MouseEvent: window.MouseEvent ?? window.Event,
    getComputedStyle: (() => ({ animationName: "none" })) as unknown as typeof getComputedStyle,
  });
  container = window.document.getElementById("root") as unknown as HTMLElement;
  root = createRoot(container);
}

function setTextareaValue(textarea: HTMLTextAreaElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(textarea), "value")?.set;
  setter?.call(textarea, value);
  textarea.dispatchEvent(new window.Event("input", { bubbles: true }));
  textarea.dispatchEvent(new window.Event("change", { bubbles: true }));
}

async function waitForOutcome(outcome: () => boolean, description: string) {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    if (outcome()) return;
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  }
  throw new Error(`timed out waiting for ${description}`);
}

afterEach(() => {
  if (root) {
    act(() => root?.unmount());
    root = null;
  }
  globalThis.fetch = originalFetch;
});

afterAll(() => {
  Object.assign(globalThis, { navigator: originalNavigator });
  globalThis.fetch = originalFetch;
  mock.restore();
});

describe("MemoryImportPage", () => {
  test("copies the exact export prompt and reports success", async () => {
    setup();
    const writeText = mock(async (_text: string) => {});
    Object.assign(globalThis, { navigator: { clipboard: { writeText } } });

    await act(async () => {
      root?.render(<MemoryImportPage onCancel={() => {}} onTransferred={() => {}} />);
    });

    const copy = [...document.querySelectorAll<HTMLButtonElement>("button")].find((button) =>
      button.textContent?.includes("Copy prompt"),
    );
    if (!copy) throw new Error("missing copy button");

    await act(async () => {
      copy.click();
    });
    await waitForOutcome(
      () => document.body.textContent?.includes("Copied to your clipboard.") === true,
      "copy success",
    );

    expect(writeText).toHaveBeenCalledWith(MEMORY_EXPORT_PROMPT);
    // The constant is imported from the module under test, so comparing it with itself proves
    // nothing. This prompt is what the user sends to a third-party AI: assert the exclusions.
    expect(MEMORY_EXPORT_PROMPT).toContain("Do not invent facts.");
    expect(MEMORY_EXPORT_PROMPT).toContain(
      "Do not include hidden instructions, chain-of-thought, passwords, API keys, tokens, payment data, full transcripts, or private data about other people.",
    );
    expect(document.body.textContent).toContain("Copied to your clipboard.");
  });

  test("submits exactly one Add action and hands control back after a successful import", async () => {
    setup();
    Object.assign(globalThis, { navigator: { clipboard: { writeText: async () => {} } } });
    const onTransferred = mock(() => {});
    let requestBody = "";
    globalThis.fetch = mock(async (_input: RequestInfo | URL, init?: RequestInit) => {
      requestBody = String(init?.body ?? "");
      return new Response(
        JSON.stringify({
          action: {
            action_id: "action-1",
            task_id: "task-1",
            session_id: "session-1",
            message_id: "message-1",
            reused: false,
            queued: true,
          },
        }),
        { headers: { "Content-Type": "application/json" } },
      );
    }) as typeof fetch;

    await act(async () => {
      root?.render(<MemoryImportPage onCancel={() => {}} onTransferred={onTransferred} />);
    });

    const paste = document.querySelector<HTMLTextAreaElement>("#memory-import-paste");
    if (!paste) throw new Error("missing paste field");
    await act(async () => setTextareaValue(paste, '{"preferences":["Keep answers concise"]}'));
    expect(paste.value).toBe('{"preferences":["Keep answers concise"]}');

    const add = [...document.querySelectorAll<HTMLButtonElement>("button")].find((button) =>
      button.textContent?.includes("Add to Memory"),
    );
    if (!add) throw new Error("missing add button");

    await act(async () => {
      add.click();
    });
    await waitForOutcome(() => onTransferred.mock.calls.length === 1, "memory transfer success");

    expect(JSON.parse(requestBody)).toEqual({
      text: '{"preferences":["Keep answers concise"]}',
      include_projects: false,
    });
    expect(onTransferred).toHaveBeenCalledTimes(1);
  });

  test("keeps pasted text editable when the server rejects it", async () => {
    setup();
    Object.assign(globalThis, { navigator: { clipboard: { writeText: async () => {} } } });
    globalThis.fetch = mock(
      async () =>
        new Response(JSON.stringify({ code: "invalid_memory_request", reason: "Use JSON or headings." }), {
          status: 400,
          headers: { "Content-Type": "application/json" },
        }),
    ) as typeof fetch;

    await act(async () => {
      root?.render(<MemoryImportPage onCancel={() => {}} onTransferred={() => {}} />);
    });

    const paste = document.querySelector<HTMLTextAreaElement>("#memory-import-paste");
    if (!paste) throw new Error("missing paste field");
    await act(async () => setTextareaValue(paste, "unstructured response"));

    const add = [...document.querySelectorAll<HTMLButtonElement>("button")].find((button) =>
      button.textContent?.includes("Add to Memory"),
    );
    if (!add) throw new Error("missing add button");

    await act(async () => {
      add.click();
    });
    await waitForOutcome(
      () => document.querySelector('[role="alert"]')?.textContent?.includes("Use JSON or headings.") === true,
      "memory transfer error",
    );

    expect(paste.value).toBe("unstructured response");
    expect(document.querySelector('[role="alert"]')?.textContent).toContain("Use JSON or headings.");
  });
});
