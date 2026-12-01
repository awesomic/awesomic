import { describe, expect, it } from "bun:test";
import { resolvePromptDraftFromUrl } from "../prompt-draft";

describe("resolvePromptDraftFromUrl", () => {
  it("uses a non-empty URL prompt over the stored draft", () => {
    expect(resolvePromptDraftFromUrl(" SaaS landing page ", "stored draft")).toBe("SaaS landing page");
  });

  it("keeps the stored draft when the URL prompt is blank or missing", () => {
    expect(resolvePromptDraftFromUrl("", "stored draft")).toBe("stored draft");
    expect(resolvePromptDraftFromUrl(null, "stored draft")).toBe("stored draft");
  });
});
