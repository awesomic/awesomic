import { describe, expect, test } from "bun:test";
import type { SlideSpec } from "../pptx-sidecar-client.ts";
import { slideSpecToHtml } from "../slide-spec-to-html.ts";

const minimal: SlideSpec = { width: 1920, height: 1080, elements: [] };

describe("slideSpecToHtml", () => {
  test("emits a valid HTML5 document", () => {
    const html = slideSpecToHtml(minimal);
    expect(html.startsWith("<!DOCTYPE html>")).toBe(true);
    expect(html).toContain("<html");
    expect(html).toContain("<body");
    expect(html.endsWith("</html>")).toBe(true);
  });

  test("body sized to spec width × height", () => {
    const html = slideSpecToHtml({ width: 1080, height: 1920, elements: [] });
    expect(html).toContain("width:1080px");
    expect(html).toContain("height:1920px");
  });

  test("backgroundColor applied to body", () => {
    const html = slideSpecToHtml({ ...minimal, backgroundColor: "#0B0F19" });
    expect(html).toContain("background:#0B0F19");
  });

  test("default white background when omitted", () => {
    const html = slideSpecToHtml(minimal);
    expect(html).toContain("background:#FFFFFF");
  });

  test("text element renders absolute-positioned with safe font", () => {
    const html = slideSpecToHtml({
      ...minimal,
      elements: [
        {
          type: "text",
          x: 100,
          y: 200,
          width: 800,
          height: 100,
          content: "Hello",
          fontFamily: "Arial",
          fontSize: 48,
          fontWeight: 700,
          color: "#FF0000",
          align: "center",
        },
      ],
    });
    expect(html).toContain("Hello");
    expect(html).toContain("left:100px");
    expect(html).toContain("top:200px");
    expect(html).toContain("font-family:'Arial'");
    expect(html).toContain("font-size:48px");
    expect(html).toContain("font-weight:700");
    expect(html).toContain("color:#FF0000");
    expect(html).toContain("text-align:center");
  });

  test("unknown font family resolves to Calibri", () => {
    const html = slideSpecToHtml({
      ...minimal,
      elements: [{ type: "text", x: 0, y: 0, width: 100, height: 50, content: "x", fontFamily: "Inter" }],
    });
    expect(html).toContain("font-family:'Calibri'");
    expect(html).not.toContain("'Inter'");
  });

  test("text content is HTML-escaped", () => {
    const html = slideSpecToHtml({
      ...minimal,
      elements: [{ type: "text", x: 0, y: 0, width: 100, height: 50, content: "<script>alert(1)</script>" }],
    });
    expect(html).not.toContain("<script>alert(1)</script>");
    expect(html).toContain("&lt;script&gt;");
  });

  test("image element renders as <img> with passthrough src", () => {
    const html = slideSpecToHtml({
      ...minimal,
      elements: [
        {
          type: "image",
          x: 50,
          y: 60,
          width: 200,
          height: 200,
          src: "images/hero.jpg",
        },
      ],
    });
    expect(html).toContain('<img alt=""');
    expect(html).toContain('src="images/hero.jpg"');
    expect(html).toContain("left:50px");
    expect(html).toContain("width:200px");
  });

  test("image src with quotes is attribute-escaped", () => {
    const html = slideSpecToHtml({
      ...minimal,
      elements: [{ type: "image", x: 0, y: 0, width: 100, height: 100, src: 'foo"onerror="alert(1)' }],
    });
    expect(html).not.toContain('"onerror="alert(1)');
    expect(html).toContain("&quot;");
  });

  test("rect element renders as positioned div", () => {
    const html = slideSpecToHtml({
      ...minimal,
      elements: [{ type: "rect", x: 0, y: 1020, width: 1920, height: 60, fillColor: "#3B82F6", opacity: 0.85 }],
    });
    expect(html).toContain("background:#3B82F6");
    expect(html).toContain("opacity:0.85");
  });

  test("element ordering preserved", () => {
    const html = slideSpecToHtml({
      ...minimal,
      elements: [
        { type: "rect", x: 0, y: 0, width: 100, height: 100, fillColor: "#FF0000" },
        { type: "text", x: 0, y: 0, width: 100, height: 50, content: "above" },
      ],
    });
    expect(html.indexOf("#FF0000")).toBeLessThan(html.indexOf("above"));
  });
});
