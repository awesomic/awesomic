/**
 * Server-side SlideSpec → standalone HTML renderer.
 *
 * Mirrors the canvas-side `ui/src/components/preview/SlideSpecPreview.tsx`
 * positioning logic but emits a plain HTML document. Used as the
 * "materialization" step that lets HTML-shaped exports (PDF, pptx_screens)
 * work for native-PPTX runs: write a sibling `index.html` next to the
 * agent's `slide.json` and the existing renderers (which screenshot HTML)
 * pick it up without any other change.
 *
 * Coordinate system matches the SlideSpec — pixels at native canvas size
 * (1920×1080 default). Caller is responsible for resolving image paths via
 * `<base href="...">` injection at the renderer level (mirrors pdf.ts and
 * pptx-screens.ts pattern). Image src here passes through verbatim so the
 * Chromium <base href> resolves it the same way it does for HTML decks.
 *
 * No external deps, no React, no JSX — pure string concatenation. Tested in
 * `__tests__/slide-spec-to-html.test.ts`.
 */

import { resolveSafeFont } from "./font-allowlist.ts";
import type { SlideSpec } from "./pptx-sidecar-client.ts";

interface ImageEl {
  type: "image";
  x: number;
  y: number;
  width: number;
  height: number;
  src: string;
  opacity?: number;
}

interface TextEl {
  type: "text";
  x: number;
  y: number;
  width: number;
  height: number;
  content: string;
  fontFamily?: string;
  fontSize?: number;
  fontWeight?: number | string;
  color?: string;
  align?: "left" | "right" | "center" | "justify";
}

interface RectEl {
  type: "rect";
  x: number;
  y: number;
  width: number;
  height: number;
  fillColor: string;
  opacity?: number;
}

function escapeHtml(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

function escapeAttr(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/"/g, "&quot;");
}

function renderText(el: TextEl): string {
  const font = resolveSafeFont(el.fontFamily ?? null);
  const weight =
    typeof el.fontWeight === "number"
      ? el.fontWeight
      : typeof el.fontWeight === "string" && el.fontWeight.toLowerCase() === "bold"
        ? 700
        : 400;
  const styles = [
    `position:absolute`,
    `left:${el.x}px`,
    `top:${el.y}px`,
    `width:${el.width}px`,
    `height:${el.height}px`,
    `font-family:'${font}',system-ui,sans-serif`,
    `font-size:${el.fontSize ?? 28}px`,
    `font-weight:${weight}`,
    `color:${el.color ?? "#000000"}`,
    `text-align:${el.align ?? "left"}`,
    `line-height:1.2`,
    `white-space:pre-wrap`,
    `overflow:hidden`,
  ].join(";");
  return `<div style="${styles}">${escapeHtml(el.content)}</div>`;
}

function renderImage(el: ImageEl): string {
  const styles = [
    `position:absolute`,
    `left:${el.x}px`,
    `top:${el.y}px`,
    `width:${el.width}px`,
    `height:${el.height}px`,
    `object-fit:cover`,
    `opacity:${el.opacity ?? 1}`,
  ].join(";");
  return `<img alt="" src="${escapeAttr(el.src)}" style="${styles}">`;
}

function renderRect(el: RectEl): string {
  const styles = [
    `position:absolute`,
    `left:${el.x}px`,
    `top:${el.y}px`,
    `width:${el.width}px`,
    `height:${el.height}px`,
    `background:${el.fillColor}`,
    `opacity:${el.opacity ?? 1}`,
  ].join(";");
  return `<div style="${styles}"></div>`;
}

function renderElement(el: SlideSpec["elements"][number]): string {
  const e = el as unknown as { type?: string };
  if (e.type === "text") return renderText(el as unknown as TextEl);
  if (e.type === "image") return renderImage(el as unknown as ImageEl);
  if (e.type === "rect") return renderRect(el as unknown as RectEl);
  return "";
}

/**
 * Render a SlideSpec to a standalone HTML document. Output is one full slide
 * sized to the spec's canvas (default 1920×1080). The caller wraps assets
 * via `<base href>` injection at render-time when feeding to Chromium —
 * relative `src` values (e.g. `images/img-abc.jpg`) resolve correctly.
 */
export function slideSpecToHtml(spec: SlideSpec): string {
  const width = spec.width > 0 ? spec.width : 1920;
  const height = spec.height > 0 ? spec.height : 1080;
  const bg = typeof spec.backgroundColor === "string" ? spec.backgroundColor : "#FFFFFF";
  const elementsHtml = spec.elements.map(renderElement).join("");

  // Use display:block on body to anchor the absolutely-positioned slide.
  // No <script>, no external CSS — Chromium screenshot is deterministic
  // without needing networkidle.
  return [
    `<!DOCTYPE html>`,
    `<html lang="en">`,
    `<head>`,
    `<meta charset="UTF-8">`,
    `<meta name="viewport" content="width=${width}, initial-scale=1">`,
    `<title>Slide</title>`,
    `<style>`,
    `html,body{margin:0;padding:0;background:${bg};width:${width}px;height:${height}px;overflow:hidden;}`,
    `body{position:relative;}`,
    `</style>`,
    `</head>`,
    `<body>`,
    elementsHtml,
    `</body>`,
    `</html>`,
  ].join("");
}
