import { describe, expect, it } from "bun:test";
import { GENERATION_ERROR_MAX_CHARS, redactGenerationError, sanitizeGenerationError } from "../video-error-messages.ts";

describe("sanitizeGenerationError", () => {
  it("maps a content-policy rejection to actionable rephrase guidance and drops vendor + support codes", () => {
    const raw =
      "OpenRouter video generation failed: The prompt could not be submitted due to the interests of third-party content providers. Please modify your prompt and try again. Support codes: 35561575";
    const out = sanitizeGenerationError(raw, "video", []);
    expect(out).toBe(
      "This prompt was rejected by the content filter. Try rephrasing — avoid copyrighted characters, brands, or real people.",
    );
    expect(out.toLowerCase()).not.toContain("openrouter");
    expect(out).not.toContain("35561575");
    expect(out.toLowerCase()).not.toContain("support code");
  });

  it("matches generic 'content policy' / 'moderation' phrasings too", () => {
    expect(sanitizeGenerationError("Request blocked by content policy", "image", [])).toContain("content filter");
    expect(sanitizeGenerationError("flagged by moderation", "video", [])).toContain("content filter");
  });

  it("maps 'no image data' to a declined-prompt hint (vendor stripped)", () => {
    const out = sanitizeGenerationError("No image data found in OpenRouter response", "image", []);
    expect(out).toBe(
      "No image came back — this usually means the prompt was declined (often copyrighted characters, brands, or real people). Try rephrasing.",
    );
    expect(out.toLowerCase()).not.toContain("openrouter");
  });

  it("maps rate-limit errors to a friendly busy message", () => {
    expect(sanitizeGenerationError("OpenRouter video rate limit exceeded: foo", "video", [])).toBe(
      "The service is busy right now. Wait a moment, then retry.",
    );
    expect(sanitizeGenerationError("HTTP 429 Too Many Requests", "image", [])).toBe(
      "The service is busy right now. Wait a moment, then retry.",
    );
  });

  it("maps timeouts to a friendly timeout message", () => {
    expect(sanitizeGenerationError("OpenRouter video generation timed out after 600000ms", "video", [])).toBe(
      "Generation took too long and timed out. Try again.",
    );
  });

  it("maps unsupported model/input errors to model-selection guidance", () => {
    expect(
      sanitizeGenerationError(
        "UNSUPPORTED_VIDEO_MODEL_INPUT: kwaivgi/kling-v3.0-pro does not support reference image input",
        "video",
        [],
      ),
    ).toBe(
      "This model does not support the connected video inputs. Pick a compatible model or remove the unsupported keyframe/reference connection.",
    );
  });

  it("maps provider resolution rejections to model settings guidance", () => {
    expect(
      sanitizeGenerationError(
        'OpenRouter video API error (400): {"error":{"message":"the parameter resolution specified in the request is not valid for model dreamina-seedance-2-0-fast in i2v Request id: abc","code":400}}',
        "video",
        [],
      ),
    ).toBe(
      "The selected video model does not support that resolution for this mode. Use a supported model preset or lower the output resolution, then retry.",
    );
  });

  it("strips vendor branding but keeps the descriptive remainder for unmapped errors", () => {
    const out = sanitizeGenerationError("OpenRouter video content was empty", "video", []);
    expect(out.toLowerCase()).not.toContain("openrouter");
    expect(out.toLowerCase()).toContain("empty");
    expect(out).toBe("Video content was empty");
  });

  it("keeps the word 'failed' for unmapped provider failures (no vendor leak)", () => {
    const out = sanitizeGenerationError(
      "OpenRouter video generation failed: provider rejected the prompt",
      "video",
      [],
    );
    expect(out).toContain("failed");
    expect(out.toLowerCase()).not.toContain("openrouter");
  });

  it("passes through our own already-clean messages unchanged", () => {
    expect(sanitizeGenerationError("Clip sequence has no clips to export", "export", [])).toBe(
      "Clip sequence has no clips to export",
    );
  });

  it("falls back to a job-type-specific message when nothing is left after stripping", () => {
    expect(sanitizeGenerationError("OpenRouter", "image", [])).toBe("Image generation failed — try again.");
    expect(sanitizeGenerationError("", "video", [])).toBe("Video generation failed — try again.");
  });

  it("keeps a provider's real-person image rejection readable instead of hiding it", () => {
    // Recorded 2026-10-16 from a direct Seedance 2.5 submit with a face first frame.
    const raw =
      'OpenRouter video API error (400): {"error":{"message":"HTTP 400: {\\"error\\":{\\"code\\":\\"InputImageSensitiveContentDetected.PrivacyInformation\\",\\"message\\":\\"The request failed because the input image \'content[1]\' may contain real person. Request id: 0217921530891650eb\\",\\"param\\":\\"content[1]\\",\\"type\\":\\"BadRequest\\"}}","code":400}}';
    const out = sanitizeGenerationError(raw, "video", []);
    expect(out).toContain("InputImageSensitiveContentDetected.PrivacyInformation");
    expect(out).toContain("may contain real person");
    expect(out.toLowerCase()).not.toContain("openrouter");
  });

  it("removes data URIs, bearer tokens, and API keys a provider echoes back", () => {
    const raw =
      'bad request: image "data:image/png;base64,iVBORw0KGgoAAAANSUhEUg==" rejected; auth Bearer sk-or-v1-abcdef0123456789abcdef; key sk-ant-api03-XYZxyz0123456789_abc';
    const out = sanitizeGenerationError(raw, "video", []);
    expect(out).not.toContain("data:image");
    expect(out).not.toContain("iVBORw0KGgo");
    expect(out).not.toContain("sk-or-v1-abcdef");
    expect(out).not.toContain("sk-ant-api03");
    expect(out).toContain("bad request");
    expect(out).toContain("rejected");
  });

  it("caps every message at GENERATION_ERROR_MAX_CHARS", () => {
    const out = sanitizeGenerationError(`provider said ${"x".repeat(5_000)}`, "image", []);
    expect(out.length).toBeLessThanOrEqual(GENERATION_ERROR_MAX_CHARS);
    expect(GENERATION_ERROR_MAX_CHARS).toBe(300);
    expect(out.startsWith("provider said")).toBe(true);
  });

  it("is stable when applied twice (consumers may re-sanitize an untrusted copy)", () => {
    const inputs = [
      "flagged by moderation",
      "No image data found in OpenRouter response",
      "OpenRouter video generation timed out after 600000ms",
      `HTTP 400: ${"y".repeat(400)} data:image/png;base64,AAAA Bearer abc.def`,
    ];
    for (const input of inputs) {
      const once = sanitizeGenerationError(input, "video", []);
      expect(sanitizeGenerationError(once, "video", [])).toBe(once);
    }
  });
});

