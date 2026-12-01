import { describe, expect, it } from "bun:test";
import {
  acceptPreviewDocumentReport,
  framedPreviewScale,
  isPhoneLikeDocumentWidth,
  isSamePreviewDocumentReport,
  PREVIEW_DOCUMENT_MESSAGE,
  parseDeclaredViewportWidth,
  parsePreviewDocumentReport,
  resolveNarrowPreviewDocument,
  resolvePreviewContentHeight,
} from "@/lib/preview-document-width";

describe("parseDeclaredViewportWidth", () => {
  it("reads a fixed pixel width the page declares", () => {
    expect(parseDeclaredViewportWidth("width=393")).toBe(393);
    expect(parseDeclaredViewportWidth("initial-scale=1, width = 390.5")).toBe(391);
    expect(parseDeclaredViewportWidth("WIDTH=375;user-scalable=no")).toBe(375);
  });

  it("ignores device-width and a page without a width", () => {
    expect(parseDeclaredViewportWidth("width=device-width, initial-scale=1")).toBeNull();
    expect(parseDeclaredViewportWidth("initial-scale=1")).toBeNull();
    expect(parseDeclaredViewportWidth("min-width=393")).toBeNull();
    expect(parseDeclaredViewportWidth(null)).toBeNull();
    expect(parseDeclaredViewportWidth("width=0")).toBeNull();
  });
});

describe("resolveNarrowPreviewDocument", () => {
  const desktop = { renderWidth: 1950, clientWidth: 1950, clientHeight: 1100, bodyBottom: 1100 };

  it("renders a page that declares a narrow viewport at its declared width", () => {
    expect(resolveNarrowPreviewDocument({ ...desktop, viewportMeta: "width=393", bodyExtent: 1950 })).toEqual({
      width: 393,
      renderAtWidth: true,
      height: 1100,
    });
  });

  it("crops a page whose body itself is fixed narrow, keeping the desktop layout width", () => {
    expect(resolveNarrowPreviewDocument({ ...desktop, viewportMeta: null, bodyExtent: 390 })).toEqual({
      width: 390,
      renderAtWidth: false,
      height: 1100,
    });
  });

  it("leaves an ordinary full-width page alone", () => {
    expect(
      resolveNarrowPreviewDocument({ ...desktop, viewportMeta: "width=device-width", bodyExtent: 1950 }),
    ).toBeNull();
    // Rounding of the reported body edge must not read as narrow.
    expect(resolveNarrowPreviewDocument({ ...desktop, viewportMeta: null, bodyExtent: 1949.4 })).toBeNull();
  });

  it("leaves a declared width at or above the render width alone", () => {
    expect(resolveNarrowPreviewDocument({ ...desktop, viewportMeta: "width=1950", bodyExtent: 1950 })).toBeNull();
    expect(resolveNarrowPreviewDocument({ ...desktop, viewportMeta: "width=2400", bodyExtent: 1950 })).toBeNull();
  });

  it("ends the frame where a short page ends, so the page background below it is not shown", () => {
    expect(
      resolveNarrowPreviewDocument({ ...desktop, viewportMeta: "width=393", bodyExtent: 1950, bodyBottom: 844 }),
    ).toEqual({ width: 393, renderAtWidth: true, height: 844 });
    // Stable once the frame has shrunk to it: the body still ends at the viewport bottom.
    expect(
      resolveNarrowPreviewDocument({
        ...desktop,
        viewportMeta: "width=393",
        bodyExtent: 393,
        clientWidth: 393,
        clientHeight: 844,
        bodyBottom: 844,
      }),
    ).toEqual({ width: 393, renderAtWidth: true, height: 844 });
  });

  it("lets a page taller than the panel fill it and scroll", () => {
    expect(
      resolveNarrowPreviewDocument({ ...desktop, viewportMeta: "width=393", bodyExtent: 1950, bodyBottom: 3200 }),
    ).toEqual({ width: 393, renderAtWidth: true, height: null });
  });

  it("waits for a measurement before deciding", () => {
    expect(resolveNarrowPreviewDocument({ ...desktop, viewportMeta: null, bodyExtent: 0 })).toBeNull();
  });
});

describe("isPhoneLikeDocumentWidth", () => {
  it("treats 430px and below as a phone screen", () => {
    expect(isPhoneLikeDocumentWidth(393)).toBe(true);
    expect(isPhoneLikeDocumentWidth(430)).toBe(true);
    expect(isPhoneLikeDocumentWidth(431)).toBe(false);
  });
});

