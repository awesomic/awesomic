import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { PREVIEW_DOCUMENT_MESSAGE } from "@/lib/preview-document-width";
import {
  isPreviewArrowMessage,
  PREVIEW_ARROW_MESSAGE_TYPE,
  shouldIgnorePreviewArrowKey,
  withPreviewRuntime,
} from "../preview-arrow-relay";

describe("withPreviewRuntime", () => {
  it("always injects the scroll relay + scroll report, but no arrow relay when relaying is off", () => {
    const out = withPreviewRuntime("<html><body>hi</body></html>", false);
    expect(out).toContain("somic:preview-scroll");
    // Reverse channel: iframe reports its live scroll position so pins can track
    // the document instead of sticking to the viewport.
    expect(out).toContain("somic:preview-scrolled");
    expect(out).not.toContain("somic:preview-arrow-key");
    expect(out).toMatch(/<script>[\s\S]*<\/script><\/body>/);
    // Relayed scroll must force instant behavior so pages that declare
    // `scroll-behavior: smooth` don't animate every wheel notch (which makes
    // comment-mode scrolling crawl).
    expect(out).toContain('behavior:"instant"');
  });

  it("injects the document width report under the message type the preview listens for", () => {
    const out = withPreviewRuntime("<html><body>hi</body></html>", false);
    expect(out).toContain(`type:${JSON.stringify(PREVIEW_DOCUMENT_MESSAGE)}`);
    expect(out).toContain('meta[name="viewport" i]');
    expect(out).toContain("nonce:null");
    expect(withPreviewRuntime("<html><body>hi</body></html>", false, "doc-1")).toContain('nonce:"doc-1"');
  });

  it("hides linked images only while they load and restores honest error fallbacks", () => {
    const out = withPreviewRuntime(
      '<html><body><img data-somic-preview-linked-image="" aria-busy="true" src="large.png" alt="Large image"></body></html>',
      false,
    );

    expect(out).toContain("img[data-somic-preview-linked-image]{visibility:hidden!important}");
    expect(out).toContain('addEventListener("load",done,{once:true})');
    expect(out).toContain('addEventListener("error",done,{once:true})');
    expect(out).toContain("removeAttribute(attr)");
    expect(out).toContain('removeAttribute("aria-busy")');
    expect(out).toContain("image.complete");
  });

  it("injects both relays immediately before </body> when relaying is on", () => {
    const out = withPreviewRuntime("<html><body>hi</body></html>", true);
    expect(out).toContain("somic:preview-arrow-key");
    expect(out).toContain("somic:preview-scroll");
    // The scripts are injected as the last children of <body> (before the closing tag).
    expect(out).toMatch(/<script>[\s\S]*<\/script><\/body>/);
  });

  it("appends the relay scripts when there is no </body>", () => {
    const out = withPreviewRuntime("<div>fragment</div>", true);
    expect(out.startsWith("<div>fragment</div>")).toBe(true);
    expect(out).toContain("somic:preview-arrow-key");
    expect(out).toContain("somic:preview-scroll");
  });

  it("exports a guard for the relay message type", () => {
    expect(PREVIEW_ARROW_MESSAGE_TYPE).toBe("somic:preview-arrow-key");
    expect(isPreviewArrowMessage("somic:preview-arrow-key")).toBe(true);
    expect(isPreviewArrowMessage("somic:artifact-preview-height")).toBe(false);
  });

  it("always injects the visual-editor runtime wired to the protocol contracts", () => {
    const out = withPreviewRuntime("<html><head></head><body>hi</body></html>", false);
    // Listens for both parent→iframe edit messages and replies with the styles message.
    expect(out).toContain("somic:edit-getstyles");
    expect(out).toContain("somic:edit-apply");
    expect(out).toContain("somic:edit-styles");
    // Live edits land in a dedicated style element, media-scoped per the spike's
    // breakpoints so a desktop edit can't break mobile.
    expect(out).toContain('id="somic-live-edits"');
    expect(out).toContain("min-width: 769px");
    expect(out).toContain("max-width: 768px");
    // getstyles reports the single-text-node value so the panel can offer a
    // text-content control; the sync op replaces the whole live edit state.
    expect(out).toContain("editableText");
    expect(out).toContain('d.op==="sync"');
    // Foundation property list is single-sourced from the protocol.
    expect(out).toContain("fontSize");
    // Guarded so it installs once.
    expect(out).toContain("__somicPreviewEdit");
  });

  it("announces the edit runtime with the scope the page renders at", () => {
    const out = withPreviewRuntime("<html><head></head><body>hi</body></html>", false, "document-1");
    // Posted on install, answered on a parent ping, re-posted when the page
    // crosses the breakpoint the saved CSS uses.
    expect(out).toContain("somic:edit-ready");
    expect(out).toContain("somic:edit-ping");
    expect(out).toContain('nonce:"document-1"');
    expect(out).toContain(JSON.stringify("(min-width: 769px)"));
    expect(out).toContain('addEventListener("change",ready)');
    // One unsupported computed property must not void the whole styles reply.
    expect(out).toContain('computed[QP[i]]=cs[QP[i]]||""');
  });
});

