import { afterEach, describe, expect, test } from "bun:test";
import { buildVerificationEmail } from "@/api/routes/auth.ts";
import {
  buildFacebookEmailConfirmationEmail,
  buildTeammateInviteEmail,
  buildVerifyAccessEmail,
} from "@/auth/auth-email.ts";
import { buildPasswordResetEmail } from "@/auth/password-reset-link.ts";
import { buildFramedEmail, EMAIL_POSTAL_ADDRESS, emailLogoUrl } from "../email-layout.ts";

const ORIGINAL_APP_URL = process.env.PUBLIC_APP_URL;
afterEach(() => {
  if (ORIGINAL_APP_URL === undefined) delete process.env.PUBLIC_APP_URL;
  else process.env.PUBLIC_APP_URL = ORIGINAL_APP_URL;
});

const URL_WITH_QUERY = "https://app.example.com/reset?token=a&b=1";

describe("framed email", () => {
  test("a full HTML document with the logo, the button, its plain-text link and the postal footer", () => {
    const email = buildFramedEmail({
      subject: "Reset <it>",
      logoUrl: "https://app.example.com/icons/icon-192.png",
      intro: ["Hi <you>,"],
      button: { label: "Reset password", url: URL_WITH_QUERY },
      outro: ["Ignore this email."],
    });
    expect(email.html.startsWith("<!DOCTYPE html><html")).toBe(true);
    expect(email.html).toContain("<body");
    expect(email.html).toContain("</body></html>");
    expect(email.html).toContain('role="presentation"');
    expect(email.html).toContain('<img src="https://app.example.com/icons/icon-192.png"');
    expect(email.html).toContain("Or copy this link: ");
    expect(email.html.match(/https:\/\/app\.example\.com\/reset\?token=a&amp;b=1/g)).toHaveLength(3);
    expect(email.html).toContain(EMAIL_POSTAL_ADDRESS);
    expect(email.html).toContain("Hi &lt;you&gt;,");
    expect(email.html).not.toContain("<you>");
    expect(email.text).toContain(`Reset password: ${URL_WITH_QUERY}`);
    expect(email.text.endsWith(`--\n${EMAIL_POSTAL_ADDRESS}`)).toBe(true);
  });

  test("the logo needs an HTTPS origin; without one the email has no image", () => {
    expect(emailLogoUrl("https://app.example.com")).toBe("https://app.example.com/icons/icon-192.png");
    expect(emailLogoUrl("http://localhost:5173")).toBeNull();
    expect(emailLogoUrl(null)).toBeNull();
    const email = buildFramedEmail({
      subject: "S",
      logoUrl: null,
      intro: [],
      button: { label: "Go", url: "https://x.example.com" },
      outro: [],
    });
    expect(email.html).not.toContain("<img");
  });

  test("every account email is framed, carries its link as text and goes out from the account sender", () => {
    process.env.PUBLIC_APP_URL = "https://app.example.com";
    const urls = { setPasswordUrl: URL_WITH_QUERY, renewUrl: "https://app.example.com/renew" };
    const emails = [
      buildVerificationEmail("Ana", URL_WITH_QUERY),
      buildPasswordResetEmail(URL_WITH_QUERY),
      buildVerifyAccessEmail("Ana", URL_WITH_QUERY, 24),
      buildTeammateInviteEmail({ inviterName: "Olivia", companyName: "Acme", urls }),
      buildFacebookEmailConfirmationEmail(URL_WITH_QUERY),
    ];
    for (const email of emails) {
      expect(email.sender).toBe("account");
      expect(email.html).toContain("<!DOCTYPE html>");
      expect(email.html).toContain('<img src="https://app.example.com/icons/icon-192.png"');
      expect(email.html).toContain("Or copy this link: ");
      expect(email.html).toContain(EMAIL_POSTAL_ADDRESS);
      expect(email.text).toContain(URL_WITH_QUERY);
      expect(email.text).toContain(EMAIL_POSTAL_ADDRESS);
    }
  });
});
