import { describe, expect, test } from "bun:test";
import { createStreamingSecretRedactor, redactKnownSecretsDeep } from "../redact-known-secret-forms.ts";

describe("redactKnownSecretsDeep", () => {
  const TOKEN = "gho_abcdefghijklmnopqrstuvwxyz0123";

  test("masks a secret anywhere inside an event, keys included", () => {
    const event = {
      type: "tool_result",
      output: { success: { stdout: `GH_TOKEN=${TOKEN}\nUSER=vercel`, command: "env" } },
      lines: [`token ${TOKEN}`],
      [`k-${TOKEN}`]: 1,
    };
    const redacted = redactKnownSecretsDeep(event, [TOKEN], "[X]");
    expect(JSON.stringify(redacted)).not.toContain(TOKEN);
    expect(redacted).toEqual({
      type: "tool_result",
      output: { success: { stdout: "GH_TOKEN=[X]\nUSER=vercel", command: "env" } },
      lines: ["token [X]"],
      "k-[X]": 1,
    });
  });

  test("returns the same value untouched when there is nothing to hide", () => {
    const event = { type: "message", text: "hello" };
    expect(redactKnownSecretsDeep(event, [], "[X]")).toBe(event);
  });

  test("leaves class instances alone rather than flattening them", () => {
    const date = new Date(0);
    expect(redactKnownSecretsDeep({ at: date }, [TOKEN], "[X]")).toEqual({ at: date });
  });
});

describe("createStreamingSecretRedactor", () => {
  const TOKEN = "gho_abcdefghijklmnopqrstuvwxyz0123";

  test("a token split across live chunks never shows, in any chunk or all of them together", () => {
    const redactor = createStreamingSecretRedactor([TOKEN], "[X]");
    const chunks = ["Your token is gho_abc", "defghijklm", "nopqrstuvwxyz0123. Done."];
    const shown = chunks.map((chunk) => redactor.push(chunk));
    for (const piece of shown) expect(piece).not.toContain("gho_abc");
    expect(shown.join("")).toBe("Your token is [X]. Done.");
  });

  test("an encoded token split across chunks never shows either", () => {
    const forms = [
      Buffer.from(TOKEN, "utf8").toString("base64"),
      Buffer.from(TOKEN, "utf8").toString("base64url"),
      encodeURIComponent(`${TOKEN}/"`),
      JSON.stringify(`${TOKEN}\n`).slice(1, -1),
    ];
    for (const form of forms) {
      const redactor = createStreamingSecretRedactor([TOKEN], "[X]");
      const half = Math.floor(form.length / 2);
      const shown = [redactor.push(`a ${form.slice(0, half)}`), redactor.push(`${form.slice(half)} z`)];
      for (const piece of shown) expect(piece).not.toContain(form.slice(0, 8));
      expect(shown.join("")).not.toContain(form.slice(0, 8));
    }
  });

  test("holds back only a tail that could still become the token", () => {
    const redactor = createStreamingSecretRedactor([TOKEN], "[X]");
    expect(redactor.push("hello g")).toBe("hello ");
    expect(redactor.push("reat")).toBe("great");
  });

  test("passes text straight through when there is no secret", () => {
    const redactor = createStreamingSecretRedactor([], "[X]");
    expect(redactor.push("gho_abc")).toBe("gho_abc");
  });
});
