import { describe, expect, it } from "bun:test";
import { readSocialLoginNotice, socialLoginFailureMessage } from "../social-login-notice";

const GENERIC = "We couldn't sign you in. Please try again.";

describe("readSocialLoginNotice", () => {
  it("maps the one failed reason with its own copy without leaking the raw code", () => {
    const notice = readSocialLoginNotice(new URLSearchParams("google=failed&reason=no_email"));
    expect(notice?.providerId).toBe("google");
    expect(notice?.message).toBe("Your account didn't share an email address, so we couldn't sign you in this way.");
    expect(notice?.message).not.toContain("no_email");
  });

  it("tells a person who cancelled that they can try again", () => {
    expect(readSocialLoginNotice(new URLSearchParams("google=failed&reason=cancelled"))?.message).toBe(
      "You cancelled the sign-in. Try again whenever you're ready.",
    );
  });

  it("maps the two special non-failed outcomes to their own copy", () => {
    expect(readSocialLoginNotice(new URLSearchParams("google=link_password_required"))?.message).toBe(
      "An account already exists for this email. Sign in with your password first, then link your social account.",
    );
    expect(readSocialLoginNotice(new URLSearchParams("linkedin=email_unverified"))?.message).toBe(
      "Your email address isn't verified yet. Verify it with your provider, then try again.",
    );
  });

  it("maps Facebook mailbox confirmation to informational web and native copy", () => {
    const notice = readSocialLoginNotice(new URLSearchParams("facebook=check_email"));
    expect(notice).toMatchObject({
      providerId: "facebook",
      informational: true,
      message: "We sent you an email. Open the link in it on this device to finish signing in with Facebook.",
    });
    expect(socialLoginFailureMessage("check_email")).toBe(
      "We sent you an email. Open the link on this phone, then tap Continue with Facebook again.",
    );
  });


  it("falls back to one generic sentence for every other or forged reason", () => {
    expect(readSocialLoginNotice(new URLSearchParams("google=failed&reason=provider_error"))?.message).toBe(GENERIC);
    expect(readSocialLoginNotice(new URLSearchParams("google=failed&reason=server_error"))?.message).toBe(GENERIC);
    expect(readSocialLoginNotice(new URLSearchParams("facebook=failed"))?.message).toBe(GENERIC);
    // A prototype-chain reason must not select an inherited Object member.
    expect(readSocialLoginNotice(new URLSearchParams("google=failed&reason=toString"))?.message).toBe(GENERIC);
  });

  it("ignores a status-shaped value whose key is not a known provider", () => {
    // `?prompt=failed` (the landing flow's task text) must not forge a notice.
    expect(readSocialLoginNotice(new URLSearchParams("prompt=failed"))).toBeNull();
    expect(readSocialLoginNotice(new URLSearchParams("mode=link_password_required"))).toBeNull();
    expect(readSocialLoginNotice(new URLSearchParams(""))).toBeNull();
  });
});

describe("socialLoginFailureMessage", () => {
  it("returns the same user-safe failure copy without fabricating query parameters", () => {
    expect(socialLoginFailureMessage("cancelled")).toBe("You cancelled the sign-in. Try again whenever you're ready.");
    expect(socialLoginFailureMessage("link_password_required")).toContain("Sign in with your password first");
    expect(socialLoginFailureMessage("email_unverified")).toContain("isn't verified yet");
    expect(socialLoginFailureMessage("provider_error")).toBe(GENERIC);
  });
});
