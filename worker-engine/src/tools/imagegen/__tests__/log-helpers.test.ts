/**
 * Tests for the MCP-safe logging helpers.
 *
 * Critical invariant: every level (info / warn / error) MUST write to
 * stderr, never stdout. stdout is reserved for the MCP protocol; any
 * non-JSON-RPC line written there corrupts the transport and the parent
 * process drops or hangs the tool call.
 *
 * If a future "optimisation" routes some level back to stdout, these
 * tests fail loudly — and that's the point.
 */

import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import { describeShape, error, info, truncatedStack, warn } from "../log-helpers.ts";

describe("log-helpers", () => {
  let stderrSpy: ReturnType<typeof mock>;
  let stdoutSpy: ReturnType<typeof mock>;
  let consoleErrorSpy: ReturnType<typeof mock>;
  let originalStderrWrite: typeof process.stderr.write;
  let originalStdoutWrite: typeof process.stdout.write;
  let originalConsoleError: typeof console.error;

  beforeEach(() => {
    originalStderrWrite = process.stderr.write.bind(process.stderr);
    originalStdoutWrite = process.stdout.write.bind(process.stdout);
    originalConsoleError = console.error;

    stderrSpy = mock((_chunk: unknown) => true);
    stdoutSpy = mock((_chunk: unknown) => true);
    consoleErrorSpy = mock((...args: unknown[]) => {
      stderrSpy(`${args.map((a) => (typeof a === "string" ? a : JSON.stringify(a))).join(" ")}\n`);
    });

    process.stderr.write = stderrSpy as unknown as typeof process.stderr.write;
    process.stdout.write = stdoutSpy as unknown as typeof process.stdout.write;
    // Bun's console.error → process.stderr by default; reassign so the
    // patched stream is observed even if console internals are layered.
    console.error = consoleErrorSpy as unknown as typeof console.error;
  });

  afterEach(() => {
    process.stderr.write = originalStderrWrite;
    process.stdout.write = originalStdoutWrite;
    console.error = originalConsoleError;
  });

  // ===========================================================================
  // Stream-routing invariant — every level MUST go to stderr
  // ===========================================================================

  test("info writes to stderr (NOT stdout) so MCP framing stays intact", () => {
    info("imagegen tool start", { tool: "generate_image", aspect_ratio: "16:9" });
    expect(stderrSpy).toHaveBeenCalledTimes(1);
    expect(stdoutSpy).toHaveBeenCalledTimes(0);
    expect(consoleErrorSpy).toHaveBeenCalledTimes(0);

    const written = String(stderrSpy.mock.calls[0]?.[0] ?? "");
    expect(written.endsWith("\n")).toBe(true);
    expect(written.match(/\n/g)).toHaveLength(1);
    expect(JSON.parse(written.slice(0, -1))).toMatchObject({
      level: "info",
      msg: "imagegen tool start",
      tool: "generate_image",
      aspect_ratio: "16:9",
    });
  });

  test("warn writes to stderr (NOT stdout)", () => {
    warn("imagegen content policy refusal", { refusal: "minor in clinical context" });
    expect(stderrSpy).toHaveBeenCalledTimes(1);
    expect(stdoutSpy).toHaveBeenCalledTimes(0);
    expect(consoleErrorSpy).toHaveBeenCalledTimes(1);
  });

  test("error writes to stderr (NOT stdout)", () => {
    error("imagegen tool failed", { tool: "generate_image", error: "boom" });
    expect(stderrSpy).toHaveBeenCalledTimes(1);
    expect(stdoutSpy).toHaveBeenCalledTimes(0);
    expect(consoleErrorSpy).toHaveBeenCalledTimes(1);
  });

  // ===========================================================================
  // JSON shape — first call arg must parse and carry level + msg + extras
  // ===========================================================================

  test("info emits JSON with level=info, msg, and extra fields merged", () => {
    info("entering handler", { tool: "generate_image", prompt: "sunset over hills" });
    const written = String(stderrSpy.mock.calls[0]?.[0] ?? "");
    const parsed = JSON.parse(written.trim());
    expect(parsed).toMatchObject({
      level: "info",
      msg: "entering handler",
      tool: "generate_image",
      prompt: "sunset over hills",
    });
  });

  test("error emits JSON with level=error, msg, and extras (incl. stack)", () => {
    const err = new Error("upstream timeout");
    error("imagegen tool failed", {
      tool: "generate_image",
      error: err.message,
      stack: truncatedStack(err),
    });
    const written = String(stderrSpy.mock.calls[0]?.[0] ?? "");
    const parsed = JSON.parse(written.trim());
    expect(parsed.level).toBe("error");
    expect(parsed.msg).toBe("imagegen tool failed");
    expect(parsed.tool).toBe("generate_image");
    expect(parsed.error).toBe("upstream timeout");
    expect(typeof parsed.stack).toBe("string");
    expect(parsed.stack.startsWith("Error\n")).toBe(true);
    expect(parsed.stack).not.toContain("upstream timeout");
  });

  test("info accepts no extras and still emits a valid JSON envelope", () => {
    info("tool start");
    const written = String(stderrSpy.mock.calls[0]?.[0] ?? "");
    const parsed = JSON.parse(written.trim());
    expect(parsed).toEqual({ level: "info", msg: "tool start" });
  });

  // ===========================================================================
  // truncatedStack
  // ===========================================================================

  test("truncatedStack returns undefined for non-Error inputs", () => {
    expect(truncatedStack("not an error")).toBeUndefined();
    expect(truncatedStack(undefined)).toBeUndefined();
    expect(truncatedStack(null)).toBeUndefined();
    expect(truncatedStack({ message: "looks like an error" })).toBeUndefined();
  });

  test("truncatedStack returns the frames of an Error without its message", () => {
    const err = new Error('OpenRouter API error (400): {"echo":"data:image/png;base64,SECRET"}\nsecond line');
    const stack = truncatedStack(err);
    expect(stack).toBeDefined();
    expect(stack!.startsWith("Error\n")).toBe(true);
    expect(stack).toContain("at ");
    expect(stack).not.toContain("SECRET");
    expect(stack).not.toContain("second line");
  });

  test("truncatedStack drops a message that itself contains frame-shaped lines", () => {
    const err = new Error("body line1\n    at fake (provider.js:1:1)\nSECRET tail line\n  at least one image SECRET2");
    const stack = truncatedStack(err);
    expect(stack?.startsWith("Error\n")).toBe(true);
    expect(stack).not.toContain("SECRET");
    expect(stack).not.toContain("provider.js");
  });

  test("truncatedStack drops a multi-line message even after the error is renamed", () => {
    const err = new Error("first line SECRET1\nsecond line SECRET2");
    err.name = "Renamed";
    const stack = truncatedStack(err);
    expect(stack?.startsWith("Renamed\n")).toBe(true);
    expect(stack).toContain("at ");
    expect(stack).not.toContain("SECRET");
  });

  test("truncatedStack respects the budget (default 500 chars)", () => {
    const err = new Error("a".repeat(2000));
    const stack = truncatedStack(err);
    expect(stack).toBeDefined();
    expect(stack!.length).toBeLessThanOrEqual(500);
  });

  test("truncatedStack accepts a custom budget", () => {
    const err = new Error("a".repeat(2000));
    const stack = truncatedStack(err, 100);
    expect(stack).toBeDefined();
    expect(stack!.length).toBeLessThanOrEqual(100);
  });

  test("truncatedStack returns undefined when Error has no stack property", () => {
    const err = new Error("no stack");
    // V8 always produces .stack on `new Error`, but JSON-revived errors
    // can lose it. Simulate that case explicitly.
    Object.defineProperty(err, "stack", { value: undefined, writable: true });
    expect(truncatedStack(err)).toBeUndefined();
  });
});

