import { describe, expect, test } from "bun:test";
import { personalCodexHomeLinksCommand } from "@/agent/providers/codex/personal-sessions.ts";
import { shellSingleQuote } from "../shell-single-quote.ts";

describe("shellSingleQuote", () => {
  test("neutralizes metacharacters and embedded quotes", () => {
    expect(shellSingleQuote("model; touch /tmp/pwned")).toBe("'model; touch /tmp/pwned'");
    expect(shellSingleQuote("a'b")).toBe("'a'\\''b'");
    expect(shellSingleQuote("")).toBe("''");
  });

  test("the personal Codex home links quote the chat home through the core helper", () => {
    expect(personalCodexHomeLinksCommand("chat's/.codex")).toContain(
      `mkdir -p -- 'chat'\\''s/.codex/sessions' && ln -sfn -- "$(cd -- 'chat'\\''s/.codex/sessions' && pwd)" "$CODEX_HOME/sessions"`,
    );
  });
});