describe("parsePreviewDocumentReport", () => {
  it("accepts the report the injected script sends", () => {
    const report = {
      viewportMeta: "width=393",
      bodyExtent: 1950,
      bodyBottom: 844,
      clientWidth: 1950,
      clientHeight: 1100,
      nonce: "doc-a",
    };
    expect(parsePreviewDocumentReport({ type: PREVIEW_DOCUMENT_MESSAGE, ...report })).toEqual(report);
    expect(parsePreviewDocumentReport({ type: PREVIEW_DOCUMENT_MESSAGE, ...report, viewportMeta: null })).toEqual({
      ...report,
      viewportMeta: null,
    });
  });

  it("rejects another message type or malformed fields", () => {
    expect(parsePreviewDocumentReport({ type: "somic:preview-scrolled", bodyExtent: 1, clientWidth: 1 })).toBeNull();
    expect(
      parsePreviewDocumentReport({ type: PREVIEW_DOCUMENT_MESSAGE, viewportMeta: 3, bodyExtent: 1, clientWidth: 1 }),
    ).toBeNull();
    expect(
      parsePreviewDocumentReport({
        type: PREVIEW_DOCUMENT_MESSAGE,
        viewportMeta: null,
        bodyExtent: Number.NaN,
        clientWidth: 1,
      }),
    ).toBeNull();
    expect(
      parsePreviewDocumentReport({ type: PREVIEW_DOCUMENT_MESSAGE, viewportMeta: null, bodyExtent: 1, clientWidth: 1 }),
    ).toBeNull();
    expect(parsePreviewDocumentReport(null)).toBeNull();
  });
});

describe("acceptPreviewDocumentReport", () => {
  const frameWindow = {};
  const report = {
    type: PREVIEW_DOCUMENT_MESSAGE,
    viewportMeta: "width=393",
    bodyExtent: 1950,
    bodyBottom: 844,
    clientWidth: 1950,
    clientHeight: 1100,
    nonce: "doc-b",
  };

  it("accepts a report from this preview's frame for the document it currently holds", () => {
    expect(acceptPreviewDocumentReport(report, frameWindow, frameWindow, "doc-b")).toMatchObject({ bodyBottom: 844 });
  });

  it("rejects a late report from the previous document still in the same frame", () => {
    expect(acceptPreviewDocumentReport({ ...report, nonce: "doc-a" }, frameWindow, frameWindow, "doc-b")).toBeNull();
  });

  it("rejects a report from another window or without a document token", () => {
    expect(acceptPreviewDocumentReport(report, {}, frameWindow, "doc-b")).toBeNull();
    expect(acceptPreviewDocumentReport(report, frameWindow, null, "doc-b")).toBeNull();
    expect(acceptPreviewDocumentReport({ ...report, nonce: null }, frameWindow, frameWindow, null)).toBeNull();
  });
});

describe("isSamePreviewDocumentReport", () => {
  const base = {
    viewportMeta: null,
    bodyExtent: 390,
    bodyBottom: 844,
    clientWidth: 1950,
    clientHeight: 1100,
    nonce: "a",
  };

  it("treats a change in any reported size as a new report", () => {
    expect(isSamePreviewDocumentReport(base, { ...base })).toBe(true);
    expect(isSamePreviewDocumentReport(base, { ...base, clientHeight: 900 })).toBe(false);
    expect(isSamePreviewDocumentReport(base, { ...base, bodyBottom: 900 })).toBe(false);
    expect(isSamePreviewDocumentReport(null, base)).toBe(false);
  });
});

describe("resolvePreviewContentHeight", () => {
  const report = { viewportMeta: null, bodyExtent: 375, clientWidth: 375, nonce: "a" };

  it("returns where a short page ends", () => {
    expect(resolvePreviewContentHeight({ ...report, bodyBottom: 852, clientHeight: 1100 })).toBe(852);
    // Still the same once the frame has shrunk to it.
    expect(resolvePreviewContentHeight({ ...report, bodyBottom: 852, clientHeight: 852 })).toBe(852);
  });

  it("returns null for a page taller than the viewport, or before a measurement", () => {
    expect(resolvePreviewContentHeight({ ...report, bodyBottom: 3000, clientHeight: 1100 })).toBeNull();
    expect(resolvePreviewContentHeight({ ...report, bodyBottom: 0, clientHeight: 1100 })).toBeNull();
    expect(resolvePreviewContentHeight(null)).toBeNull();
  });
});

describe("framedPreviewScale", () => {
  it("keeps a 16px gutter when there is room and never shrinks a device that fits", () => {
    expect(framedPreviewScale(1256, 393)).toBe(1);
    expect(framedPreviewScale(393, 375)).toBe(1);
    expect(framedPreviewScale(393, 393)).toBe(1);
  });

  it("scales a device wider than the panel to the panel, with no gutter", () => {
    expect(framedPreviewScale(393, 768)).toBeCloseTo(393 / 768);
  });
});
