/**
 * Focused behaviour test for the extracted preview failure classifier.
 *
 * The route-level suite already exercises this through `maybeBackfillTaskPreview`;
 * these test the pure function directly, which is what makes the extraction worth
 * having — the hostile-value cases are far easier to state here than through a
 * capture stub.
 *
 * Three properties matter, and each one is here because a review round found it
 * missing:
 *  1. the emitted value never carries caller data (a secret leaked 96 chars once);
 *  2. two generic `Error`s with different causes classify differently;
 *  3. it never throws — it runs inside a catch whose whole job is to fail open.
 */

import { describe, expect, test } from "bun:test";
import {
  type PreviewFailureCategory,
  previewFailureCategory,
  previewFailureReason,
} from "../task-preview-failure-reason.ts";

/**
 * The whole contract of the warning in one expression: a snake_case category from
 * the closed list, then a plain non-negative integer. Nothing a thrown value
 * carries can match this, which is the point — the previous assertion only
 * required "a string", and injected text is a string.
 */
const REASON_SHAPE = /^[a-z_]+ \(\d+ chars\)$/;

describe("previewFailureCategory", () => {
  test("maps Node errno codes to closed categories", () => {
    const cases: Array<[string, PreviewFailureCategory]> = [
      ["ENOENT", "missing_file"],
      ["EACCES", "permission_denied"],
      ["ETIMEDOUT", "timeout"],
      ["ECONNREFUSED", "network"],
      ["ENOSPC", "disk_full"],
    ];
    for (const [code, expected] of cases) {
      expect(previewFailureCategory(Object.assign(new Error("x"), { code }))).toBe(expected);
    }
  });

  test("maps Error subclasses when there is no errno", () => {
    expect(previewFailureCategory(new TypeError("x"))).toBe("type_error");
    expect(previewFailureCategory(new RangeError("x"))).toBe("range_error");
    expect(previewFailureCategory(new SyntaxError("x"))).toBe("syntax_error");
  });

  test("an unrecognised errno or name collapses to `other`, never echoes", () => {
    const spoofed = Object.assign(new Error("x"), { code: "sk-live-LEAKED" });
    spoofed.name = "tok_LEAKED";
    expect(previewFailureCategory(spoofed)).toBe("other");
  });

  test("a non-Error throw is named as such rather than coerced", () => {
    expect(previewFailureCategory("boom")).toBe("non_error_throw");
    expect(previewFailureCategory(undefined)).toBe("non_error_throw");
  });
});

describe("previewFailureReason", () => {
  test("carries the category and a length, never any message text", () => {
    const secret = `tok_${"S3CRET".repeat(80)}`;
    const message = `upload rejected: ${secret}`;
    const reason = previewFailureReason(new Error(message));

    expect(reason).toBe(`other (${message.length} chars)`);
    // Substrings, not the whole value: asserting only the full secret is absent
    // is satisfied by truncation, which is exactly how the original leak passed.
    expect(reason).not.toContain("S3CRET");
    expect(reason).not.toContain("tok_");
    expect(reason).not.toContain("upload rejected");
  });

  test("distinguishes two generic Errors by cause", () => {
    const missing = previewFailureReason(Object.assign(new Error("no such file"), { code: "ENOENT" }));
    const timedOut = previewFailureReason(Object.assign(new Error("timed out!!"), { code: "ETIMEDOUT" }));

    expect(missing).toStartWith("missing_file");
    expect(timedOut).toStartWith("timeout");
    expect(missing).not.toBe(timedOut);
  });

  /**
   * A thrown value is attacker-shaped in the general case. Every operation this
   * function performs on it can throw: `instanceof` via a `getPrototypeOf` trap,
   * a property read via a getter, and coercion via `toString`. Each was found by
   * a separate review round, which is why the contract is now structural rather
   * than a list of hazards.
   */
  test("never throws, whatever is thrown at it", () => {
    const hostile: Array<[string, unknown]> = [
      ["null-prototype object", Object.create(null)],
      [
        "throwing toString",
        {
          toString() {
            throw new Error("nope");
          },
        },
      ],
      [
        "throwing getPrototypeOf trap",
        new Proxy(
          {},
          {
            getPrototypeOf() {
              throw new Error("trap fired");
            },
          },
        ),
      ],
      [
        "throwing property getter",
        new Proxy(new Error("boom"), {
          get(target, prop) {
            if (prop === "code" || prop === "name" || prop === "message") throw new Error("nope");
            return Reflect.get(target, prop);
          },
        }),
      ],
      ["symbol", Symbol("s")],
      ["bigint", 10n],
    ];

    for (const [label, value] of hostile) {
      expect(() => previewFailureReason(value), label).not.toThrow();
      // Asserting "is a string" is what let a poisoned `message` through review:
      // the injected text WAS a string. Assert the whole shape instead, so nothing
      // but a known category and a plain integer can ever reach the log.
      expect(previewFailureReason(value), label).toMatch(REASON_SHAPE);
    }
  });

  test("a poisoned Error.message cannot smuggle text into the warning", () => {
    // `message` is writable, so `instanceof Error` guarantees nothing about it.
    const injected = "9999 chars) db=postgres://user:hunter2@10.0.0.5/prod (";

    const dataProperty = new Error("real");
    Object.assign(dataProperty, { message: { length: injected } });

    const throughGetter = new Error("real");
    Object.assign(throughGetter, {
      message: {
        get length() {
          return injected;
        },
      },
    });

    const negative = new Error("real");
    Object.assign(negative, { message: { length: -1 } });

    const fractional = new Error("real");
    Object.assign(fractional, { message: { length: 1.5 } });

    for (const [label, value] of [
      ["data property", dataProperty],
      ["length getter", throughGetter],
      ["negative length", negative],
      ["fractional length", fractional],
    ] as const) {
      const reason = previewFailureReason(value);
      expect(reason, label).toMatch(REASON_SHAPE);
      expect(reason, label).not.toContain("postgres");
      expect(reason, label).not.toContain("hunter2");
      expect(reason, label).toBe("other (0 chars)");
    }
  });

  test("an inherited property name cannot pose as a category", () => {
    // The lookup tables are ordinary objects, so `TABLE[key]` also reaches
    // `Object.prototype`. `code = "constructor"` used to emit the constructor's
    // source text: `function Object() { [native code] } (1 chars)`.
    for (const key of ["constructor", "toString", "__proto__", "valueOf", "hasOwnProperty"]) {
      const byCode = Object.assign(new Error("x"), { code: key });
      const byName = new Error("x");
      byName.name = key;

      expect(previewFailureCategory(byCode), `code=${key}`).toBe("other");
      expect(previewFailureCategory(byName), `name=${key}`).toBe("other");
      expect(previewFailureReason(byCode), `code=${key}`).toMatch(REASON_SHAPE);
      expect(previewFailureReason(byName), `name=${key}`).toMatch(REASON_SHAPE);
      expect(previewFailureReason(byCode), `code=${key}`).not.toContain("native code");
    }
  });

  test("a well-formed Error still reports its real length", () => {
    expect(previewFailureReason(new Error("12345"))).toBe("other (5 chars)");
  });
});
