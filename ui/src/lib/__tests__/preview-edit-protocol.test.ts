import { describe, expect, it } from "bun:test";
import {
  isPreviewEditApply,
  isPreviewEditReadyMessage,
  isPreviewEditStylesMessage,
  PREVIEW_EDIT_APPLY_MESSAGE,
  PREVIEW_EDIT_DESKTOP_MEDIA_QUERY,
  PREVIEW_EDIT_DESKTOP_MIN_WIDTH,
  PREVIEW_EDIT_GETSTYLES_MESSAGE,
  PREVIEW_EDIT_MOBILE_MAX_WIDTH,
  PREVIEW_EDIT_PING_MESSAGE,
  PREVIEW_EDIT_QUERY_PROPERTIES,
  PREVIEW_EDIT_READY_MESSAGE,
  PREVIEW_EDIT_STYLES_MESSAGE,
  shouldSuppressPreviewRefresh,
} from "../preview-edit-protocol";

describe("preview-edit protocol constants", () => {
  it("pins the wire-visible message types", () => {
    expect(PREVIEW_EDIT_GETSTYLES_MESSAGE).toBe("somic:edit-getstyles");
    expect(PREVIEW_EDIT_STYLES_MESSAGE).toBe("somic:edit-styles");
    expect(PREVIEW_EDIT_APPLY_MESSAGE).toBe("somic:edit-apply");
    expect(PREVIEW_EDIT_PING_MESSAGE).toBe("somic:edit-ping");
    expect(PREVIEW_EDIT_READY_MESSAGE).toBe("somic:edit-ready");
  });

  it("measures the page's scope with the same breakpoint the saved CSS uses", () => {
    expect(PREVIEW_EDIT_DESKTOP_MEDIA_QUERY).toBe("(min-width: 769px)");
  });

  it("accepts a ready report only from the current document with one of the two scopes", () => {
    const documentNonce = "current-document";
    const ready = { type: PREVIEW_EDIT_READY_MESSAGE, scope: "desktop", nonce: documentNonce };

    expect(isPreviewEditReadyMessage(ready, documentNonce)).toBe(true);
    expect(isPreviewEditReadyMessage({ ...ready, scope: "mobile" }, documentNonce)).toBe(true);
    // A srcDoc navigation keeps the iframe WindowProxy, so this is the exact
    // stale report that source-window matching alone must reject.
    expect(isPreviewEditReadyMessage({ ...ready, nonce: "previous-document" }, documentNonce)).toBe(false);
    expect(isPreviewEditReadyMessage({ ...ready, scope: "tablet" }, documentNonce)).toBe(false);
    expect(isPreviewEditReadyMessage({ type: PREVIEW_EDIT_READY_MESSAGE, scope: "desktop" }, documentNonce)).toBe(
      false,
    );
    expect(isPreviewEditReadyMessage({ ...ready, type: PREVIEW_EDIT_STYLES_MESSAGE }, documentNonce)).toBe(false);
    expect(isPreviewEditReadyMessage(null, documentNonce)).toBe(false);
  });

  it("pins the media-scope breakpoints straddling the md breakpoint", () => {
    expect(PREVIEW_EDIT_DESKTOP_MIN_WIDTH).toBe(769);
    expect(PREVIEW_EDIT_MOBILE_MAX_WIDTH).toBe(768);
    // The two scopes must not overlap, or a desktop edit would also match mobile.
    expect(PREVIEW_EDIT_DESKTOP_MIN_WIDTH).toBeGreaterThan(PREVIEW_EDIT_MOBILE_MAX_WIDTH);
  });

  it("exposes a non-empty foundation property set", () => {
    expect(PREVIEW_EDIT_QUERY_PROPERTIES).toContain("color");
    expect(PREVIEW_EDIT_QUERY_PROPERTIES).toContain("backgroundImage");
    expect(PREVIEW_EDIT_QUERY_PROPERTIES).toContain("WebkitBackgroundClip");
    expect(PREVIEW_EDIT_QUERY_PROPERTIES).toContain("WebkitTextFillColor");
    expect(PREVIEW_EDIT_QUERY_PROPERTIES).toContain("fontSize");
    expect(PREVIEW_EDIT_QUERY_PROPERTIES).toContain("transform");
    expect(PREVIEW_EDIT_QUERY_PROPERTIES).toContain("width");
    expect(PREVIEW_EDIT_QUERY_PROPERTIES).toContain("height");
    expect(PREVIEW_EDIT_QUERY_PROPERTIES).toContain("paddingTop");
    expect(PREVIEW_EDIT_QUERY_PROPERTIES).toContain("paddingLeft");
    expect(PREVIEW_EDIT_QUERY_PROPERTIES).toContain("marginLeft");
    expect(PREVIEW_EDIT_QUERY_PROPERTIES).toContain("marginRight");
    expect(new Set(PREVIEW_EDIT_QUERY_PROPERTIES).size).toBe(PREVIEW_EDIT_QUERY_PROPERTIES.length);
  });
});

