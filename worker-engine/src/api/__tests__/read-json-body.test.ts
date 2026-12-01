import { describe, expect, spyOn, test } from "bun:test";
import { ValidationError } from "@/shared/errors.ts";
import { readJsonBody, readSensitiveJsonBody } from "../utils.ts";

function reqWithBody(body: string, contentLength?: string | null): Request {
  const headers: Record<string, string> = { "Content-Type": "application/json" };
  if (contentLength !== null) {
    headers["Content-Length"] = contentLength ?? String(new TextEncoder().encode(body).byteLength);
  }
  return new Request("http://test/x", { method: "POST", headers, body });
}

function reqWithStream(chunks: string[], options: { contentLength?: string; onCancel?: () => void } = {}): Request {
  const encoder = new TextEncoder();
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(encoder.encode(chunk));
      controller.close();
    },
    cancel() {
      options.onCancel?.();
    },
  });
  return new Request("http://test/x", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      ...(options.contentLength ? { "Content-Length": options.contentLength } : {}),
    },
    body,
  });
}

describe("readJsonBody content type", () => {
  const json = JSON.stringify({ a: 1 });
  const post = (headers: Record<string, string>, body: BodyInit = json) =>
    new Request("http://test/x", { method: "POST", headers, body });

  test("rejects a JSON body sent as text/plain, the type a page can send cross-origin without a preflight", async () => {
    const err = await readJsonBody(post({ "Content-Type": "text/plain;charset=UTF-8" })).catch((e: unknown) => e);
    expect(err).toMatchObject({ code: "UNSUPPORTED_MEDIA_TYPE", statusCode: 415 });
  });

  test("rejects the other preflight-free form types and an untyped body", async () => {
    for (const type of ["application/x-www-form-urlencoded", "multipart/form-data; boundary=x"]) {
      await expect(readJsonBody(post({ "Content-Type": type }))).rejects.toMatchObject({ statusCode: 415 });
    }
    const untyped = new Request("http://test/x", { method: "POST", body: new Blob([json]) });
    expect(untyped.headers.get("content-type")).toBeNull();
    await expect(readJsonBody(untyped)).rejects.toMatchObject({ statusCode: 415 });
    await expect(readSensitiveJsonBody(post({ "Content-Type": "text/plain" }))).rejects.toMatchObject({
      statusCode: 415,
    });
  });

  test("accepts application/json with parameters and structured +json types", async () => {
    for (const type of ["application/json", "Application/JSON; charset=utf-8", "application/merge-patch+json"]) {
      const parsed = await readJsonBody(post({ "Content-Type": type }));
      expect(parsed).toEqual({ a: 1 });
    }
  });

  test("an empty body keeps its existing meaning whatever the content type", async () => {
    const empty = new Request("http://test/x", { method: "POST" });
    await expect(readJsonBody(empty)).rejects.toBeInstanceOf(ValidationError);
  });
});

