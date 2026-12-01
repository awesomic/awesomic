/**
 * Tests for transcript-media.ts — eliding inline base64 image payloads from
 * tool_result content before it is persisted / replayed in the chat transcript.
 *
 * Root cause being guarded (see transcript-media.ts header): browser MCP tools
 * return screenshots as {type:"image", data:<~1MB base64>} blocks that get
 * stored verbatim in agent_messages.content and re-streamed on every chat open.
 */

import { describe, expect, test } from "bun:test";
import { elideInlineImageData, serializeJsonbContent, truncateLargeToolInput } from "../transcript-media.ts";

/** Real NUL char (built without embedding a raw NUL byte in this source file). */
const NUL = String.fromCharCode(0);

const bigBase64 = "A".repeat(20_000);

describe("elideInlineImageData", () => {
  test("elides an MCP-shaped image block ({type:image, data, mimeType}) in an array", () => {
    const input = [
      { type: "text", text: "Here is the page" },
      { type: "image", data: bigBase64, mimeType: "image/jpeg" },
    ];
    const out = elideInlineImageData(input) as Array<Record<string, unknown>>;
    expect(out[0]).toEqual({ type: "text", text: "Here is the page" });
    expect(out[1]).toEqual({
      type: "image",
      elided: true,
      mimeType: "image/jpeg",
      bytes: Math.floor((bigBase64.length * 3) / 4),
    });
    // No base64 survives anywhere in the serialized output.
    expect(JSON.stringify(out)).not.toContain(bigBase64);
  });

  test("elides an Anthropic-API-shaped image block ({type:image, source:{data}})", () => {
    const input = [{ type: "image", source: { type: "base64", media_type: "image/png", data: bigBase64 } }];
    const out = elideInlineImageData(input) as Array<Record<string, unknown>>;
    expect(out[0]).toEqual({
      type: "image",
      elided: true,
      mimeType: "image/png",
      bytes: Math.floor((bigBase64.length * 3) / 4),
    });
  });

  test("recurses into a nested content array", () => {
    const input = { content: [{ type: "image", data: bigBase64, mimeType: "image/jpeg" }] };
    const out = elideInlineImageData(input) as { content: Array<Record<string, unknown>> };
    expect(out.content[0]?.elided).toBe(true);
    expect(JSON.stringify(out)).not.toContain(bigBase64);
  });

  test("elides Cursor's nested success image while preserving its sibling receipt", () => {
    const receipt = '{"artifact_path":"index.html","viewport":{"width":1280,"height":800}}';
    const input = {
      success: {
        content: [{ image: { data: bigBase64, mimeType: "image/jpeg" } }, { text: { text: receipt } }],
      },
    };
    const out = elideInlineImageData(input) as {
      success: { content: Array<Record<string, unknown>> };
    };
    expect(out.success.content[0]).toEqual({
      image: { type: "image", elided: true, mimeType: "image/jpeg", bytes: Math.floor((bigBase64.length * 3) / 4) },
    });
    expect(out.success.content[1]).toEqual({ text: { text: receipt } });
    expect(JSON.stringify(out)).not.toContain(bigBase64);
  });

  test("leaves small data strings untouched (not a screenshot)", () => {
    const input = [{ type: "image", data: "tiny", mimeType: "image/jpeg" }];
    expect(elideInlineImageData(input)).toBe(input); // same reference — nothing changed
  });

  test("leaves plain text / string output untouched", () => {
    expect(elideInlineImageData("just a string")).toBe("just a string");
    const arr = [{ type: "text", text: "matches: 12" }];
    expect(elideInlineImageData(arr)).toBe(arr);
  });

  test("is idempotent — already-elided content is returned unchanged", () => {
    const once = elideInlineImageData([{ type: "image", data: bigBase64, mimeType: "image/jpeg" }]);
    const twice = elideInlineImageData(once);
    expect(twice).toBe(once);
  });

  test("passes through null / undefined / numbers", () => {
    expect(elideInlineImageData(null)).toBe(null);
    expect(elideInlineImageData(undefined)).toBe(undefined);
    expect(elideInlineImageData(42)).toBe(42);
  });

  test("handles a mixed array, eliding only the heavy image blocks", () => {
    const input = [
      { type: "text", text: "ok" },
      { type: "image", data: bigBase64, mimeType: "image/jpeg" },
      { type: "image", data: "small", mimeType: "image/jpeg" },
    ];
    const out = elideInlineImageData(input) as Array<Record<string, unknown>>;
    expect(out[1]?.elided).toBe(true);
    expect(out[2]).toEqual({ type: "image", data: "small", mimeType: "image/jpeg" });
  });
});

