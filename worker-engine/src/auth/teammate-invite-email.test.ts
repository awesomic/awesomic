import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { EMAIL_POSTAL_ADDRESS } from "@/email/email-layout.ts";
import { buildTeammateInviteEmail, buildTeammateInviteUrls } from "./auth-email.ts";

const originalEnv = { appUrl: process.env.PUBLIC_APP_URL, resetUrl: process.env.PASSWORD_RESET_URL };
beforeEach(() => {
  process.env.PUBLIC_APP_URL = "https://app.awesomic.test/";
  delete process.env.PASSWORD_RESET_URL;
});
afterEach(() => {
  for (const [key, value] of [
    ["PUBLIC_APP_URL", originalEnv.appUrl],
    ["PASSWORD_RESET_URL", originalEnv.resetUrl],
  ] as const) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

describe("teammate invite email", () => {
  test("links to the configured app origin: a set-password link and a renewal link", () => {
    expect(buildTeammateInviteUrls("tok en")).toEqual({
      setPasswordUrl: "https://app.awesomic.test/login?reset_token=tok+en&purpose=invite",
      renewUrl: "https://app.awesomic.test/login?mode=forgot",
    });
  });

  test("has no links without a configured app origin", () => {
    delete process.env.PUBLIC_APP_URL;
    expect(buildTeammateInviteUrls("token")).toBeNull();
  });

  test("names the inviter and the company, says when the link expires, and escapes both names", () => {
    const urls = buildTeammateInviteUrls("token");
    if (!urls) throw new Error("fixture: no urls");
    const email = buildTeammateInviteEmail({ inviterName: " Olivia <b> ", companyName: 'R&D "Labs"', urls });

    expect(email.subject).toBe('Olivia <b> added you to R&D "Labs" on Awesomic');
    expect(email.html).toContain("Olivia &lt;b&gt; added you to R&amp;D &quot;Labs&quot; on Awesomic.");
    expect(email.html).not.toContain("<b>");
    expect(email.html).toContain(`<a href="${urls.setPasswordUrl.replace("&", "&amp;")}" `);
    expect(email.html).toContain(">Set your password</a>");
    expect(email.text).toBe(
      [
        'Olivia <b> added you to R&D "Labs" on Awesomic.',
        "",
        "Set your password to sign in:",
        "",
        `Set your password: ${urls.setPasswordUrl}`,
        "",
        "This link expires in 1 hour. If it has expired, get a new one:",
        "",
        urls.renewUrl,
        "",
        "--",
        EMAIL_POSTAL_ADDRESS,
      ].join("\n"),
    );
  });

  test("reads without an inviter name", () => {
    const urls = buildTeammateInviteUrls("token");
    if (!urls) throw new Error("fixture: no urls");
    expect(buildTeammateInviteEmail({ inviterName: "  ", companyName: "Acme Co", urls }).subject).toBe(
      "You were added to Acme Co on Awesomic",
    );
  });
});