describe("isPreviewEditStylesMessage", () => {
  const valid = {
    type: PREVIEW_EDIT_STYLES_MESSAGE,
    requestId: "r1",
    selector: "h1:nth-of-type(1)",
    tag: "h1",
    text: "Hello",
    computed: { color: "rgb(0, 0, 0)", fontSize: "48px" },
    inlineCss: "",
    editableText: "Hello",
    imageSrc: null,
  };

  it("accepts a well-formed reply (editableText/imageSrc string or null)", () => {
    expect(isPreviewEditStylesMessage(valid)).toBe(true);
    expect(isPreviewEditStylesMessage({ ...valid, editableText: null })).toBe(true);
    expect(isPreviewEditStylesMessage({ ...valid, imageSrc: "hero.png" })).toBe(true);
  });

  it("rejects wrong type / missing fields / non-string computed values / bad editableText / bad imageSrc", () => {
    expect(isPreviewEditStylesMessage({ ...valid, type: "somic:preview-hit" })).toBe(false);
    expect(isPreviewEditStylesMessage({ ...valid, requestId: "" })).toBe(false);
    expect(isPreviewEditStylesMessage({ ...valid, selector: "" })).toBe(false);
    expect(isPreviewEditStylesMessage({ ...valid, computed: { color: 12 } })).toBe(false);
    expect(isPreviewEditStylesMessage({ ...valid, computed: null })).toBe(false);
    expect(isPreviewEditStylesMessage({ ...valid, editableText: 5 })).toBe(false);
    expect(isPreviewEditStylesMessage({ ...valid, imageSrc: 5 })).toBe(false);
    expect(isPreviewEditStylesMessage(null)).toBe(false);
    expect(isPreviewEditStylesMessage("nope")).toBe(false);
  });
});

describe("isPreviewEditApply", () => {
  it("accepts a set-style payload", () => {
    expect(
      isPreviewEditApply({
        selector: "h1:nth-of-type(1)",
        op: "set-style",
        property: "color",
        value: "#ff0000",
        viewport: "desktop",
      }),
    ).toBe(true);
  });

  it("accepts a set-text payload (including empty string)", () => {
    expect(isPreviewEditApply({ selector: "h1:nth-of-type(1)", op: "set-text", value: "New" })).toBe(true);
    expect(isPreviewEditApply({ selector: "h1:nth-of-type(1)", op: "set-text", value: "" })).toBe(true);
  });

  it("accepts a sync payload (full style + text + image state)", () => {
    expect(
      isPreviewEditApply({
        op: "sync",
        styles: [{ selector: "h1:nth-of-type(1)", property: "color", value: "#000", viewport: "desktop" }],
        texts: [{ selector: "h1:nth-of-type(1)", value: "Hi" }],
        images: [{ selector: "img:nth-of-type(1)", value: "new.png" }],
      }),
    ).toBe(true);
    expect(isPreviewEditApply({ op: "sync", styles: [], texts: [], images: [] })).toBe(true);
  });

  it("rejects a sync payload with malformed style, text or image decls", () => {
    expect(
      isPreviewEditApply({
        op: "sync",
        styles: [{ selector: "h1", property: "color", value: "x", viewport: "tablet" }],
        texts: [],
        images: [],
      }),
    ).toBe(false);
    expect(isPreviewEditApply({ op: "sync", styles: [], texts: [{ selector: "", value: "x" }], images: [] })).toBe(
      false,
    );
    expect(isPreviewEditApply({ op: "sync", styles: "nope", texts: [], images: [] })).toBe(false);
    expect(isPreviewEditApply({ op: "sync", styles: [], texts: [], images: [{ selector: "", value: "x" }] })).toBe(
      false,
    );
    expect(isPreviewEditApply({ op: "sync", styles: [], texts: [] })).toBe(false);
  });

  it("rejects bad ops, missing fields, and invalid viewports", () => {
    expect(isPreviewEditApply({ selector: "h1", op: "delete", value: "x" })).toBe(false);
    expect(isPreviewEditApply({ selector: "", op: "set-text", value: "x" })).toBe(false);
    expect(
      isPreviewEditApply({ selector: "h1", op: "set-style", property: "color", value: "red", viewport: "tablet" }),
    ).toBe(false);
    expect(
      isPreviewEditApply({ selector: "h1", op: "set-style", property: "", value: "red", viewport: "desktop" }),
    ).toBe(false);
    expect(isPreviewEditApply(null)).toBe(false);
  });
});

describe("shouldSuppressPreviewRefresh", () => {
  it("suppresses only the edited file while edit-mode is active", () => {
    expect(shouldSuppressPreviewRefresh("index.html", "index.html", true)).toBe(true);
  });

  it("does not suppress other files, or when inactive / no edited path", () => {
    expect(shouldSuppressPreviewRefresh("index.html", "styles.css", true)).toBe(false);
    expect(shouldSuppressPreviewRefresh("index.html", "index.html", false)).toBe(false);
    expect(shouldSuppressPreviewRefresh(null, "index.html", true)).toBe(false);
  });

  it("lets a frame still showing an ended session's edits reload, even after Edit is entered again", () => {
    expect(shouldSuppressPreviewRefresh("index.html", "index.html", true, false)).toBe(false);
  });
});
