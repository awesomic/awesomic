import {
  type ClipboardEvent,
  type DragEvent,
  forwardRef,
  type KeyboardEvent,
  type ReactNode,
  useCallback,
  useEffect,
  useImperativeHandle,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { createPortal } from "react-dom";
import { adjustInsertionIndexForTextEdit } from "../../lib/skill-slash";
import { cn } from "../ui/cn";
import {
  createPromptDocument,
  type PromptDocument,
  type PromptDocumentSelection,
  remapPromptDocumentText,
} from "./prompt-document";

/**
 * A phone held sideways is ~440px tall, and an installed app's `dvh` does not
 * shrink for the keyboard: 40dvh would let the editor take ~176px of the ~200px
 * the keyboard leaves, hiding the conversation it answers. 22dvh keeps about
 * four lines of prompt and scrolls the rest. Never matches upright, iPad or
 * desktop, so it only ever tightens the caps below on a sideways phone.
 */
const PHONE_LANDSCAPE_COMPOSER_MAX_HEIGHT_CLASS = "phone-landscape:max-h-[22dvh]";

/**
 * Desktop composer height. The window caps it too: a composer docked under a
 * clipped pane must leave the pane's header and its own Send row in view.
 * (A phone's inline composer uses it as well, hence the landscape cap.)
 */
export const DESKTOP_COMPOSER_HEIGHT_CLASS = `min-h-16 max-h-[min(32rem,40dvh)] ${PHONE_LANDSCAPE_COMPOSER_MAX_HEIGHT_CLASS}`;

/**
 * The chat's own body, under its header: the size container the chat composer
 * measures itself against (`cqh`).
 */
export const CHAT_COMPOSER_PANE_CLASS = "[container-type:size]";

/**
 * The chat composer's height. Its pane is often much shorter than the window —
 * under the tab strip and the chat header, or in a split — so 40dvh alone let a
 * composer full of files push Send below the pane. The pane caps it too: 14rem
 * is the composer's own controls, the footer's lines and a strip of the
 * conversation, which all stay in view.
 */
export const CHAT_COMPOSER_HEIGHT_CLASS = `min-h-16 max-h-[min(32rem,40dvh,calc(100cqh-14rem))] ${PHONE_LANDSCAPE_COMPOSER_MAX_HEIGHT_CLASS}`;

/** The expanded phone composer: grows to 40% of the screen, less when sideways. */
export const MOBILE_COMPOSER_EDITOR_MAX_HEIGHT_CLASS = `min-h-0 max-h-[40dvh] ${PHONE_LANDSCAPE_COMPOSER_MAX_HEIGHT_CLASS}`;

/**
 * iOS zooms the page into a focused field whose text is under 16px, and an iPad
 * keeps the desktop composer. Under a finger the text and its placeholder take
 * the 16px floor; a phone already has it from its global rule, a mouse keeps 14px.
 */
const TOUCH_TEXT_FLOOR_CLASS = "not-phone:pointer-coarse:text-base";

const PROMPT_ATOM_HOST_ATTRIBUTE = "data-prompt-atom-host";
const PROMPT_ATOM_HOST_SELECTOR = `[${PROMPT_ATOM_HOST_ATTRIBUTE}]`;
const promptAtomIdByHost = new WeakMap<HTMLElement, string>();
const ELEMENT_NODE = 1;
const TEXT_NODE = 3;
const SHOW_TEXT = 4;
const FILTER_ACCEPT = 1;
const FILTER_REJECT = 2;

export interface PromptComposerEditorHandle {
  focus: (selection?: PromptDocumentSelection) => void;
  focusAfterDocumentChange: (selection: PromptDocumentSelection) => void;
  getSelection: () => PromptDocumentSelection;
}

interface PromptComposerEditorProps {
  document: PromptDocument;
  onDocumentChange: (document: PromptDocument, selection: PromptDocumentSelection) => void;
  renderAtom: (id: string) => ReactNode;
  onPasteFiles?: (files: File[], selection: PromptDocumentSelection) => void;
  onPasteText?: (text: string, selection: PromptDocumentSelection) => boolean;
  onDropFiles?: (files: File[], selection: PromptDocumentSelection) => void;
  onDropText?: (text: string, selection: PromptDocumentSelection) => boolean;
  /** Native cut owns clipboard/text deletion; this transaction removes intersected atom payloads. */
  onCutAtoms?: (ids: string[]) => void;
  onSubmit?: () => void;
  /** Label of the on-screen keyboard's Return key; "enter" when Return writes a new line. */
  enterKeyHint?: "enter" | "send";
  onKeyDown?: (event: KeyboardEvent<HTMLDivElement>) => void;
  onSelectionChange?: (selection: PromptDocumentSelection) => void;
  disabled?: boolean;
  locked?: boolean;
  placeholder?: string;
  ariaLabel: string;
  ariaControls?: string;
  ariaActiveDescendant?: string;
  className?: string;
  heightClassName?: string;
  placeholderClassName?: string;
}

interface PromptEditorHistoryEntry {
  document: PromptDocument;
  selection: PromptDocumentSelection;
}

function isAtomHost(node: Node): boolean {
  return node.nodeType === ELEMENT_NODE && (node as HTMLElement).hasAttribute(PROMPT_ATOM_HOST_ATTRIBUTE);
}

function appendCanonicalText(
  node: Node,
  output: { text: string; atoms: Array<{ id: string; insertAt: number }> },
  blockBoundary: boolean,
): void {
  if (node.nodeType === TEXT_NODE) {
    output.text += node.textContent ?? "";
    return;
  }
  if (node.nodeType !== ELEMENT_NODE) return;
  const element = node as HTMLElement;
  if (isAtomHost(node)) {
    const id = promptAtomIdByHost.get(element);
    if (id) output.atoms.push({ id, insertAt: output.text.length });
    return;
  }
  if (element.tagName === "BR") {
    output.text += "\n";
    return;
  }
  if (element.tagName !== "DIV" && element.tagName !== "P" && element.parentElement?.isContentEditable !== true) return;
  if (blockBoundary && output.text.length > 0 && !output.text.endsWith("\n")) output.text += "\n";
  for (const child of Array.from(element.childNodes)) appendCanonicalText(child, output, false);
}

function parsePromptEditorChildren(root: ParentNode): PromptDocument {
  const output = { text: "", atoms: [] as Array<{ id: string; insertAt: number }> };
  let previousWasBlock = false;
  for (const child of Array.from(root.childNodes)) {
    const isBlock =
      child.nodeType === ELEMENT_NODE &&
      ((child as HTMLElement).tagName === "DIV" || (child as HTMLElement).tagName === "P");
    appendCanonicalText(child, output, isBlock && (previousWasBlock || output.text.length > 0));
    previousWasBlock = isBlock;
  }
  return createPromptDocument(output.text, output.atoms);
}

export function parsePromptEditorDom(root: HTMLElement): PromptDocument {
  return parsePromptEditorChildren(root);
}

function documentMatches(left: PromptDocument, right: PromptDocument): boolean {
  return (
    left.text === right.text &&
    left.atoms.length === right.atoms.length &&
    left.atoms.every(
      (atom, index) => atom.id === right.atoms[index]?.id && atom.insertAt === right.atoms[index]?.insertAt,
    )
  );
}

function hostForId(root: HTMLElement, id: string): HTMLElement | null {
  return (
    Array.from(root.querySelectorAll<HTMLElement>(PROMPT_ATOM_HOST_SELECTOR)).find(
      (host) => promptAtomIdByHost.get(host) === id,
    ) ?? null
  );
}

function atomIdImmediatelyBeforePoint(root: HTMLElement, targetNode: Node, targetOffset: number): string | undefined {
  let candidate: Node | null =
    targetNode.nodeType === TEXT_NODE
      ? targetOffset === 0
        ? targetNode.previousSibling
        : null
      : (targetNode.childNodes[targetOffset - 1] ?? null);
  let ancestor: Node | null = targetNode;
  while (!candidate && ancestor && ancestor !== root) {
    candidate = ancestor.previousSibling;
    ancestor = ancestor.parentNode;
  }
  if (!candidate || !isAtomHost(candidate)) return undefined;
  return promptAtomIdByHost.get(candidate as HTMLElement);
}

function readDomPoint(
  root: HTMLElement,
  targetNode: Node,
  targetOffset: number,
): { insertAt: number; afterAtomId?: string } {
  const range = window.document.createRange();
  if (
    typeof range.setStart !== "function" ||
    typeof range.setEnd !== "function" ||
    typeof range.cloneContents !== "function"
  ) {
    return { insertAt: parsePromptEditorDom(root).text.length };
  }
  range.setStart(root, 0);
  range.setEnd(targetNode, targetOffset);
  const prefix = parsePromptEditorChildren(range.cloneContents());
  const afterAtomId = atomIdImmediatelyBeforePoint(root, targetNode, targetOffset);
  return {
    insertAt: prefix.text.length,
    ...(afterAtomId ? { afterAtomId } : {}),
  };
}

function selectedAtomIds(root: HTMLElement): string[] {
  const selection = window.getSelection?.();
  if (!selection || selection.rangeCount === 0 || selection.isCollapsed) return [];
  const range = selection.getRangeAt(0);
  if (!root.contains(range.commonAncestorContainer) && range.commonAncestorContainer !== root) return [];
  const ids: string[] = [];
  for (const host of root.querySelectorAll<HTMLElement>(PROMPT_ATOM_HOST_SELECTOR)) {
    if (!range.intersectsNode(host)) continue;
    const id = promptAtomIdByHost.get(host);
    if (id) ids.push(id);
  }
  return ids;
}

function readSelection(root: HTMLElement, fallback?: PromptDocumentSelection): PromptDocumentSelection {
  const selection = window.getSelection?.();
  if (
    !selection ||
    selection.rangeCount === 0 ||
    !selection.anchorNode ||
    !selection.focusNode ||
    !root.contains(selection.anchorNode) ||
    !root.contains(selection.focusNode)
  ) {
    if (fallback) return fallback;
    const end = parsePromptEditorDom(root).text.length;
    return { start: end, end };
  }
  const anchor = readDomPoint(root, selection.anchorNode, selection.anchorOffset);
  const focus = readDomPoint(root, selection.focusNode, selection.focusOffset);
  const start = Math.min(anchor.insertAt, focus.insertAt);
  const end = Math.max(anchor.insertAt, focus.insertAt);
  const affinity = start === end ? (focus.afterAtomId ?? anchor.afterAtomId) : undefined;
  return { start, end, ...(affinity ? { afterAtomId: affinity } : {}) };
}

function writeCaret(root: HTMLElement, requested: PromptDocumentSelection): void {
  const textLength = parsePromptEditorDom(root).text.length;
  const start = Math.max(0, Math.min(requested.start, textLength));
  const end = Math.max(start, Math.min(requested.end, textLength));
  const locate = (target: number, afterAtomId?: string): { node: Node; offset: number } => {
    if (afterAtomId) {
      const host = hostForId(root, afterAtomId);
      if (host?.parentNode) {
        return { node: host.parentNode, offset: Array.prototype.indexOf.call(host.parentNode.childNodes, host) + 1 };
      }
    }
    const walker = window.document.createTreeWalker(root, SHOW_TEXT, {
      acceptNode: (node) => (node.parentElement?.closest(PROMPT_ATOM_HOST_SELECTOR) ? FILTER_REJECT : FILTER_ACCEPT),
    });
    let node = walker.nextNode();
    while (node) {
      const length = node.textContent?.length ?? 0;
      const prefix = readDomPoint(root, node, 0).insertAt;
      if (target <= prefix + length) return { node, offset: Math.max(0, target - prefix) };
      node = walker.nextNode();
    }
    return { node: root, offset: root.childNodes.length };
  };
  const startPoint = locate(start, start === end ? requested.afterAtomId : undefined);
  const endPoint = locate(end, start === end ? requested.afterAtomId : undefined);
  const range = window.document.createRange();
  if (typeof range.setStart !== "function" || typeof range.setEnd !== "function") {
    return;
  }
  range.setStart(startPoint.node, startPoint.offset);
  range.setEnd(endPoint.node, endPoint.offset);
  const selection = window.getSelection?.();
  selection?.removeAllRanges();
  selection?.addRange(range);
  revealCaret(root, range);
}

/**
 * `addRange` never scrolls: files attached into a full composer left the caret
 * and the newest file below its fold. Only the editor's own box moves — an
 * ancestor scrolled to reveal the caret strands the chat pane off screen.
 */
function revealCaret(root: HTMLElement, range: Range): void {
  const caret = caretRect(range);
  if (caret) root.scrollTop += caretRevealOffset(root.getBoundingClientRect(), caret);
}

/** A caret beside an atom has no box of its own, so the atom's stands in. */
function caretRect(range: Range): { top: number; bottom: number } | null {
  if (typeof range.getClientRects !== "function") return null;
  const rects = range.getClientRects();
  const last = rects[rects.length - 1];
  if (last && last.height > 0) return last;
  const { endContainer, endOffset } = range;
  if (endContainer.nodeType !== ELEMENT_NODE) return null;
  const beside = endContainer.childNodes[endOffset - 1] ?? endContainer.childNodes[endOffset];
  return beside?.nodeType === ELEMENT_NODE ? (beside as Element).getBoundingClientRect() : null;
}

/** How far a vertical scroll box must scroll so the caret is in view: nothing when it is, else to the nearer edge. */
export function caretRevealOffset(
  box: { top: number; bottom: number },
  caret: { top: number; bottom: number },
): number {
  if (caret.bottom > box.bottom) return Math.min(caret.bottom - box.bottom, caret.top - box.top);
  if (caret.top < box.top) return caret.top - box.top;
  return 0;
}

function clipboardFiles(event: ClipboardEvent<HTMLElement>): File[] {
  const files: File[] = [];
  for (const item of Array.from(event.clipboardData.items)) {
    if (item.kind !== "file") continue;
    const file = item.getAsFile();
    if (file) files.push(file);
  }
  return files.length > 0 ? files : Array.from(event.clipboardData.files);
}

function dataTransferFiles(event: DragEvent<HTMLElement>): File[] {
  const itemFiles = Array.from(event.dataTransfer.items)
    .filter((item) => item.kind === "file")
    .map((item) => item.getAsFile())
    .filter((file): file is File => file !== null);
  return itemFiles.length > 0 ? itemFiles : Array.from(event.dataTransfer.files);
}

export const PromptComposerEditor = forwardRef<PromptComposerEditorHandle, PromptComposerEditorProps>(
  function PromptComposerEditor(
    {
      document,
      onDocumentChange,
      renderAtom,
      onPasteFiles,
      onPasteText,
      onDropFiles,
      onDropText,
      onCutAtoms,
      onSubmit,
      enterKeyHint,
      onKeyDown,
      onSelectionChange,
      disabled = false,
      locked = false,
      placeholder,
      ariaLabel,
      ariaControls,
      ariaActiveDescendant,
      className,
      heightClassName = DESKTOP_COMPOSER_HEIGHT_CLASS,
      placeholderClassName,
    },
    ref,
  ) {
    const rootRef = useRef<HTMLDivElement | null>(null);
    const composingRef = useRef(false);
    const savedSelectionRef = useRef<PromptDocumentSelection>({
      start: document.text.length,
      end: document.text.length,
    });
    const hostElementsRef = useRef(new Map<string, HTMLSpanElement>());
    const historyRef = useRef<PromptEditorHistoryEntry[]>([
      {
        document,
        selection: { start: document.text.length, end: document.text.length },
      },
    ]);
    const historyIndexRef = useRef(0);
    const pendingDocumentSelectionRef = useRef<PromptDocumentSelection | null>(null);
    const [, setHostVersion] = useState(0);

    const syncSelection = useCallback((): PromptDocumentSelection => {
      const root = rootRef.current;
      if (!root) return savedSelectionRef.current;
      const next = readSelection(root, savedSelectionRef.current);
      savedSelectionRef.current = next;
      onSelectionChange?.(next);
      return next;
    }, [onSelectionChange]);

    const reconcileDocument = useCallback((nextDocument: PromptDocument, selection?: PromptDocumentSelection) => {
      const root = rootRef.current;
      if (!root) return;
      const existingHosts = hostElementsRef.current;
      const liveIds = new Set(nextDocument.atoms.map((atom) => atom.id));
      for (const id of existingHosts.keys()) if (!liveIds.has(id)) existingHosts.delete(id);

      const fragment = window.document.createDocumentFragment();
      let cursor = 0;
      for (const atom of nextDocument.atoms) {
        if (atom.insertAt > cursor)
          fragment.append(window.document.createTextNode(nextDocument.text.slice(cursor, atom.insertAt)));
        let host = existingHosts.get(atom.id);
        if (!host) {
          host = window.document.createElement("span");
          host.setAttribute(PROMPT_ATOM_HOST_ATTRIBUTE, "");
          host.setAttribute("contenteditable", "false");
          host.className = "inline-flex max-w-full align-middle";
          existingHosts.set(atom.id, host);
        }
        promptAtomIdByHost.set(host, atom.id);
        fragment.append(host);
        cursor = atom.insertAt;
      }
      if (cursor < nextDocument.text.length || nextDocument.atoms.length === 0) {
        fragment.append(window.document.createTextNode(nextDocument.text.slice(cursor)));
      }
      root.replaceChildren(fragment);
      setHostVersion((current) => current + 1);
      const placeCaret = () => {
        const nextSelection = selection ?? pendingDocumentSelectionRef.current ?? savedSelectionRef.current;
        pendingDocumentSelectionRef.current = null;
        savedSelectionRef.current = nextSelection;
        writeCaret(root, nextSelection);
      };
      // Replacing the children drops the caret. While the editor has focus, put it
      // back now, so a key typed before the next frame (right after picking an @
      // mention) lands at the caret instead of the start of the text. The caret is
      // then placed for good: a frame later it would pull a fast keystroke's caret back.
      if (window.document.activeElement === root) {
        placeCaret();
        return;
      }
      window.requestAnimationFrame(() => {
        if (root.isConnected) placeCaret();
      });
    }, []);

    useEffect(() => {
      const root = rootRef.current;
      if (!root || composingRef.current) return;
      const current = parsePromptEditorDom(root);
      if (!documentMatches(current, document)) reconcileDocument(document);
    }, [document, reconcileDocument]);

    // Atoms draw a commit after the caret is placed beside them, then widen as
    // their uploads report back and re-wrap the rows. Whenever that changes the
    // editor's height, the caret is revealed again.
    const drawnHeightRef = useRef(0);
    useLayoutEffect(() => {
      const root = rootRef.current;
      if (!root || root.scrollHeight === drawnHeightRef.current) return;
      drawnHeightRef.current = root.scrollHeight;
      const selection = window.getSelection?.();
      if (!selection?.focusNode || !root.contains(selection.focusNode)) return;
      revealCaret(root, selection.getRangeAt(0));
    });

    useEffect(() => {
      const current = historyRef.current[historyIndexRef.current];
      if (current?.document.text === document.text) return;
      historyRef.current = [{ document, selection: savedSelectionRef.current }];
      historyIndexRef.current = 0;
    }, [document]);

    useEffect(() => {
      const onSelection = () => {
        const root = rootRef.current;
        const selection = window.getSelection?.();
        if (
          !root ||
          !selection?.anchorNode ||
          !selection.focusNode ||
          !root.contains(selection.anchorNode) ||
          !root.contains(selection.focusNode)
        ) {
          return;
        }
        syncSelection();
      };
      window.document.addEventListener("selectionchange", onSelection);
      return () => window.document.removeEventListener("selectionchange", onSelection);
    }, [syncSelection]);

    useImperativeHandle(
      ref,
      () => ({
        focus: (selection) => {
          const root = rootRef.current;
          if (!root) return;
          if (selection) savedSelectionRef.current = selection;
          root.focus();
          writeCaret(root, selection ?? savedSelectionRef.current);
        },
        focusAfterDocumentChange: (selection) => {
          const root = rootRef.current;
          if (!root) return;
          pendingDocumentSelectionRef.current = selection;
          savedSelectionRef.current = selection;
          root.focus();
          writeCaret(root, selection);
        },
        getSelection: () =>
          rootRef.current ? readSelection(rootRef.current, savedSelectionRef.current) : savedSelectionRef.current,
      }),
      [],
    );

    const emitInput = useCallback(() => {
      const root = rootRef.current;
      if (!root) return;
      const selection = readSelection(root, savedSelectionRef.current);
      savedSelectionRef.current = selection;
      const parsed = parsePromptEditorDom(root);
      const remapped = remapPromptDocumentText(document, parsed.text, (insertAt) =>
        adjustInsertionIndexForTextEdit(document.text, parsed.text, insertAt),
      );
      const parsedAtomById = new Map(parsed.atoms.map((atom) => [atom.id, atom] as const));
      const nextDocument = createPromptDocument(
        parsed.text,
        remapped.atoms.map((atom) => parsedAtomById.get(atom.id) ?? atom),
      );
      if (nextDocument.text !== document.text) {
        const nextHistory = historyRef.current.slice(0, historyIndexRef.current + 1);
        nextHistory.push({ document: nextDocument, selection });
        historyRef.current = nextHistory.slice(-100);
        historyIndexRef.current = historyRef.current.length - 1;
      }
      onDocumentChange(nextDocument, selection);
      if (!documentMatches(parsed, nextDocument)) reconcileDocument(nextDocument, selection);
    }, [document, onDocumentChange, reconcileDocument]);

    const pointerSelection = useCallback((event: DragEvent<HTMLDivElement>): PromptDocumentSelection => {
      const doc = window.document as Document & {
        caretPositionFromPoint?: (x: number, y: number) => { offsetNode: Node; offset: number } | null;
        caretRangeFromPoint?: (x: number, y: number) => Range | null;
      };
      const position = doc.caretPositionFromPoint?.(event.clientX, event.clientY);
      if (position && rootRef.current?.contains(position.offsetNode)) {
        const point = readDomPoint(rootRef.current, position.offsetNode, position.offset);
        return {
          start: point.insertAt,
          end: point.insertAt,
          ...(point.afterAtomId ? { afterAtomId: point.afterAtomId } : {}),
        };
      }
      const range = doc.caretRangeFromPoint?.(event.clientX, event.clientY);
      if (range && rootRef.current?.contains(range.startContainer)) {
        const point = readDomPoint(rootRef.current, range.startContainer, range.startOffset);
        return {
          start: point.insertAt,
          end: point.insertAt,
          ...(point.afterAtomId ? { afterAtomId: point.afterAtomId } : {}),
        };
      }
      return savedSelectionRef.current;
    }, []);

    const handleKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
      if (composingRef.current || event.nativeEvent.isComposing) return;
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "z") {
        event.preventDefault();
        const direction = event.shiftKey ? 1 : -1;
        const nextIndex = historyIndexRef.current + direction;
        const entry = historyRef.current[nextIndex];
        if (!entry) return;
        const historicAtomById = new Map(entry.document.atoms.map((atom) => [atom.id, atom] as const));
        const remapped = remapPromptDocumentText(document, entry.document.text, (insertAt) =>
          adjustInsertionIndexForTextEdit(document.text, entry.document.text, insertAt),
        );
        const nextDocument = createPromptDocument(
          entry.document.text,
          remapped.atoms.map((atom) => historicAtomById.get(atom.id) ?? atom),
        );
        historyIndexRef.current = nextIndex;
        savedSelectionRef.current = entry.selection;
        onDocumentChange(nextDocument, entry.selection);
        reconcileDocument(nextDocument, entry.selection);
        return;
      }
      onKeyDown?.(event);
      if (event.defaultPrevented) return;
      if (event.key === "Enter" && !event.shiftKey && onSubmit) {
        event.preventDefault();
        onSubmit();
      }
    };

    const insertPlainText = (text: string): void => {
      const supported = window.document.execCommand?.("insertText", false, text);
      if (!supported) {
        const selection = window.getSelection();
        if (!selection?.rangeCount) return;
        const range = selection.getRangeAt(0);
        range.deleteContents();
        const node = window.document.createTextNode(text);
        range.insertNode(node);
        range.setStartAfter(node);
        range.collapse(true);
        selection.removeAllRanges();
        selection.addRange(range);
        emitInput();
      }
    };

    return (
      <>
        <div className="relative min-w-0 flex-1">
          {!document.text && document.atoms.length === 0 && placeholder ? (
            <span
              className={cn(
                "pointer-events-none absolute inset-x-0 top-0 text-sm leading-relaxed text-muted-foreground",
                TOUCH_TEXT_FLOOR_CLASS,
                placeholderClassName,
              )}
            >
              {placeholder}
            </span>
          ) : null}
          <div
            ref={rootRef}
            role="textbox"
            aria-label={ariaLabel}
            aria-multiline="true"
            enterKeyHint={enterKeyHint}
            aria-disabled={disabled || locked}
            aria-controls={ariaControls}
            aria-activedescendant={ariaActiveDescendant}
            contentEditable={disabled || locked ? false : "plaintext-only"}
            tabIndex={disabled || locked ? -1 : 0}
            suppressContentEditableWarning
            data-prompt-composer-editor
            className={cn(
              "field-sizing-content w-full min-w-0 select-text overflow-y-auto whitespace-pre-wrap break-words bg-transparent text-sm leading-relaxed text-foreground focus:outline-none",
              TOUCH_TEXT_FLOOR_CLASS,
              heightClassName,
              disabled && "cursor-not-allowed opacity-60",
              className,
            )}
            onInput={emitInput}
            onCut={() => {
              if (disabled || locked || composingRef.current) return;
              const root = rootRef.current;
              if (!root) return;
              const ids = selectedAtomIds(root);
              // Let the browser complete its native clipboard write and text
              // input first; atom payload removal is the next task and remains
              // deliberately outside the editor's undo history.
              if (ids.length > 0) window.setTimeout(() => onCutAtoms?.(ids), 0);
            }}
            onBlur={syncSelection}
            onKeyDown={handleKeyDown}
            onCompositionStart={() => {
              composingRef.current = true;
            }}
            onCompositionEnd={() => {
              composingRef.current = false;
              emitInput();
            }}
            onPaste={(event) => {
              if (disabled || locked || composingRef.current) return;
              event.preventDefault();
              const selection = syncSelection();
              const files = clipboardFiles(event);
              if (files.length > 0) {
                onPasteFiles?.(files, selection);
                return;
              }
              const text = event.clipboardData.getData("text/plain");
              if (!text) return;
              if (onPasteText?.(text, selection)) return;
              insertPlainText(text);
            }}
            onDragOver={(event) => {
              if (disabled || locked) return;
              if (event.dataTransfer.types.includes("Files") || event.dataTransfer.types.includes("text/plain")) {
                event.preventDefault();
                event.dataTransfer.dropEffect = "copy";
              }
            }}
            onDrop={(event) => {
              if (disabled || locked || composingRef.current) return;
              const files = dataTransferFiles(event);
              const text = event.dataTransfer.getData("text/plain");
              if (files.length === 0 && !text) return;
              event.preventDefault();
              event.stopPropagation();
              const selection = pointerSelection(event);
              if (files.length > 0) onDropFiles?.(files, selection);
              else if (!onDropText?.(text, selection)) {
                writeCaret(event.currentTarget, selection);
                insertPlainText(text);
              }
            }}
          />
        </div>
        {Array.from(hostElementsRef.current.entries()).map(([id, host]) => createPortal(renderAtom(id), host, id))}
      </>
    );
  },
);
