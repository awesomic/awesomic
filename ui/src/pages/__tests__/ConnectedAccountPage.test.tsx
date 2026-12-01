/**
 * Where the Marketplace button lands an owner whose company an admin Sync connected to the Studio
 * account they already had: the page says the account is connected, that the Marketplace cannot open
 * it, and offers every sign-in that can (Google, the password, a link to set one). Never a dead end.
 */
import { describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { MemoryRouter } from "react-router-dom";
import { CONNECTED_ACCOUNT_PATH, SET_PASSWORD_PATH } from "../../lib/connected-account";
import { ConnectedAccountPage } from "../ConnectedAccountPage";

const NATIVE_SHELL = { version: 1, plugins: [{ name: "AwesomicShell", version: 1 }] };

function renderPage(nativeShell = false): string {
  const previousWindow = Reflect.get(globalThis, "window");
  if (nativeShell) Reflect.set(globalThis, "window", { __AWESOMIC_SHELL__: NATIVE_SHELL });
  else Reflect.deleteProperty(globalThis, "window");
  try {
    return renderToStaticMarkup(
      <MemoryRouter initialEntries={[CONNECTED_ACCOUNT_PATH]}>
        <ConnectedAccountPage />
      </MemoryRouter>,
    );
  } finally {
    if (previousWindow === undefined) Reflect.deleteProperty(globalThis, "window");
    else Reflect.set(globalThis, "window", previousWindow);
  }
}

describe("ConnectedAccountPage", () => {
  test("says the email has an account and offers Google, the password and a link to set one", () => {
    const html = renderPage();

    expect(html).toContain("Sign in to your account");
    expect(html).toContain("You already have an Awesomic account with this email.");
    expect(html).toContain("sign in the way you set it up, with the same email");
    expect(html).not.toContain("Marketplace");
    expect(html).toContain('data-testid="connected-account-google"');
    expect(html).toContain("Continue with Google");
    expect(html).toContain("/api/auth/social/google/start?return_to=");
    expect(html).toContain('href="/login"');
    expect(html).toContain("Sign in with email and password");
    expect(html).toContain(`href="${SET_PASSWORD_PATH}"`);
    expect(html).toContain("Email me a link to set one");
    // Nothing to buy, and the Marketplace is never offered again from here.
    expect(html.toLowerCase()).not.toMatch(/plan|price|checkout|subscribe|social\/marketplace/);
  });

  test("the iOS app offers no Google button, like sign-in there", () => {
    // The iOS shell announces itself on `window` before the page loads (mobile/BRIDGE-CONTRACT.md).
    const html = renderPage(true);

    expect(html).not.toContain('data-testid="connected-account-google"');
    expect(html).toContain("Sign in with email and password");
    expect(html).toContain("Email me a link to set one");
  });
});
