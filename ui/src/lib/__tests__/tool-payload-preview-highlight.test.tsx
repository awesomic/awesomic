import { describe, expect, mock, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import type { ToolPayloadPreview } from "../tool-payload-preview";
import { renderToolPayloadHighlight, TOOL_PAYLOAD_MAX_AST_NODES } from "../tool-payload-preview-highlight";

const preview: ToolPayloadPreview = {
  text: '{"safe":true}',
  format: "json",
  truncated: false,
  redacted: false,
  omitted: {},
};

describe("renderToolPayloadHighlight", () => {
  test("renders only text and allowlisted token spans", () => {
    const tokenize = mock(() => ({
      type: "root",
      children: [
        { type: "text", value: "{" },
        {
          type: "element",
          tagName: "span",
          properties: { className: ["token", "property"] },
          children: [{ type: "text", value: '"safe"' }],
        },
        { type: "text", value: ":true}" },
      ],
    }));
    const result = renderToolPayloadHighlight(preview, tokenize);
    expect(result.highlighted).toBe(true);
    expect(renderToStaticMarkup(<div>{result.content}</div>)).toBe(
      '<div>{<span class="text-primary">&quot;safe&quot;</span>:true}</div>',
    );
  });

  test("falls back to the exact bounded text for unknown nodes and tokenizer errors", () => {
    const unknown = renderToolPayloadHighlight(preview, () => ({
      type: "root",
      children: [{ type: "element", tagName: "script", properties: {}, children: [] }],
    }));
    expect(unknown).toEqual({ highlighted: false, content: preview.text });

    const failed = renderToolPayloadHighlight(preview, () => {
      throw new Error("tokenizer failed");
    });
    expect(failed).toEqual({ highlighted: false, content: preview.text });
  });

  test("rejects an extra unknown class even when a known token class is present", () => {
    const result = renderToolPayloadHighlight(preview, () => ({
      type: "root",
      children: [
        {
          type: "element",
          tagName: "span",
          properties: { className: ["token", "property", "evil"] },
          children: [{ type: "text", value: preview.text }],
        },
      ],
    }));
    expect(result).toEqual({ highlighted: false, content: preview.text });
  });

  test("rejects inherited token-map names instead of treating them as allowlisted classes", () => {
    const result = renderToolPayloadHighlight(preview, () => ({
      type: "root",
      children: [
        {
          type: "element",
          tagName: "span",
          properties: { className: ["token", "__proto__"] },
          children: [{ type: "text", value: preview.text }],
        },
      ],
    }));
    expect(result).toEqual({ highlighted: false, content: preview.text });
  });

  test("falls back before visiting or rendering more than the AST node budget", () => {
    const children = Array.from({ length: TOOL_PAYLOAD_MAX_AST_NODES }, () => ({ type: "text", value: "x" }));
    const result = renderToolPayloadHighlight(preview, () => ({ type: "root", children }));
    expect(result).toEqual({ highlighted: false, content: preview.text });
  });

  test("highlights representative JSON, HTML, and Bash with the registered core grammars", () => {
    for (const sample of [
      { ...preview, text: '{"safe":true,"count":1}', format: "json" as const },
      { ...preview, text: '<main class="safe">Hello</main>', format: "html" as const },
      { ...preview, text: '#!/bin/bash\nSAFE=yes\necho "$SAFE"', format: "shell" as const },
    ]) {
      expect(renderToolPayloadHighlight(sample).highlighted).toBe(true);
    }
  });
});