describe("shouldIgnorePreviewArrowKey", () => {
  // The guard uses `instanceof HTMLElement`; provide a stub element class for the
  // headless (no-DOM) bun-test environment.
  class StubElement {
    isContentEditable = false;
    tagName = "DIV";
    constructor(overrides: Partial<{ isContentEditable: boolean; tagName: string }> = {}) {
      Object.assign(this, overrides);
    }
  }
  let prevHTMLElement: unknown;
  beforeAll(() => {
    prevHTMLElement = (globalThis as { HTMLElement?: unknown }).HTMLElement;
    (globalThis as { HTMLElement?: unknown }).HTMLElement = StubElement;
  });
  afterAll(() => {
    (globalThis as { HTMLElement?: unknown }).HTMLElement = prevHTMLElement;
  });

  function keyEvent(overrides: Record<string, unknown>): KeyboardEvent {
    return {
      defaultPrevented: false,
      altKey: false,
      ctrlKey: false,
      metaKey: false,
      target: null,
      ...overrides,
    } as KeyboardEvent;
  }

  it("ignores when a modifier is held or the event was already handled", () => {
    expect(shouldIgnorePreviewArrowKey(keyEvent({ altKey: true }))).toBe(true);
    expect(shouldIgnorePreviewArrowKey(keyEvent({ ctrlKey: true }))).toBe(true);
    expect(shouldIgnorePreviewArrowKey(keyEvent({ metaKey: true }))).toBe(true);
    expect(shouldIgnorePreviewArrowKey(keyEvent({ defaultPrevented: true }))).toBe(true);
  });

  it("does not ignore when the target is not an element", () => {
    expect(shouldIgnorePreviewArrowKey(keyEvent({ target: null }))).toBe(false);
    expect(shouldIgnorePreviewArrowKey(keyEvent({ target: {} }))).toBe(false);
  });

  it("ignores when focus is in an editable field", () => {
    expect(shouldIgnorePreviewArrowKey(keyEvent({ target: new StubElement({ tagName: "INPUT" }) }))).toBe(true);
    expect(shouldIgnorePreviewArrowKey(keyEvent({ target: new StubElement({ tagName: "TEXTAREA" }) }))).toBe(true);
    expect(shouldIgnorePreviewArrowKey(keyEvent({ target: new StubElement({ tagName: "SELECT" }) }))).toBe(true);
    expect(shouldIgnorePreviewArrowKey(keyEvent({ target: new StubElement({ isContentEditable: true }) }))).toBe(true);
  });

  it("does not ignore a plain arrow press on a non-editable element", () => {
    expect(shouldIgnorePreviewArrowKey(keyEvent({ target: new StubElement({ tagName: "DIV" }) }))).toBe(false);
  });
});
