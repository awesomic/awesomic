import { describe, expect, test } from "bun:test";
import {
  BROWSER_KEYCHAIN_HUMAN_CODES,
  browserErrorCode,
  browserImportError,
  browserLoginErrorMessage,
  browserTabFromWire,
} from "../browser";
import { ApiError } from "../client";

const wire = {
  tab_id: "22222222-2222-4222-8222-222222222222",
  url: "https://github.com/",
  title: "GitHub",
  favicon_url: null,
  loading: false,
  can_go_back: true,
  can_go_forward: false,
  agent_active_at: "2026-10-23T12:00:00.000Z",
  user_control_until: null,
};

describe("browser API boundary", () => {
  test("a streamed tab is read through the same camelCase schema as REST", () => {
    expect(browserTabFromWire(wire)).toEqual({
      tabId: wire.tab_id,
      url: wire.url,
      title: "GitHub",
      faviconUrl: null,
      loading: false,
      canGoBack: true,
      canGoForward: false,
      agentActiveAt: wire.agent_active_at,
      userControlUntil: null,
    });
    expect(browserTabFromWire({ ...wire, loading: "yes" })).toBeNull();
  });

  test("typed error codes come from the body; unknown codes are null", () => {
    expect(browserErrorCode(new ApiError({ status: 409, body: { code: "browser_capacity" } }))).toBe(
      "browser_capacity",
    );
    expect(browserErrorCode(new ApiError({ status: 404, body: null }))).toBe("browser_tab_not_found");
    expect(browserErrorCode(new ApiError({ status: 400, body: { code: "something_else" } }))).toBeNull();
    expect(browserErrorCode(new Error("x"))).toBeNull();
  });

  test("an import refusal is shown in the server's own words", () => {
    const body = { code: "invalid_name", message: "Row 3: the cookie name isn't valid.", row: 3 };
    expect(browserImportError(new ApiError({ status: 400, body }))).toBe("Row 3: the cookie name isn't valid.");
    expect(browserImportError(new ApiError({ status: 400, body: { message: "x" } }))).toBeNull();
    expect(browserImportError(new ApiError({ status: 500, body }))).toBeNull();
  });

  test("a login refusal shows the server's words only for the codes it writes for people", () => {
    const fallback = "Couldn't reach your browser. Try again.";
    for (const code of [
      "browser_site_unclear",
      "browser_shared_login_in_use",
      "browser_site_already_shared",
      "browser_no_login_to_save",
      "browser_login_limit",
      "forbidden",
    ]) {
      const error = new ApiError({ status: 409, body: { code, message: `Said for people (${code}).` } });
      expect(browserLoginErrorMessage(error, fallback)).toBe(`Said for people (${code}).`);
    }
    // Host and transport failures carry internal wording: never shown as-is.
    const raw = [
      new ApiError({
        status: 503,
        body: { code: "browser_unavailable", message: "fetch failed: ECONNREFUSED 10.0.0.4" },
      }),
      new ApiError({ status: 403, body: { code: "FORBIDDEN", message: "Forbidden" } }),
      new ApiError({ status: 422, body: { code: "browser_no_login_to_save", message: "" } }),
      new Error("Network request failed"),
      null,
    ];
    for (const error of raw) expect(browserLoginErrorMessage(error, fallback)).toBe(fallback);
  });

  test("a site another member already shares names them in Save login, Keychain share and import", () => {
    const message =
      "Ada already shares a login for github.com with this project. Ask them to stop sharing it first, or keep yours for Just me.";
    const error = new ApiError({ status: 409, body: { code: "browser_site_already_shared", message } });
    expect(browserLoginErrorMessage(error, "Couldn't save.")).toBe(message);
    expect(browserLoginErrorMessage(error, "Couldn't update sharing.", BROWSER_KEYCHAIN_HUMAN_CODES)).toBe(message);
    expect(browserImportError(error) ?? browserLoginErrorMessage(error, "Couldn't import.")).toBe(message);
  });

  test("only Keychain changes show the server's words for teammates who could not be signed out yet", () => {
    const fallback = "Couldn't update sharing. Try again.";
    const message = "Couldn't sign everyone out of github.com yet — try again.";
    const error = new ApiError({ status: 503, body: { code: "browser_unavailable", message } });
    expect(browserLoginErrorMessage(error, fallback, BROWSER_KEYCHAIN_HUMAN_CODES)).toBe(message);
    // Saving from a tab: the same code is the browser being away, with plain copy.
    expect(browserLoginErrorMessage(error, fallback)).toBe(fallback);
  });
});
