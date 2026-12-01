import { describe, expect, test } from "bun:test";
import { ValidationError } from "../../../shared/index.ts";
import {
  assertWritePrecondition,
  fileContentHash,
  parseWriteIfMatch,
  SESSION_FILE_CHANGED,
} from "../agent-cwd-write-precondition.ts";

const put = (headers: Record<string, string> = {}) => new Request("http://test/x", { method: "PUT", headers });
const bytes = (text: string) => new TextEncoder().encode(text);

describe("conditional session-file writes", () => {
  test("no If-Match means an unconditional write", () => {
    expect(parseWriteIfMatch(put())).toBeNull();
    expect(() => assertWritePrecondition(null, null)).not.toThrow();
  });

  test("accepts exactly one quoted sha256 hex digest", () => {
    const hash = fileContentHash(bytes("<h1>read</h1>"));
    expect(parseWriteIfMatch(put({ "If-Match": `"${hash}"` }))).toBe(hash);
    for (const bad of [hash, `W/"${hash}"`, "*", `"${hash}", "${hash}"`, '"abc"', `"${hash.toUpperCase()}"`]) {
      expect(() => parseWriteIfMatch(put({ "If-Match": bad }))).toThrow(ValidationError);
    }
  });

  test("refuses with 412 unless the current bytes are the ones read", () => {
    const read = fileContentHash(bytes("<h1>read</h1>"));
    expect(() => assertWritePrecondition(read, bytes("<h1>read</h1>"))).not.toThrow();
    for (const current of [bytes("<h1>someone else</h1>"), null]) {
      expect(() => assertWritePrecondition(read, current)).toThrow(
        expect.objectContaining({ code: SESSION_FILE_CHANGED, statusCode: 412 }),
      );
    }
  });
});
