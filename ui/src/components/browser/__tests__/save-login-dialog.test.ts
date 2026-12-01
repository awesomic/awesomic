import { describe, expect, test } from "bun:test";
import { ApiError } from "../../../api/client";
import { SAVE_LOGIN_COPY, saveLoginError, shareWarning } from "../SaveLoginDialog";

const unclear = {
  code: "browser_site_unclear",
  message: "Can't tell where this site's login starts, so it can't be saved or shared.",
};

describe("saving a login", () => {
  test("a site the server cannot pin down shows its own words, with no Retry, for Just me", () => {
    expect(saveLoginError(new ApiError({ status: 422, body: unclear }), "user")).toEqual({
      message: unclear.message,
      final: true,
    });
  });

  test("sharing such a site points to Just me and keeps Save", () => {
    expect(saveLoginError(new ApiError({ status: 422, body: unclear }), "project")).toEqual({
      message: SAVE_LOGIN_COPY.cantShare,
      final: false,
    });
  });

  test("other human refusals show the server's words and can be tried again", () => {
    const body = {
      code: "browser_shared_login_in_use",
      message: "You're signed in with Ada's shared login. Only Ada can save it.",
    };
    expect(saveLoginError(new ApiError({ status: 409, body }), "user")).toEqual({
      message: body.message,
      final: false,
    });
  });

  test("anything else gets plain copy, never the raw message", () => {
    const raw = new ApiError({
      status: 503,
      body: { code: "browser_unavailable", message: "fetch failed: ECONNRESET" },
    });
    expect(saveLoginError(raw, "user")).toEqual({ message: SAVE_LOGIN_COPY.failed, final: false });
    expect(saveLoginError(new Error("boom"), "project")).toEqual({ message: SAVE_LOGIN_COPY.failed, final: false });
  });

  test("the share warning names the project and the site", () => {
    expect(shareWarning("Acme", "github.com")).toBe(
      "Everyone in Acme and their agents will be signed in as you on github.com.",
    );
  });
});