describe("redactGenerationError", () => {
  const prompt = "a secret product launch teaser for ACME";
  const signedFrame = "https://bucket.s3.amazonaws.com/frames/face.png?X-Amz-Signature=abc123&X-Amz-Expires=600";

  it("removes the request's own prompt and signed image URL from an echoing 422 body", () => {
    const body = JSON.stringify({
      detail: [{ loc: ["body", "prompt"], msg: "too long", input: prompt }],
      frame: signedFrame,
    });
    const reason = redactGenerationError(`HTTP 422: ${body}`, [prompt, signedFrame]);
    expect(reason).toContain("HTTP 422");
    expect(reason).toContain("too long");
    expect(reason).not.toContain("ACME");
    expect(reason).not.toContain("X-Amz-Signature");
  });

  it("removes a JSON-escaped echo, a slash-escaped one, and a signed URL it was not told about", () => {
    const quoted = 'say "hello" to the team / launch';
    const escaped = JSON.stringify(quoted).slice(1, -1);
    const reason = redactGenerationError(
      `bad input ${escaped} and ${escaped.replaceAll("/", "\\/")} from https:\\/\\/cdn.example.com\\/x.png?sig=zzz`,
      [quoted],
    );
    expect(reason).not.toContain("hello");
    expect(reason).not.toContain("launch");
    expect(reason).not.toContain("sig=zzz");
  });

  it("removes a signed URL whose query is HTML-safe JSON-escaped, with the signature last", () => {
    const url =
      "https://b.s3.amazonaws.com/f.png?X-Amz-Expires=600&X-Amz-Credential=AKIAEXAMPLE&X-Amz-Signature=deadbeef99";
    const goEscaped = url.replaceAll("&", "\\u0026");
    expect(redactGenerationError(`failed to download ${goEscaped} end`, [])).toBe("failed to download [URL] end");
    expect(redactGenerationError(`bad frame ${goEscaped.replaceAll("/", "\\/")} end`, [url])).toBe(
      "bad frame [request input] end",
    );
  });

  it("removes a prompt echoed with non-ASCII characters written as \\uXXXX escapes", () => {
    const prompt = "Кіт на даху & <sunset> in Kyiv";
    const asciiEscaped = JSON.stringify(prompt)
      .slice(1, -1)
      .replace(/[\u0080-\uffff]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`)
      .replace(/&/g, "\\u0026")
      .replace(/</g, "\\u003c")
      .replace(/>/g, "\\u003e");
    expect(redactGenerationError(`prompt "${asciiEscaped}" rejected`, [prompt])).toBe(
      'prompt "[request input]" rejected',
    );
  });

  it("removes a JSON-escaped data URI and a long base64 run, including one broken up by escaped slashes", () => {
    const reason = redactGenerationError(
      `got data:image\\/png;base64,iVBORw0KGgo\\/AAAA and ${"Q".repeat(400)} end`,
      [],
    );
    expect(reason).not.toContain("iVBORw0KGgo");
    expect(reason).not.toContain("QQQQ");
    expect(reason).toContain("end");
    const split = Array.from({ length: 6 }, () => "R".repeat(60)).join("\\/");
    expect(redactGenerationError(`blob ${split} end`, [])).toBe("blob [base64] end");
  });

  it("removes a prompt that itself contains backslashes, echoed plain or once-escaped", () => {
    const prompt = "render the folder C:\\temp\\new\\tests as a neon sign";
    const escaped = JSON.stringify(prompt).slice(1, -1);
    expect(redactGenerationError(`invalid input "${prompt}" too long`, [prompt])).toBe(
      'invalid input "[request input]" too long',
    );
    expect(redactGenerationError(`invalid input "${escaped}" too long`, [prompt])).toBe(
      'invalid input "[request input]" too long',
    );
  });

  it("removes an emoji prompt echoed ASCII-only as a surrogate pair, and shows the emoji itself", () => {
    const prompt = "🚀 launch teaser for Jane Doe at ACME";
    const asciiEscaped = JSON.stringify(prompt)
      .slice(1, -1)
      .replace(/[\u0080-\uffff]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`);
    expect(asciiEscaped).toContain("\\ud83d\\ude80");
    expect(redactGenerationError(`rejected: ${asciiEscaped}`, [prompt])).toBe("rejected: [request input]");
    expect(sanitizeGenerationError("bad \\ud83d\\ude80 sign", "video", [])).toBe("bad 🚀 sign");
  });

  it("leaves \\b and \\f as written so a log line never carries a backspace or form feed", () => {
    expect(redactGenerationError("path C:\\build\\final rest", [])).toBe("path C:\\build\\final rest");
  });

  it("never emits NUL or a lone surrogate from a \\u escape", () => {
    const out = redactGenerationError("bad \\u0000 byte and \\ud83d half, tab \\u0009 ok", []);
    expect(out).not.toContain("\0");
    expect(out).toContain("\\u0000");
    expect(out).toContain("\\ud83d");
    expect(out).not.toContain("\\u0009");
    expect(sanitizeGenerationError("bad \\u0000 byte", "video", [])).not.toContain("\0");
  });

  it("keeps a signed URL inside one redacted span even when it is nested deeper than the decode bound", () => {
    let body =
      "failed https://b.s3.amazonaws.com/f.png?X-Amz-Credential=AKIAEXAMPLE&X-Amz-Signature=deadbeefsecret end";
    for (let level = 0; level < 4; level++) body = JSON.stringify(body).slice(1, -1).replaceAll("&", "\\u0026");
    const out = redactGenerationError(body, []);
    expect(out).not.toContain("deadbeefsecret");
    expect(out).not.toContain("AKIAEXAMPLE");
    expect(redactGenerationError(out, [])).toBe(out);
  });

  it("decodes nested escapes to a fixed point and leaves a lone backslash alone", () => {
    expect(redactGenerationError("path C:\\users\\x and \\\\u0026 twice-escaped", [])).toBe(
      "path C:\\users\\x and & twice-escaped",
    );
  });

  it("keeps a final rejection's own words instead of a retry message", () => {
    expect(redactGenerationError("HTTP 403: per-key rate limit policy forbids this model", [])).toBe(
      "HTTP 403: per-key rate limit policy forbids this model",
    );
    expect(redactGenerationError("invalid parameter timeout_seconds", [])).toBe("invalid parameter timeout_seconds");
  });

  it("skips request inputs that are absent or not strings", () => {
    const fields: unknown[] = [undefined, null, 42, { url: prompt }, prompt];
    expect(redactGenerationError(`bad frame ${prompt}`, [undefined, [42, prompt]])).toBe("bad frame [request input]");
    expect(redactGenerationError(`rejected "${prompt}"`, fields)).toBe('rejected "[request input]"');
    expect(sanitizeGenerationError(`rejected "${prompt}"`, "video", fields)).toBe('rejected "[request input]"');
  });

  it("ignores request inputs too short to replace safely", () => {
    expect(redactGenerationError("the cat model is not allowed", ["cat"])).toBe("the cat model is not allowed");
  });

  it("caps, returns empty for nothing, and is idempotent", () => {
    const once = redactGenerationError(`${prompt} ${"x".repeat(900)}`, [prompt]);
    expect(once.length).toBeLessThanOrEqual(GENERATION_ERROR_MAX_CHARS);
    expect(redactGenerationError(once, [prompt])).toBe(once);
    expect(redactGenerationError("   ", [])).toBe("");
  });
});