describe("readJsonBody", () => {
  test("parses a normal JSON object", async () => {
    const req = reqWithBody(JSON.stringify({ a: 1, b: "two" }));
    const obj = await readJsonBody(req);
    expect(obj).toEqual({ a: 1, b: "two" });
  });

  test("rejects when Content-Length is shorter than received body", async () => {
    const body = JSON.stringify({ email: "a1234567890@x.io" });
    const req = reqWithBody(body, String(body.length - 10));
    await expect(readJsonBody(req)).rejects.toThrow(ValidationError);
  });

  test("rejects when Content-Length is longer than received body", async () => {
    const body = JSON.stringify({ email: "a@x.io" });
    const req = reqWithBody(body, String(body.length + 5));
    await expect(readJsonBody(req)).rejects.toThrow(ValidationError);
  });

  test("rejects malformed JSON", async () => {
    const req = reqWithBody("{not json");
    await expect(readJsonBody(req)).rejects.toThrow(ValidationError);
  });

  test("rejects arrays and primitives", async () => {
    await expect(readJsonBody(reqWithBody("[]"))).rejects.toThrow(ValidationError);
    await expect(readJsonBody(reqWithBody('"hi"'))).rejects.toThrow(ValidationError);
    await expect(readJsonBody(reqWithBody("42"))).rejects.toThrow(ValidationError);
  });

  test("rejects empty body", async () => {
    await expect(readJsonBody(reqWithBody(""))).rejects.toThrow(ValidationError);
  });

  test("accepts a valid X-Awesomic-Body-SHA256", async () => {
    const body = JSON.stringify({ email: "a@x.io" });
    const data = new TextEncoder().encode(body);
    const buf = await crypto.subtle.digest("SHA-256", data);
    const hex = Array.from(new Uint8Array(buf))
      .map((b) => b.toString(16).padStart(2, "0"))
      .join("");
    const req = new Request("http://test/x", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Content-Length": String(body.length),
        "X-Awesomic-Body-SHA256": hex,
      },
      body,
    });
    const obj = await readJsonBody(req);
    expect(obj).toEqual({ email: "a@x.io" });
  });

  test("rejects when X-Awesomic-Body-SHA256 disagrees with received bytes", async () => {
    const body = JSON.stringify({ email: "a@x.io" });
    const req = new Request("http://test/x", {
      method: "POST",
      headers: { "Content-Length": String(body.length), "X-Awesomic-Body-SHA256": "deadbeef".repeat(8) },
      body,
    });
    await expect(readJsonBody(req)).rejects.toThrow(/integrity check failed/);
  });

  test("accepts when Content-Length header is absent", async () => {
    const body = JSON.stringify({ ok: true });
    const req = new Request("http://test/x", { method: "POST", headers: { "Content-Type": "application/json" }, body });
    // Bun may auto-set Content-Length; in that case the test still passes.
    const obj = await readJsonBody(req);
    expect(obj).toEqual({ ok: true });
  });

  test("rejects a declared Content-Length over maxBytes before reading", async () => {
    const req = reqWithBody('{"ok":true}', "33");
    await expect(readJsonBody(req, { maxBytes: 32 })).rejects.toMatchObject({
      code: "PAYLOAD_TOO_LARGE",
      statusCode: 413,
    });
    expect(req.bodyUsed).toBe(false);
  });

  test("rejects and cancels a streamed body over maxBytes without Content-Length", async () => {
    let cancelled = false;
    const req = reqWithStream(['{"padding":"', "x".repeat(64), '"}'], {
      onCancel: () => {
        cancelled = true;
      },
    });

    await expect(readJsonBody(req, { maxBytes: 32 })).rejects.toMatchObject({
      code: "PAYLOAD_TOO_LARGE",
      statusCode: 413,
    });
    expect(cancelled).toBe(true);
  });

  test("rejects streamed bytes over maxBytes when Content-Length lies below the cap", async () => {
    const req = reqWithStream(['{"padding":"', "x".repeat(64), '"}'], { contentLength: "16" });
    await expect(readJsonBody(req, { maxBytes: 32 })).rejects.toMatchObject({
      code: "PAYLOAD_TOO_LARGE",
      statusCode: 413,
    });
  });

  test("accepts a valid JSON object exactly at maxBytes", async () => {
    const maxBytes = 32;
    const prefix = '{"value":"';
    const suffix = '"}';
    const body = `${prefix}${"x".repeat(maxBytes - prefix.length - suffix.length)}${suffix}`;

    expect(new TextEncoder().encode(body).byteLength).toBe(maxBytes);
    await expect(readJsonBody(reqWithBody(body), { maxBytes })).resolves.toEqual({
      value: "x".repeat(maxBytes - prefix.length - suffix.length),
    });
  });

  test("preserves UTF-8 byte length and integrity checks when maxBytes is set", async () => {
    const body = JSON.stringify({ text: "你好🙂" });
    const bytes = new TextEncoder().encode(body);
    const digest = await crypto.subtle.digest("SHA-256", bytes);
    const hash = Array.from(new Uint8Array(digest))
      .map((byte) => byte.toString(16).padStart(2, "0"))
      .join("");
    const req = new Request("http://test/x", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Content-Length": String(bytes.byteLength),
        "X-Awesomic-Body-SHA256": hash,
      },
      body,
    });

    await expect(readJsonBody(req, { maxBytes: bytes.byteLength })).resolves.toEqual({ text: "你好🙂" });
  });

  test("sensitive-body integrity checks omit every body-derived fingerprint", async () => {
    const marker = "synthetic-secret-marker-never-log";
    const body = JSON.stringify({ setup_token: marker });
    const req = reqWithBody(body, String(body.length + 1));
    let captured = "";
    const stderr = spyOn(process.stderr, "write").mockImplementation((chunk) => {
      captured += String(chunk);
      return true;
    });
    try {
      await expect(readSensitiveJsonBody(req)).rejects.toThrow(ValidationError);
    } finally {
      stderr.mockRestore();
    }
    expect(captured).toContain("Request body length mismatch");
    expect(captured).not.toContain(marker);
    expect(captured).not.toContain("body_sha256");
    expect(captured).not.toContain("declared_hash");
    expect(captured).not.toContain("actual_hash");
  });

  test("sensitive-body integrity logs redact query-string access tokens", async () => {
    const accessToken = "synthetic-query-session-token-never-log";
    const body = JSON.stringify({ setup_token: "synthetic-provider-token" });
    const requests = [
      new Request(`http://test/x?access_token=${accessToken}`, {
        method: "POST",
        headers: { "Content-Length": String(body.length + 1) },
        body,
      }),
      new Request(`http://test/x?access_token=${accessToken}`, {
        method: "POST",
        headers: { "X-Awesomic-Body-SHA256": "0".repeat(64) },
        body,
      }),
    ];
    let captured = "";
    const stderr = spyOn(process.stderr, "write").mockImplementation((chunk) => {
      captured += String(chunk);
      return true;
    });
    try {
      for (const request of requests) {
        await expect(readSensitiveJsonBody(request)).rejects.toThrow(ValidationError);
      }
    } finally {
      stderr.mockRestore();
    }
    expect(captured).toContain("access_token=REDACTED");
    expect(captured).not.toContain(accessToken);
  });
});
