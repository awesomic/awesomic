import { describe, expect, test } from "bun:test";
import { parseImagegenSingleImage, parseImagegenVariants } from "../imagegen-tool-result";

function mcpEnvelope(payload: unknown): { content: Array<{ type: string; text: string }> } {
  return { content: [{ type: "text", text: JSON.stringify(payload) }] };
}

/**
 * The shape the Anthropic / agent_sdk backend actually persists for
 * `tool_result.output`: a bare array of content parts, NOT wrapped in a
 * `{ content: [...] }` envelope. Confirmed against a live n=4 batch in the
 * worker DB (`output: [{ type: "text", text: "{…variants…}" }]`).
 */
function bareContentParts(payload: unknown): Array<{ type: string; text: string }> {
  return [{ type: "text", text: JSON.stringify(payload) }];
}

const sampleVariant = {
  url: "/projects/p/files/abc.png",
  image_id: "img-1",
  path: "images/abc.png",
  size_bytes: 1234,
  cost_usd: 0.03,
  created_at: "2026-05-28T00:00:00Z",
};

describe("parseImagegenVariants", () => {
  test("parses a 4-variant batch wrapped in MCP envelope", () => {
    const payload = {
      variants: [sampleVariant, sampleVariant, sampleVariant, sampleVariant],
      model: "google/gemini-3.1-flash-image",
      requested_n: 4,
      returned_n: 4,
      total_cost_usd: 0.12,
    };

    const result = parseImagegenVariants(mcpEnvelope(payload));

    expect(result).not.toBeNull();
    expect(result?.variants).toHaveLength(4);
    expect(result?.model).toBe("google/gemini-3.1-flash-image");
    expect(result?.total_cost_usd).toBeCloseTo(0.12, 5);
  });

  test("returns null for a single-image (n=1) response (no variants field)", () => {
    const payload = { url: "/a.png", image_id: "img-1", model: "x" };
    expect(parseImagegenVariants(mcpEnvelope(payload))).toBeNull();
  });

  test("returns null on an empty variants array", () => {
    const payload = { variants: [], model: "x" };
    expect(parseImagegenVariants(mcpEnvelope(payload))).toBeNull();
  });

  test("accepts a bare JSON string (SDK already unwrapped the envelope)", () => {
    const payload = { variants: [sampleVariant], model: "x" };
    const result = parseImagegenVariants(JSON.stringify(payload));
    expect(result?.variants).toHaveLength(1);
  });

  test("skips non-text content parts before the JSON text result", () => {
    const payload = { variants: [sampleVariant], model: "x" };
    const result = parseImagegenVariants({
      content: [
        { type: "image", url: "data:image/png;base64,abc" },
        { type: "text", text: JSON.stringify(payload) },
      ],
    });
    expect(result?.variants).toHaveLength(1);
  });

  test("parses a variant batch from a bare content-parts array (agent_sdk tool_result.output shape)", () => {
    const payload = {
      variants: [sampleVariant, sampleVariant, sampleVariant, sampleVariant],
      model: "google/gemini-3-pro-image",
      requested_n: 4,
      returned_n: 4,
      total_cost_usd: 0.12,
    };

    const result = parseImagegenVariants(bareContentParts(payload));

    expect(result).not.toBeNull();
    expect(result?.variants).toHaveLength(4);
    expect(result?.returned_n).toBe(4);
  });

  test("parses Codex structured_content when the text content array is empty", () => {
    const payload = {
      variants: [sampleVariant, sampleVariant],
      model: "google/gemini-3.1-flash-image",
      returned_n: 2,
    };

    const result = parseImagegenVariants({
      content: [],
      structured_content: payload,
    });

    expect(result?.variants).toHaveLength(2);
    expect(result?.model).toBe("google/gemini-3.1-flash-image");
  });

  test("keeps text content authoritative when a structured field conflicts", () => {
    const result = parseImagegenVariants({
      content: [{ type: "text", text: JSON.stringify({ variants: [sampleVariant], model: "text-model" }) }],
      structured_content: { variants: [sampleVariant, sampleVariant], model: "structured-model" },
    });

    expect(result?.variants).toHaveLength(1);
    expect(result?.model).toBe("text-model");
  });

  test("fails closed instead of falling through malformed text or structured payloads", () => {
    expect(
      parseImagegenVariants({
        content: [{ type: "text", text: "{broken" }],
        structured_content: { variants: [sampleVariant] },
      }),
    ).toBeNull();
    expect(parseImagegenVariants({ structured_content: { variants: [{ image_id: "missing-url" }] } })).toBeNull();
  });

  test("parses an already-unwrapped structured variant payload", () => {
    expect(parseImagegenVariants({ variants: [sampleVariant], returned_n: 1 })?.variants).toHaveLength(1);
  });

  test("skips non-text parts in a bare content-parts array", () => {
    const payload = { variants: [sampleVariant], returned_n: 1 };
    const parts = [
      { type: "image", text: "ignored" },
      { type: "text", text: JSON.stringify(payload) },
    ];
    expect(parseImagegenVariants(parts)?.variants).toHaveLength(1);
  });

  test("preserves partial_errors on a partial-success batch", () => {
    const payload = {
      variants: [sampleVariant, sampleVariant],
      requested_n: 4,
      returned_n: 2,
      partial_errors: ["network glitch", "Image model refused prompt: blocked"],
    };
    const result = parseImagegenVariants(mcpEnvelope(payload));
    expect(result?.partial_errors).toEqual(["network glitch", "Image model refused prompt: blocked"]);
    expect(result?.returned_n).toBe(2);
  });

  test("rejects malformed nested variant and partial error fields", () => {
    expect(parseImagegenVariants(mcpEnvelope({ variants: [{ image_id: "missing-url" }] }))).toBeNull();
    expect(
      parseImagegenVariants(
        mcpEnvelope({
          variants: [sampleVariant],
          partial_errors: ["ok", { message: "not a string" }],
        }),
      ),
    ).toBeNull();
  });

  test("returns null for malformed JSON", () => {
    const envelope = { content: [{ type: "text", text: "{not json" }] };
    expect(parseImagegenVariants(envelope)).toBeNull();
  });

  test("returns null for unrelated tool output shape", () => {
    expect(parseImagegenVariants({ content: [] })).toBeNull();
    expect(parseImagegenVariants(null)).toBeNull();
    expect(parseImagegenVariants(undefined)).toBeNull();
    expect(parseImagegenVariants(42)).toBeNull();
  });
});