describe("describeShape", () => {
  test("keeps keys, types and lengths and drops every value", () => {
    const shape = describeShape({
      created: 1792794360,
      data: [{ b64_json: "iVBORw0KGgo=", media_type: null }, { b64_json: "second" }],
      usage: { cost: null, is_byok: false },
      prompt: "a secret prompt",
    });
    expect(shape).toEqual({
      created: "number",
      data: { "array(2)": { b64_json: "string(12)", media_type: "null" } },
      usage: { cost: "null", is_byok: "boolean" },
      prompt: "string(15)",
    });
    expect(JSON.stringify(shape)).not.toContain("secret");
  });

  test("bounds depth, key count and key length", () => {
    const deep = { a: { b: { c: { d: { e: "x" } } } } };
    expect(describeShape(deep)).toEqual({ a: { b: { c: { d: "object" } } } });
    const wide = Object.fromEntries(Array.from({ length: 50 }, (_, i) => [`k${i}`, i]));
    expect(Object.keys(describeShape(wide) as object)).toHaveLength(31);
    expect(Object.keys(describeShape({ ["k".repeat(500)]: 1 }) as object)[0]).toHaveLength(64);
    expect(describeShape([])).toBe("array(0)");
    expect(describeShape(undefined)).toBe("undefined");
  });
});