describe("serializeJsonbContent", () => {
  test("strips a raw NUL from a string field; surrounding text survives", () => {
    const out = serializeJsonbContent({ output: `PDF${NUL}x` });
    expect(out.includes(NUL)).toBe(false); // no raw NUL escapes into the ::jsonb bind
    expect(JSON.parse(out).output).toBe("PDFx"); // valid JSON, NUL gone, text kept
  });

  test("strips NUL from nested object + array fields at any depth", () => {
    const out = serializeJsonbContent({ a: { b: [`x${NUL}y`], c: `${NUL}z${NUL}` } });
    const parsed = JSON.parse(out);
    expect(parsed.a.b[0]).toBe("xy");
    expect(parsed.a.c).toBe("z");
    expect(out.includes(NUL)).toBe(false);
  });

  test("replaces an unpaired surrogate so the ::jsonb cast still accepts the row", () => {
    // Postgres answers `invalid input syntax for type json — Unicode low
    // surrogate must follow a high surrogate` and drops the whole INSERT: the
    // same failure as the NUL above, with a different code point.
    const cases: Array<[string, string]> = [
      ["progress \uD83D", "progress \uFFFD"],
      ["\uDE00 done", "\uFFFD done"],
      ["a\uD800b\uDFFFc", "a\uFFFDb\uFFFDc"],
    ];
    for (const [text, expected] of cases) {
      const out = serializeJsonbContent({ nested: [{ text }] });
      expect(out).not.toMatch(/\\u[dD][89abAB][0-9a-fA-F]{2}/); // no escaped lone surrogate reaches the bind
      expect(JSON.parse(out).nested[0].text).toBe(expected);
    }
  });

  test("keeps a whole emoji intact", () => {
    const out = serializeJsonbContent({ text: "shipped 🚀" });
    expect(JSON.parse(out).text).toBe("shipped 🚀");
  });

  test("is a no-op for clean content — byte-identical to JSON.stringify", () => {
    const clean = { type: "message", role: "user", text: "hello world", n: 1 };
    expect(serializeJsonbContent(clean)).toBe(JSON.stringify(clean));
  });

  test("output always round-trips through JSON.parse", () => {
    expect(JSON.parse(serializeJsonbContent({ x: 1 }))).toEqual({ x: 1 });
    expect(JSON.parse(serializeJsonbContent({ output: `${NUL}only` })).output).toBe("only");
  });

  test("preserves legitimate literal backslash-u-0000 TEXT (regression: not a post-stringify split)", () => {
    // `literal` is the six-character text backslash-u-0-0-0-0, NOT a real NUL.
    // A naive `.split("\\u0000")` on the serialized string would delete that
    // escape and produce invalid JSON; the replacer must leave this untouched.
    const literal = "a\\u0000b";
    const out = serializeJsonbContent({ t: literal });
    expect(JSON.parse(out).t).toBe(literal); // text preserved
    expect(() => JSON.parse(out)).not.toThrow(); // still valid JSON
  });

  test("handles a bare string and a NUL-only string", () => {
    expect(JSON.parse(serializeJsonbContent(`a${NUL}b`))).toBe("ab");
    expect(JSON.parse(serializeJsonbContent(NUL))).toBe("");
  });
});

describe("truncateLargeToolInput (oversized tool_use input)", () => {
  const big = "x".repeat(200_000);

  test("elides an oversized string value in a Write-style input", () => {
    const out = truncateLargeToolInput({ file_path: "index.html", content: big }) as Record<string, string>;
    expect(out.file_path).toBe("index.html"); // small field untouched
    expect(out.content).not.toBe(big);
    expect(out.content).toContain("elided 200000 chars");
  });

  test("elides oversized strings nested in arrays / objects at any depth", () => {
    const out = truncateLargeToolInput({ edits: [{ new_string: big }] }) as {
      edits: Array<{ new_string: string }>;
    };
    expect(out.edits[0]?.new_string).toContain("elided");
  });

  test("is a no-op (same reference) when nothing is oversized", () => {
    const small = { file_path: "a.txt", content: "hello", flags: [1, 2, 3] };
    expect(truncateLargeToolInput(small)).toBe(small);
  });

  test("leaves a normal large-ish string under the cap intact", () => {
    const under = "y".repeat(1000);
    expect(truncateLargeToolInput({ content: under })).toEqual({ content: under });
  });

  test("handles a bare oversized string and passes primitives through", () => {
    expect(truncateLargeToolInput(big)).toContain("elided");
    expect(truncateLargeToolInput(42)).toBe(42);
    expect(truncateLargeToolInput(null)).toBe(null);
  });
});
