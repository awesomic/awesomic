import { describe, expect, it } from "bun:test";
import { parseInviteEmails } from "../invite-emails";

describe("parseInviteEmails", () => {
  it("splits on commas, semicolons, spaces and new lines and drops repeats", () => {
    expect(parseInviteEmails("anna@example.com, max@example.com;\nANNA@example.com  li@example.org")).toEqual({
      valid: ["anna@example.com", "max@example.com", "li@example.org"],
      invalid: [],
    });
  });

  it("keeps what isn't an email apart so the card can name it", () => {
    expect(parseInviteEmails("anna@example.com, max")).toEqual({ valid: ["anna@example.com"], invalid: ["max"] });
    expect(parseInviteEmails("  ")).toEqual({ valid: [], invalid: [] });
  });
});
