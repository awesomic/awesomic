/**
 * Reject-based SVG validator for user-uploaded `.svg` files.
 *
 * An SVG is executable XML: it can carry `<script>`, `on*` event handlers,
 * `<foreignObject>` HTML, SMIL animations that retarget attributes, and
 * `javascript:` / external `href` references. We must guarantee an uploaded
 * SVG cannot hijack a session or smuggle non-SVG content.
 */

import { parseHTML } from "linkedom";

export const SVG_MIME = "image/svg+xml";

export const MAX_SVG_BYTES = 5 * 1024 * 1024;

const FORBIDDEN_TAGS = new Set([
  "script",
  "iframe",
  "object",
  "embed",
  "audio",
  "video",
  "handler",
  "set",
  "animate",
  "animatetransform",
  "animatemotion",
  "animatecolor",
]);

const CSS_DENY = String.raw`url\s*\(|@import|expression\s*\(|javascript:|behavior:|-moz-binding|image-set\s*\(|<|\\`;
const STYLE_VALUE_DENY = new RegExp(`${CSS_DENY}|>`, "i");
// A `<style>` sheet also needs `>` for child selectors; `<` still can't appear.
const STYLE_SHEET_DENY = new RegExp(CSS_DENY, "i");

// `url(#id)` points inside this SVG (gradients, clip paths, masks), so it can't fetch anything.
// Localized design tools put non-ASCII letters in ids, e.g. `#_名称未設定グラデーション_2`.
const SAME_DOCUMENT_URL = /url\(\s*(?:#[\p{L}\p{N}_.:-]*|"#[\p{L}\p{N}_.:-]*"|'#[\p{L}\p{N}_.:-]*')\s*\)/giu;
const CDATA_WRAPPER = /^\s*<!\[CDATA\[((?:(?!\]\]>)[\s\S])*)\]\]>\s*$/;
// The entities an XML parser decodes in `<style>` text, in a single pass.
const XML_ENTITY = /&(?:#x([0-9a-f]+)|#(\d+)|(lt|gt|quot|apos|amp));/gi;
const XML_NAMED_ENTITY: Record<string, string> = { lt: "<", gt: ">", quot: '"', apos: "'", amp: "&" };

// An XML prefix (`<h:script xmlns:h="…/xhtml">`) still names a real element to the browser.
// linkedom never applies a DTD, so a declaration (an entity, an attribute default) could add markup
// only the browser sees.
const RAW_DENY =
  /<(?:[^\s<>/:]+:)?script[\s/>]|<!(?:entity|attlist|element|notation)|<\?xml-stylesheet|\son[a-z]+\s*=|javascript:/i;
// linkedom ends a processing instruction at the first `>`, the browser at `?>`. Tested on the raw
// text: XML decodes no reference inside a PI, so `&#63;>` does not end it.
const SPLIT_PROCESSING_INSTRUCTION = /<\?(?:[^>]*[^?>])?>/;
// The browser decodes by the declared encoding and we read UTF-8; these read every ASCII byte the
// same way. ISO-2022-JP, for one, drops escape bytes, so `scr\x1b(Bipt` becomes `script` there.
const XML_DECLARED_ENCODING = /^\uFEFF?\s*<\?xml\s[^>]*?\bencoding\s*=\s*["']([^"']*)["']/i;
const SAFE_XML_ENCODINGS = new Set(["utf-8", "us-ascii", "iso-8859-1", "windows-1252"]);
const RAW_FOREIGN_OBJECT = /<(?:[^\s<>/:]+:)?foreignobject[\s/>]/gi;

// Figma exports an angular gradient or a background blur as a `<foreignObject>` holding an
// empty HTML `<div>` painted only by its `style` (`conic-gradient(…)`, `backdrop-filter`).
// That is the one shape admitted; the `style` still goes through the CSS check below.
const FOREIGN_OBJECT_DIV_ATTRS = new Set(["xmlns", "style"]);
const ELEMENT_NODE = 1;
const TEXT_NODE = 3;

const FRAGMENT_REF = /^#/;
const SAFE_DATA_IMAGE = /^data:image\/(png|jpe?g|gif|webp|avif)[;,]/i;

export type SvgSanitizeResult = { ok: true; svg: string } | { ok: false; error: string };

export function looksLikeSvg(input: string): boolean {
  let s = input.replace(/^﻿/, "").trimStart();
  s = s.replace(/^<\?xml[^>]*\?>/i, "").trimStart();
  for (;;) {
    const next = s
      .replace(/^<!--[\s\S]*?-->/, "")
      .replace(/^<!doctype[^>]*>/i, "")
      .trimStart();
    if (next === s) break;
    s = next;
  }
  return /^<svg[\s>]/i.test(s);
}

function decodeEntities(value: string): string {
  return value
    .replace(/&#x([0-9a-f]+);?/gi, (_m, hex) => String.fromCodePoint(Number.parseInt(hex, 16)))
    .replace(/&#(\d+);?/g, (_m, dec) => String.fromCodePoint(Number.parseInt(dec, 10)))
    .replace(/&colon;/gi, ":")
    .replace(/&amp;/gi, "&");
}

function stripBlankAndControl(value: string): string {
  let out = "";
  for (const ch of value) {
    const code = ch.codePointAt(0) ?? 0;
    if (code <= 0x20 || code === 0x7f) continue;
    out += ch;
  }
  return out;
}

function decodeXmlText(text: string): string {
  return text.replace(
    XML_ENTITY,
    (match, hex: string | undefined, dec: string | undefined, name: string | undefined) => {
      if (name) return XML_NAMED_ENTITY[name.toLowerCase()] ?? match;
      const code = hex ? Number.parseInt(hex, 16) : Number.parseInt(dec ?? "", 10);
      return code <= 0x10ffff ? String.fromCodePoint(code) : match;
    },
  );
}

// Checks CSS exactly as the browser will read it: the parser has already decoded
// attribute values, and `<style>` text is decoded here unless it sits in CDATA.
function isUnsafeCss(css: string, deny: RegExp): boolean {
  return deny.test(css.replace(SAME_DOCUMENT_URL, ""));
}

function isUnsafeStyleSheet(text: string): boolean {
  const cdata = CDATA_WRAPPER.exec(text);
  if (cdata) return isUnsafeCss(cdata[1] ?? "", STYLE_SHEET_DENY);
  const css = decodeXmlText(text);
  // A character reference that survived decoding is malformed; don't guess how a parser reads it.
  return css.includes("&#") || isUnsafeCss(css, STYLE_SHEET_DENY);
}

// Rules match the local name, so a prefixed `<h:script>` or `foo:href` can't slip past them.
function localName(name: string): string {
  return name.slice(name.lastIndexOf(":") + 1).toLowerCase();
}

// Any other node fails, including a comment: linkedom reads CDATA as one, the browser as text.
function isPaintOnlyForeignObject(el: Element): boolean {
  return (Array.from(el.childNodes) as Node[]).every((node) => {
    if (node.nodeType === TEXT_NODE) return (node.textContent ?? "").trim() === "";
    if (node.nodeType !== ELEMENT_NODE) return false;
    const child = node as Element;
    return (
      localName(child.tagName) === "div" &&
      (Array.from(child.attributes) as Attr[]).every((attr) => FOREIGN_OBJECT_DIV_ATTRS.has(attr.name.toLowerCase())) &&
      isPaintOnlyForeignObject(child)
    );
  });
}

function isUnsafeRef(rawValue: string): boolean {
  const v = stripBlankAndControl(decodeEntities(rawValue));
  if (v === "") return false;
  if (FRAGMENT_REF.test(v)) return false;
  if (SAFE_DATA_IMAGE.test(v)) return false;
  return true;
}

export function sanitizeSvg(input: string): SvgSanitizeResult {
  if (typeof input !== "string") return { ok: false, error: "svg must be a string" };
  if (input.length > MAX_SVG_BYTES) return { ok: false, error: "svg too large" };
  if (!looksLikeSvg(input)) return { ok: false, error: "not an svg document" };
  if (RAW_DENY.test(decodeEntities(input)) || SPLIT_PROCESSING_INSTRUCTION.test(input)) {
    return { ok: false, error: "disallowed construct in svg" };
  }
  const encoding = XML_DECLARED_ENCODING.exec(input)?.[1]?.toLowerCase();
  if (encoding !== undefined && !SAFE_XML_ENCODINGS.has(encoding)) {
    return { ok: false, error: "disallowed construct in svg" };
  }

  let document: Document;
  try {
    ({ document } = parseHTML(`<!DOCTYPE html><html><body>${input}</body></html>`) as { document: Document });
  } catch (err) {
    return { ok: false, error: `svg parse error: ${String(err)}` };
  }

  const elements = Array.from(document.querySelectorAll("svg, svg *")) as Element[];
  let foreignObjects = 0;
  for (const el of elements) {
    const tag = localName(el.tagName);
    if (FORBIDDEN_TAGS.has(tag)) return { ok: false, error: `forbidden element: ${tag}` };
    if (tag === "foreignobject") {
      if (!isPaintOnlyForeignObject(el)) return { ok: false, error: `forbidden element: ${tag}` };
      foreignObjects += 1;
    }

    for (const attr of Array.from(el.attributes) as Attr[]) {
      const name = localName(attr.name);
      const value = attr.value ?? "";
      if (name.startsWith("on")) return { ok: false, error: `event handler attribute: ${attr.name.toLowerCase()}` };
      if (name === "href" || name === "src") {
        if (isUnsafeRef(value)) return { ok: false, error: `unsafe reference in ${attr.name.toLowerCase()}` };
      }
      if (name === "style" && isUnsafeCss(value, STYLE_VALUE_DENY)) {
        return { ok: false, error: "disallowed content in style attribute" };
      }
    }

    if (tag === "style" && isUnsafeStyleSheet(el.textContent ?? "")) {
      return { ok: false, error: "disallowed content in <style> element" };
    }
  }

  // The browser parses an SVG as XML and linkedom parses it as HTML. A `<foreignObject>` that
  // linkedom read as text or left outside `<svg>` was never shape-checked, so refuse the file.
  if ((input.match(RAW_FOREIGN_OBJECT)?.length ?? 0) !== foreignObjects) {
    return { ok: false, error: "disallowed construct in svg" };
  }

  return { ok: true, svg: input };
}

const _MALICIOUS_CANARY = `<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>`;
const _BENIGN_CANARY = `<svg xmlns="http://www.w3.org/2000/svg"><rect width="1" height="1"/></svg>`;
const _BENIGN_STYLE_CANARY = `<svg xmlns="http://www.w3.org/2000/svg"><defs><style>.cls-1{fill:url(#linear-gradient);}</style></defs><rect class="cls-1" width="1" height="1"/></svg>`;
if (sanitizeSvg(_MALICIOUS_CANARY).ok) {
  throw new Error("svg-sanitize self-test failed: malicious canary was accepted");
}
if (!sanitizeSvg(_BENIGN_CANARY).ok) {
  throw new Error("svg-sanitize self-test failed: benign sample was rejected");
}
if (!sanitizeSvg(_BENIGN_STYLE_CANARY).ok) {
  throw new Error("svg-sanitize self-test failed: benign <style> with url(#…) was rejected");
}