describe("parseImagegenSingleImage", () => {
  const single = {
    url: "images/hero.png",
    image_id: "img-1",
    path: "images/hero.png",
    size_bytes: 1234,
    model: "google/gemini-3.1-flash-image",
    cost_usd: 0.03,
    created_at: "2026-05-28T00:00:00Z",
  };

  test("parses an n=1 generate_image envelope and exposes the model", () => {
    const result = parseImagegenSingleImage(mcpEnvelope(single));
    expect(result).not.toBeNull();
    expect(result?.url).toBe("images/hero.png");
    expect(result?.model).toBe("google/gemini-3.1-flash-image");
    expect(result?.cost_usd).toBeCloseTo(0.03, 5);
  });

  test("parses an edit_image result (single image, no variants field)", () => {
    const result = parseImagegenSingleImage(
      bareContentParts({ url: "images/edited.png", image_id: "img-2", model: "x" }),
    );
    expect(result?.url).toBe("images/edited.png");
    expect(result?.model).toBe("x");
  });

  test("parses Codex structuredContent and already-unwrapped single-image results", () => {
    expect(
      parseImagegenSingleImage({
        content: [],
        structuredContent: single,
      })?.image_id,
    ).toBe("img-1");
    expect(parseImagegenSingleImage(single)?.image_id).toBe("img-1");
  });

  test("accepts a bare JSON string (SDK already unwrapped the envelope)", () => {
    expect(parseImagegenSingleImage(JSON.stringify(single))?.image_id).toBe("img-1");
  });

  test("returns null for a variant batch so the variants card wins", () => {
    expect(parseImagegenSingleImage(mcpEnvelope({ variants: [single], model: "x" }))).toBeNull();
  });

  test("returns null for an error/refusal envelope (no url)", () => {
    expect(parseImagegenSingleImage(mcpEnvelope({ error: "model refused" }))).toBeNull();
    expect(parseImagegenSingleImage(mcpEnvelope({ refusal: true, image_id: "img-1" }))).toBeNull();
  });

  test("returns null for malformed JSON and unrelated shapes", () => {
    expect(parseImagegenSingleImage({ content: [{ type: "text", text: "{not json" }] })).toBeNull();
    expect(parseImagegenSingleImage(null)).toBeNull();
    expect(parseImagegenSingleImage(42)).toBeNull();
  });
});
