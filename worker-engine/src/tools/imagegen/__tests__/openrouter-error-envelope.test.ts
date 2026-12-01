import { expect, test } from "bun:test";
import {
  GENERATION_ERROR_MAX_CHARS,
  redactGenerationError,
  sanitizeGenerationError,
} from "@/queue/video-error-messages.ts";
import { OpenRouterResponseError, openRouterErrorEnvelope } from "../openrouter-error-envelope.ts";

// OpenRouter: "the 200 status and headers go out before the model produces any
// tokens"; a later failure is a 200 "whose JSON body holds only an error object"
// (https://openrouter.ai/docs/api-reference/errors). For a policy block,
// metadata.raw carries the provider's own payload.
const POLICY_BLOCK = {
  error: {
    code: 400,
    message: "Provider returned error",
    metadata: {
      provider_name: "OpenAI",
      raw: JSON.stringify({
        error: { message: "Your request was rejected by the safety system.", code: "moderation_blocked" },
      }),
    },
  },
};

test("a 200 body holding only the error envelope becomes a provider error with its code and reason", () => {
  const error = openRouterErrorEnvelope(POLICY_BLOCK, 200);
  expect(error).toBeInstanceOf(OpenRouterResponseError);
  expect(error?.kind).toBe("provider_error");
  expect(error?.status).toBe(400);
  expect(error?.message).toBe(
    "OpenRouter API error (400): Provider returned error: Your request was rejected by the safety system.",
  );
});

test("moderation reasons and a raw object are read; a missing code falls back to the HTTP status", () => {
  const error = openRouterErrorEnvelope(
    { error: { message: "Input flagged", metadata: { reasons: ["violence", "self-harm"] } } },
    200,
  );
  expect(error?.status).toBe(200);
  expect(error?.message).toBe("OpenRouter API error (200): Input flagged: violence, self-harm");
  expect(
    openRouterErrorEnvelope(
      { error: { code: 502, message: "Provider returned error", metadata: { raw: { message: "upstream timeout" } } } },
      200,
    )?.message,
  ).toBe("OpenRouter API error (502): Provider returned error: upstream timeout");
  expect(openRouterErrorEnvelope({ error: { code: 502 } }, 200)?.message).toBe(
    "OpenRouter API error (502): no reason given",
  );
});

test("a reason that repeats the message is not doubled", () => {
  expect(
    openRouterErrorEnvelope({ error: { code: 500, message: "Internal", metadata: { raw: "Internal" } } }, 200)?.message,
  ).toBe("OpenRouter API error (500): Internal");
});

// The provider can echo the request's prompt in its error. Redaction matches
// the prompt exactly, so the envelope must hand it over unreflowed and uncut;
// whitespace collapsing and the length cap happen after redaction.
const MULTILINE_PROMPT = "A quiet harbour at dawn,\n  two fishing boats,\n\tfog over the water";
const LONG_PROMPT = `Private brief for the Northwind rebrand: ${"teal gradient, ".repeat(60)}end.`;

for (const [label, prompt] of [
  ["multiline", MULTILINE_PROMPT],
  ["longer than 500 characters", LONG_PROMPT],
] as const) {
  test(`a ${label} prompt echoed in the envelope is redacted from logs and tool errors`, () => {
    for (const body of [
      { error: { code: 400, message: `Rejected prompt: ${prompt}` } },
      {
        error: {
          code: 400,
          message: "Provider returned error",
          metadata: { raw: { message: `Bad input: ${prompt}` } },
        },
      },
      {
        error: {
          code: 400,
          message: "Provider returned error",
          metadata: { raw: JSON.stringify({ error: { message: `Bad input: ${prompt}` } }) },
        },
      },
    ]) {
      const message = openRouterErrorEnvelope(body, 200)?.message ?? "";
      expect(message).toContain(prompt);
      for (const shown of [
        redactGenerationError(message, [prompt]),
        sanitizeGenerationError(message, "image", [prompt]),
      ]) {
        expect(shown).toContain("[request input]");
        expect(shown).not.toContain("fishing boats");
        expect(shown).not.toContain("teal gradient");
        expect(shown.length).toBeLessThanOrEqual(GENERATION_ERROR_MAX_CHARS);
      }
    }
  });
}

test("a long raw body is bounded once redacted", () => {
  const long = openRouterErrorEnvelope(
    { error: { code: 400, message: "Bad", metadata: { raw: "x ".repeat(5000) } } },
    200,
  );
  expect(redactGenerationError(long?.message ?? "", []).length).toBeLessThanOrEqual(GENERATION_ERROR_MAX_CHARS);
});

test("only an error object is an envelope: a success, a job record with a string error, or a primitive is not", () => {
  expect(openRouterErrorEnvelope({ data: [{ b64_json: "iVBORw0KGgo=" }] }, 200)).toBeNull();
  expect(openRouterErrorEnvelope({ id: "job", status: "failed", error: "Generation failed" }, 200)).toBeNull();
  expect(openRouterErrorEnvelope(null, 200)).toBeNull();
  expect(openRouterErrorEnvelope("error", 200)).toBeNull();
});

test("the logged shape names keys, types and lengths, never the provider's words", () => {
  const error = openRouterErrorEnvelope(POLICY_BLOCK, 200);
  const shape = JSON.stringify(error?.responseShape);
  expect(shape).toContain("provider_name");
  expect(shape).not.toContain("safety system");
  expect(shape).not.toContain("OpenAI");
});
