import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { parseSensitiveFields, REDACTED, redactSnapshot, SENSITIVE_AUTOCOMPLETE } from "../redact.ts";

/** agent-browser's real `snapshot -i -c` of the smoke fixture form (spike: OTP and card shown as typed). */
const SNAPSHOT = readFileSync(join(import.meta.dir, "fixtures/form-snapshot.txt"), "utf8");

const FIELDS = [
  { names: ["Password", "password"], value: "hunter2-secret" },
  { names: ["Code", "otp"], value: "937451" },
  { names: ["Card number"], value: "4111111111111111" },
];

describe("snapshot redaction", () => {
  test("one-time codes and card numbers are redacted on their lines and anywhere else", () => {
    const out = redactSnapshot(SNAPSHOT, FIELDS);
    expect(out).not.toContain("937451");
    expect(out).not.toContain("4111111111111111");
    expect(out).toContain(`- textbox "Code" [ref=e6]: ${REDACTED}`);
    expect(out).toContain(`- textbox "Card number" [ref=e2]: ${REDACTED}`);
    expect(out).toContain(`- paragraph: Your code ${REDACTED} was sent to you.`);
  });

  test("ordinary fields, refs and structure are untouched", () => {
    const out = redactSnapshot(SNAPSHOT, FIELDS);
    expect(out).toContain('- textbox "Email" [ref=e4]: person@example.com');
    expect(out).toContain('- textbox "Note" [ref=e7]');
    expect(out).toContain('- button "Go" [ref=e3]');
    expect(out.split("\n").length).toBe(SNAPSHOT.split("\n").length);
  });

  test("a sensitive field is redacted by its name even when its value changed since reading", () => {
    const out = redactSnapshot('- textbox "Code" [ref=e6]: 111222', [{ names: ["Code"], value: "999" }]);
    expect(out).toBe(`- textbox "Code" [ref=e6]: ${REDACTED}`);
  });

  test("short values are only redacted on their own field line", () => {
    const out = redactSnapshot('- textbox "PIN" [ref=e1]: 12\n- text: page 12 of 40', [
      { names: ["PIN"], value: "12" },
    ]);
    expect(out).toBe(`- textbox "PIN" [ref=e1]: ${REDACTED}\n- text: page 12 of 40`);
  });

  test("no sensitive fields → text unchanged", () => {
    expect(redactSnapshot(SNAPSHOT, [])).toBe(SNAPSHOT);
    expect(redactSnapshot(SNAPSHOT, [{ names: ["Code"], value: "" }])).toBe(SNAPSHOT);
  });

  test("covers the plan's autocomplete tokens", () => {
    for (const token of ["one-time-code", "cc-number", "cc-csc", "cc-exp", "current-password", "new-password"]) {
      expect(SENSITIVE_AUTOCOMPLETE as readonly string[]).toContain(token);
    }
  });

  test("page script output is validated", () => {
    expect(parseSensitiveFields(null)).toEqual([]);
    expect(parseSensitiveFields([{ names: ["a", 1], value: "v" }, { value: 3 }, "x"])).toEqual([
      { names: ["a"], value: "v" },
    ]);
  });
});
