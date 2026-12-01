import { afterEach, describe, expect, test } from "bun:test";
import { parseHTML } from "linkedom";
import { act, createRef } from "react";
import { createRoot, type Root } from "react-dom/client";
import {
  caretRevealOffset,
  PromptComposerEditor,
  type PromptComposerEditorHandle,
  parsePromptEditorDom,
} from "../PromptComposerEditor";
import { createPromptDocument, insertPromptDocumentAtoms } from "../prompt-document";

let mountedRoot: Root | null = null;
(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

afterEach(async () => {
  if (mountedRoot) await act(async () => mountedRoot?.unmount());
  mountedRoot = null;
});

function installDom() {
  const { window } = parseHTML("<html><body><div id='app'></div></body></html>");
  window.requestAnimationFrame = ((callback: FrameRequestCallback) => {
    callback(0);
    return 1;
  }) as typeof window.requestAnimationFrame;
  Object.assign(globalThis, {
    window,
    document: window.document,
    HTMLElement: window.HTMLElement,
    Event: window.Event,
    KeyboardEvent: window.KeyboardEvent,
  });
  return window;
}

function undoEvent(window: ReturnType<typeof installDom>, shiftKey = false): Event {
  const event = new window.Event("keydown", { bubbles: true, cancelable: true });
  Object.defineProperties(event, {
    key: { value: "z" },
    metaKey: { value: true },
    ctrlKey: { value: false },
    shiftKey: { value: shiftKey },
    isComposing: { value: false },
  });
  return event;
}

describe("parsePromptEditorDom", () => {
  test("canonicalizes Chromium/WebKit wrappers and ignores atom portal text without DOM IDs", async () => {
    const window = installDom();
    const container = window.document.getElementById("app");
    if (!container) throw new Error("missing app");
    const documentModel = createPromptDocument("alpha\nbeta\ngamma\ndelta", [{ id: "file-1", insertAt: 16 }]);
    mountedRoot = createRoot(container);
    await act(async () => {
      mountedRoot?.render(
        <PromptComposerEditor
          document={documentModel}
          onDocumentChange={() => {}}
          renderAtom={() => <button type="button">{"<b>never serialized</b>"}</button>}
          ariaLabel="Prompt"
        />,
      );
    });
    const editor = container.querySelector<HTMLElement>("[data-prompt-composer-editor]");
    if (!editor) throw new Error("missing editor");

    expect(parsePromptEditorDom(editor)).toEqual(documentModel);
    expect(editor.innerHTML).not.toContain("file-1");
    expect(editor.innerHTML).not.toContain("data-prompt-atom-id");
  });

  test("ignores an injected generic atom host without inventing a model ID", () => {
    const window = installDom();
    const root = window.document.createElement("div");
    root.append(window.document.createTextNode("before"));
    const injected = window.document.createElement("span");
    injected.setAttribute("data-prompt-atom-host", "");
    injected.textContent = "injected portal text";
    root.append(injected);
    root.append(window.document.createTextNode("after"));

    expect(parsePromptEditorDom(root)).toEqual({ text: "beforeafter", atoms: [] });
  });
});

describe("caretRevealOffset", () => {
  const box = { top: 100, bottom: 260 };

  test("leaves a caret already inside the editor where it is", () => {
    expect(caretRevealOffset(box, { top: 120, bottom: 140 })).toBe(0);
  });

  test("scrolls a caret below the fold up to the bottom edge, and one above down to the top", () => {
    // Files attached into a full composer put the caret after the newest one, below the fold.
    expect(caretRevealOffset(box, { top: 270, bottom: 300 })).toBe(40);
    expect(caretRevealOffset(box, { top: 60, bottom: 80 })).toBe(-40);
  });

  test("keeps the top of a caret box taller than the editor in view", () => {
    expect(caretRevealOffset(box, { top: 150, bottom: 400 })).toBe(50);
  });
});

describe("PromptComposerEditor", () => {
  test("owns the shared adaptive sizing, typography, disabled, and accessibility contract", async () => {
    const window = installDom();
    const container = window.document.getElementById("app");
    if (!container) throw new Error("missing app");
    mountedRoot = createRoot(container);

    await act(async () => {
      mountedRoot?.render(
        <PromptComposerEditor
          document={createPromptDocument()}
          onDocumentChange={() => {}}
          renderAtom={() => null}
          disabled
          ariaLabel="Prompt"
        />,
      );
    });

    const editor = container.querySelector<HTMLElement>("[data-prompt-composer-editor]");
    if (!editor) throw new Error("missing editor");
    expect(editor.className).toContain("field-sizing-content");
    expect(editor.className).toContain("min-h-16");
    // Capped by the window too, so a short window keeps Send in view.
    expect(editor.className).toContain("max-h-[min(32rem,40dvh)]");
    expect(editor.className).not.toContain("max-h-64");
    expect(editor.className).toContain("overflow-y-auto");
    expect(editor.className).toContain("text-sm");
    expect(editor.className).toContain("leading-relaxed");
    expect(editor.getAttribute("role")).toBe("textbox");
    expect(editor.getAttribute("aria-multiline")).toBe("true");
    expect(editor.getAttribute("aria-disabled")).toBe("true");
    expect(editor.getAttribute("tabindex")).toBe("-1");
  });

  test("a locked composer blocks input without painting itself as refused", async () => {
    const window = installDom();
    const container = window.document.getElementById("app");
    if (!container) throw new Error("missing app");
    mountedRoot = createRoot(container);

    await act(async () => {
      mountedRoot?.render(
        <PromptComposerEditor
          document={createPromptDocument()}
          onDocumentChange={() => {}}
          renderAtom={() => null}
          locked
          ariaLabel="Prompt"
        />,
      );
    });

    const editor = container.querySelector<HTMLElement>("[data-prompt-composer-editor]");
    if (!editor) throw new Error("missing editor");
    // Locked blocks interaction exactly as disabled does...
    expect(editor.getAttribute("aria-disabled")).toBe("true");
    expect(editor.getAttribute("tabindex")).toBe("-1");
    // ...but a send in flight is busy, not refused. This is the whole reason
    // `locked` exists next to `disabled`: callers pass it while submitting, and
    // folding that flag back into `disabled` flashes a not-allowed cursor under
    // the pointer that just clicked send.
    expect(editor.className).not.toContain("cursor-not-allowed");
    expect(editor.className).not.toContain("opacity-60");
  });

  test("matches placeholder typography to chat message text", async () => {
    const window = installDom();
    const container = window.document.getElementById("app");
    if (!container) throw new Error("missing app");
    mountedRoot = createRoot(container);

    await act(async () => {
      mountedRoot?.render(
        <PromptComposerEditor
          document={createPromptDocument()}
          onDocumentChange={() => {}}
          renderAtom={() => null}
          placeholder="Tell the agent what to build..."
          ariaLabel="Prompt"
        />,
      );
    });

    const placeholder = Array.from(container.querySelectorAll("span")).find(
      (element) => element.textContent === "Tell the agent what to build...",
    );
    const classes = placeholder?.className.split(/\s+/) ?? [];
    expect(classes).toContain("text-sm");
    expect(classes).toContain("leading-relaxed");
    expect(classes).not.toContain("text-base");
    // Only a touch screen past phone width steps up, to the 16px floor iOS needs to not zoom in.
    expect(classes).toContain("not-phone:pointer-coarse:text-base");
  });

  test("keeps the atom host stable while portal content changes", async () => {
    const window = installDom();
    const container = window.document.getElementById("app");
    if (!container) throw new Error("missing app");
    mountedRoot = createRoot(container);
    const documentModel = createPromptDocument("AB", [{ id: "file-1", insertAt: 1 }]);

    await act(async () => {
      mountedRoot?.render(
        <PromptComposerEditor
          document={documentModel}
          onDocumentChange={() => {}}
          renderAtom={() => <button type="button">Uploading</button>}
          ariaLabel="Prompt"
        />,
      );
    });
    const host = container.querySelector("[data-prompt-atom-host]");
    expect(host).not.toBeNull();
    expect(host?.outerHTML).not.toContain("file-1");
    expect(container.textContent).toContain("Uploading");

    await act(async () => {
      mountedRoot?.render(
        <PromptComposerEditor
          document={documentModel}
          onDocumentChange={() => {}}
          renderAtom={() => <button type="button">Ready</button>}
          ariaLabel="Prompt"
        />,
      );
    });
    expect(container.querySelector("[data-prompt-atom-host]")).toBe(host);
    expect(container.textContent).toContain("Ready");
  });

  test("parses local text input without serializing markup", async () => {
    const window = installDom();
    const container = window.document.getElementById("app");
    if (!container) throw new Error("missing app");
    let latest = createPromptDocument();
    mountedRoot = createRoot(container);
    await act(async () => {
      mountedRoot?.render(
        <PromptComposerEditor
          document={latest}
          onDocumentChange={(next) => {
            latest = next;
          }}
          renderAtom={() => null}
          ariaLabel="Prompt"
        />,
      );
    });
    const editor = container.querySelector<HTMLElement>('[data-prompt-composer-editor="true"]');
    if (!editor) throw new Error("missing editor");
    const scriptLikeText = ["<scr", "ipt>alert(1)</scr", "ipt>"].join("");
    editor.replaceChildren(window.document.createTextNode(scriptLikeText));
    await act(async () => {
      editor.dispatchEvent(new window.Event("input", { bubbles: true }));
    });
    expect(latest).toEqual({ text: scriptLikeText, atoms: [] });
  });

  test("keeps explicit atom transactions outside text undo history and restores native DOM deletion", async () => {
    const window = installDom();
    const container = window.document.getElementById("app");
    if (!container) throw new Error("missing app");
    let latest = createPromptDocument("AB");
    const render = async () => {
      await act(async () => {
        mountedRoot?.render(
          <PromptComposerEditor
            document={latest}
            onDocumentChange={(next) => {
              latest = next;
            }}
            renderAtom={(id) => <button type="button">{id}</button>}
            ariaLabel="Prompt"
          />,
        );
      });
    };
    mountedRoot = createRoot(container);
    await render();
    const editor = container.querySelector<HTMLElement>('[data-prompt-composer-editor="true"]');
    if (!editor) throw new Error("missing editor");

    editor.replaceChildren(window.document.createTextNode("AXB"));
    await act(async () => editor.dispatchEvent(new window.Event("input", { bubbles: true })));
    await render();

    latest = insertPromptDocumentAtoms(latest, { start: 1, end: 1 }, ["file-1"]).document;
    await render();
    const trailingText = editor.lastChild;
    if (!trailingText || trailingText.nodeType !== 3) throw new Error("missing trailing text");
    trailingText.textContent = "YXB";
    await act(async () => editor.dispatchEvent(new window.Event("input", { bubbles: true })));
    await render();

    await act(async () => editor.dispatchEvent(undoEvent(window)));
    expect(latest.text).toBe("AXB");
    expect(latest.atoms).toEqual([{ id: "file-1", insertAt: 1 }]);
    await render();

    editor.querySelector("[data-prompt-atom-host]")?.remove();
    await act(async () => editor.dispatchEvent(new window.Event("input", { bubbles: true })));
    expect(latest.atoms).toEqual([{ id: "file-1", insertAt: 1 }]);
    await render();

    await act(async () => editor.dispatchEvent(undoEvent(window, true)));
    expect(latest.text).toBe("AYXB");
    expect(latest.atoms).toEqual([{ id: "file-1", insertAt: 1 }]);
    await render();

    latest = { ...latest, atoms: [] };
    await render();
    await act(async () => editor.dispatchEvent(undoEvent(window)));
    expect(latest.text).toBe("AXB");
    expect(latest.atoms).toEqual([]);
  });

  test("reports native-cut atom intersections without exposing IDs in the DOM", async () => {
    const window = installDom();
    const container = window.document.getElementById("app");
    if (!container) throw new Error("missing app");
    const cutIds: string[][] = [];
    const documentModel = createPromptDocument("AB", [{ id: "private-file-id", insertAt: 1 }]);
    mountedRoot = createRoot(container);
    await act(async () => {
      mountedRoot?.render(
        <PromptComposerEditor
          document={documentModel}
          onDocumentChange={() => {}}
          onCutAtoms={(ids) => cutIds.push([...ids])}
          renderAtom={() => <button type="button">brief.pdf</button>}
          ariaLabel="Prompt"
        />,
      );
    });
    const editor = container.querySelector<HTMLElement>("[data-prompt-composer-editor]");
    const host = editor?.querySelector("[data-prompt-atom-host]");
    if (!editor || !host) throw new Error("missing editor content");
    window.getSelection = (() => ({
      rangeCount: 1,
      isCollapsed: false,
      getRangeAt: () => ({
        commonAncestorContainer: editor,
        intersectsNode: (node: Node) => node === host,
      }),
    })) as typeof window.getSelection;

    await act(async () => {
      editor.dispatchEvent(new window.Event("cut", { bubbles: true, cancelable: true }));
      await new Promise((resolve) => window.setTimeout(resolve, 0));
    });

    expect(cutIds).toEqual([["private-file-id"]]);
    expect(editor.innerHTML).not.toContain("private-file-id");
  });

  test("a focused editor places the caret once when the document changes, not again a frame later", async () => {
    const window = installDom();
    const frames: FrameRequestCallback[] = [];
    window.requestAnimationFrame = ((callback: FrameRequestCallback) => {
      frames.push(callback);
      return frames.length;
    }) as typeof window.requestAnimationFrame;
    const container = window.document.getElementById("app");
    if (!container) throw new Error("missing app");
    // linkedom has no ranges or focus: record each caret the editor writes as its range start.
    const carets: Array<[Node, number]> = [];
    window.document.createRange = (() => {
      const range = { start: [null, 0] as [Node | null, number], setStart: () => {}, setEnd: () => {} };
      range.setStart = (node: Node, offset: number) => {
        range.start = [node, offset];
      };
      return range;
    }) as unknown as typeof window.document.createRange;
    window.getSelection = (() => ({
      removeAllRanges: () => {},
      addRange: (range: { start: [Node, number] }) => carets.push(range.start),
    })) as unknown as typeof window.getSelection;
    const editorRef = createRef<PromptComposerEditorHandle>();
    const render = (text: string) =>
      mountedRoot?.render(
        <PromptComposerEditor
          ref={editorRef}
          document={createPromptDocument(text)}
          onDocumentChange={() => {}}
          renderAtom={() => null}
          ariaLabel="Prompt"
        />,
      );
    mountedRoot = createRoot(container);
    await act(async () => render("hi @co"));
    const editor = container.querySelector<HTMLElement>("[data-prompt-composer-editor]");
    if (!editor) throw new Error("missing editor");
    let focused: Element | null = editor;
    Object.defineProperty(window.document, "activeElement", { configurable: true, get: () => focused });
    frames.length = 0;

    // Picking "@codex" queues the caret after the tag, then the text changes.
    editorRef.current?.focusAfterDocumentChange({ start: 10, end: 10 });
    carets.length = 0;
    await act(async () => render("hi @codex "));
    // Written once, inside the new text (linkedom cannot measure the offset itself).
    expect(carets.map(([node]) => node.textContent)).toEqual(["hi @codex "]);
    // No frame is left to pull a fast keystroke's caret back to the queued spot.
    expect(frames).toHaveLength(0);

    // An unfocused editor still places the caret on the next frame.
    focused = null;
    carets.length = 0;
    await act(async () => render("hello"));
    expect(carets).toHaveLength(0);
    expect(frames).toHaveLength(1);
    frames[0]?.(0);
    expect(carets).toHaveLength(1);
  });

  test("returns the saved editor selection when browser focus owns an outside range", async () => {
    const window = installDom();
    const container = window.document.getElementById("app");
    if (!container) throw new Error("missing app");
    const editorRef = createRef<PromptComposerEditorHandle>();
    mountedRoot = createRoot(container);
    await act(async () => {
      mountedRoot?.render(
        <>
          <PromptComposerEditor
            ref={editorRef}
            document={createPromptDocument("AB")}
            onDocumentChange={() => {}}
            renderAtom={() => null}
            ariaLabel="Prompt"
          />
          <button type="button">Outside</button>
        </>,
      );
    });
    editorRef.current?.focus({ start: 1, end: 1 });
    const outsideText = container.querySelector("button")?.firstChild;
    if (!outsideText) throw new Error("missing outside text");
    window.getSelection = (() => ({
      rangeCount: 1,
      anchorNode: outsideText,
      focusNode: outsideText,
      anchorOffset: 0,
      focusOffset: 1,
    })) as typeof window.getSelection;

    expect(editorRef.current?.getSelection()).toEqual({ start: 1, end: 1 });
  });
});
