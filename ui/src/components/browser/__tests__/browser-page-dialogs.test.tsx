import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import { act, type ButtonHTMLAttributes, createContext, createElement, type ReactNode, useContext } from "react";
import type { PageDialog } from "../BrowserPageDialogs";
import { type MountedDom, mountDom } from "./browser-test-kit";

// Radix portals never mount under linkedom (its layout-effect shim is picked at import time).
// These stand-ins keep the one Radix behavior that matters here: a close button runs its own
// onClick and then also the dialog's onOpenChange(false), unless the click was prevented.
const OpenChange = createContext<(open: boolean) => void>(() => undefined);
const passthrough = ({ children }: { children?: ReactNode }) => createElement("div", {}, children);
const closeButton = (props: ButtonHTMLAttributes<HTMLButtonElement>) => {
  const onOpenChange = useContext(OpenChange);
  return createElement(
    "button",
    {
      ...props,
      type: "button",
      onClick: (event: React.MouseEvent<HTMLButtonElement>) => {
        props.onClick?.(event);
        if (!event.defaultPrevented) onOpenChange(false);
      },
    },
    props.children,
  );
};
/** The open dialog's own close (Escape, or a click outside), as Radix would call it. */
let dismiss: (open: boolean) => void = () => undefined;
const realUi = await import("../../ui");
mock.module(import.meta.resolve("../../ui"), () => ({
  ...realUi,
  AlertDialog: ({
    open,
    onOpenChange,
    children,
  }: {
    open: boolean;
    onOpenChange: (open: boolean) => void;
    children?: ReactNode;
  }) => {
    dismiss = onOpenChange;
    return open ? createElement(OpenChange.Provider, { value: onOpenChange }, children) : null;
  },
  AlertDialogContent: passthrough,
  AlertDialogHeader: passthrough,
  AlertDialogFooter: passthrough,
  AlertDialogTitle: passthrough,
  AlertDialogDescription: passthrough,
  AlertDialogAction: closeButton,
  AlertDialogCancel: closeButton,
}));
// A fresh copy, so it binds to the stand-ins whatever another test file imported first.
const { BrowserFileChooserDialog, BrowserPageDialog } = (await import(
  "../BrowserPageDialogs.tsx?answer-once"
)) as typeof import("../BrowserPageDialogs");

function buttonNamed(document: Document, name: string): HTMLElement {
  const button = [...document.querySelectorAll("button")].find((element) => element.textContent?.trim() === name);
  if (!button) throw new Error(`no "${name}" button`);
  return button as HTMLElement;
}

describe("a page dialog", () => {
  let dom: MountedDom;
  let answers: unknown[][];

  beforeEach(() => {
    dom = mountDom();
    answers = [];
  });

  afterEach(async () => {
    await dom.unmount();
  });

  const showPageDialog = (dialog: PageDialog) =>
    dom.render(<BrowserPageDialog dialog={dialog} onAnswer={(...answer) => answers.push(answer)} />);

  test("one click on OK is one answer: accept", async () => {
    await showPageDialog({ kind: "confirm", message: "Delete it?" });
    await act(async () => buttonNamed(dom.document, "OK").click());
    expect(answers).toEqual([[true, undefined]]);
  });

  test("one click on Cancel is one answer: decline", async () => {
    await showPageDialog({ kind: "confirm", message: "Delete it?" });
    await act(async () => buttonNamed(dom.document, "Cancel").click());
    expect(answers).toEqual([[false]]);
  });

  test("a prompt answers once with its text", async () => {
    await showPageDialog({ kind: "prompt", message: "Name?", defaultPrompt: "Ada" });
    await act(async () => buttonNamed(dom.document, "OK").click());
    expect(answers).toEqual([[true, "Ada"]]);
  });

  test("closing a confirm without a button answers decline once", async () => {
    await showPageDialog({ kind: "confirm", message: "Delete it?" });
    await act(async () => {
      dismiss(false);
      dismiss(false);
    });
    expect(answers).toEqual([[false]]);
  });

  const pickFiles = async (files: Array<{ name: string; size: number }>) => {
    const input = dom.document.querySelector("input[type=file]") as HTMLInputElement | null;
    if (!input) throw new Error("no file input");
    Object.defineProperty(input, "files", { value: files, configurable: true });
    await act(async () => {
      input.dispatchEvent(new (globalThis.window as unknown as typeof globalThis).Event("change", { bubbles: true }));
    });
  };

  test("picking a file answers once with it, even when the dialog then closes", async () => {
    await dom.render(
      <BrowserFileChooserDialog multiple={false} maxBytes={1_000_000} onAnswer={(files) => answers.push(files)} />,
    );
    const file = { name: "cv.pdf", size: 1_000 };
    await pickFiles([file]);
    await act(async () => dismiss(false));
    expect(answers).toEqual([[file]]);
  });

  test("files over the limit say so and answer nothing", async () => {
    await dom.render(
      <BrowserFileChooserDialog multiple maxBytes={1_000_000} onAnswer={(files) => answers.push(files)} />,
    );
    await pickFiles([
      { name: "a.mov", size: 600_000 },
      { name: "b.mov", size: 600_000 },
    ]);
    expect(dom.document.body.textContent).toContain("That's too big. Pick up to 1 MB.");
    expect(answers).toEqual([]);
  });

  test("cancelling a file chooser answers once with no files", async () => {
    await dom.render(
      <BrowserFileChooserDialog multiple={false} maxBytes={1_000_000} onAnswer={(files) => answers.push(files)} />,
    );
    await act(async () => buttonNamed(dom.document, "Cancel").click());
    expect(answers).toEqual([[]]);
  });
});
