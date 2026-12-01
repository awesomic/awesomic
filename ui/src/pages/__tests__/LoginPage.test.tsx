import { describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { MemoryRouter } from "react-router-dom";
import { IMPERSONATION_ENDED_LOGIN_PATH } from "@/stores/impersonation-session";
import { LoginPage } from "../LoginPage";

function renderLoginPage(url: string): string {
  return renderToStaticMarkup(
    <MemoryRouter initialEntries={[url]}>
      <LoginPage />
    </MemoryRouter>,
  );
}

describe("LoginPage layout", () => {

  test("puts the email form first and the social providers, Google first, below it", () => {
    const html = renderLoginPage("/login");

    const google = html.indexOf('data-testid="social-login-google"');
    const signIn = html.indexOf('type="submit"');

    expect(signIn).toBeGreaterThan(-1);
    expect(google).toBeGreaterThan(signIn);
    expect(html.indexOf('data-testid="social-login-')).toBe(google);
  });

  test("keeps the full provider name as each social button's accessible name", () => {
    const html = renderLoginPage("/login");

    for (const name of ["Google", "Facebook", "LinkedIn"]) {
      expect(html).toContain(`aria-label="Continue with ${name}"`);
    }
  });

  test("opens straight on the password reset request with ?mode=forgot", () => {
    const html = renderLoginPage("/login?mode=forgot");

    expect(html).toContain("Reset your password");
    expect(html).toContain("We&#x27;ll send a secure reset link to your email.");
    expect(html).not.toContain('id="login-password"');
  });

  test("shows the approval heading and carries only a valid consent request", () => {
    const valid = renderLoginPage("/login?returnTo=%2Foauth%2Fauthorize%3Fclient_id%3Dx");
    expect(valid).toContain("Sign in to approve this app");
    expect(valid).toContain("return_to=%2Foauth%2Fauthorize%3Fclient_id%3Dx");

    const invalid = renderLoginPage("/login?returnTo=https%3A%2F%2Fevil");
    expect(invalid).not.toContain("Sign in to approve this app");
    expect(invalid).toContain('return_to=%2F"');
  });

  test("explains that a private-site handoff signs in to open the site", () => {
    const returnTo = "/api/sites/access?site=11111111-1111-4111-8111-111111111111&return=%2Fdocs";
    const html = renderLoginPage(`/login?returnTo=${encodeURIComponent(returnTo)}`);

    expect(html).toContain("Sign in to open this site");
    expect(html).not.toContain("Sign in to approve this app");
  });

  test("tells an admin who ended an impersonation why they are signing in again", () => {
    const html = renderLoginPage(IMPERSONATION_ENDED_LOGIN_PATH);

    const notice = html.indexOf("Impersonation ended. Sign in again to return to the admin.");
    expect(notice).toBeGreaterThan(-1);
    expect(notice).toBeLessThan(html.indexOf('id="login-email"'));
    expect(renderLoginPage("/login")).not.toContain("Impersonation ended");
  });
});
