import { describe, expect, it } from "bun:test";
import { ApiError } from "../api/client";
import { installFailure, readInstallLink } from "./install-link";

describe("readInstallLink", () => {
  it("reads a setup link and a sign-in link from the fragment", () => {
    expect(readInstallLink("#code=AB12-CD34-EF56")).toEqual({ kind: "setup", code: "AB12-CD34-EF56" });
    expect(readInstallLink("#signin=ZX98-YW76")).toEqual({ kind: "signin", code: "ZX98-YW76" });
  });

  it("prefers sign-in when both are present, and ignores empty or missing codes", () => {
    expect(readInstallLink("#code=A&signin=B")).toEqual({ kind: "signin", code: "B" });
    expect(readInstallLink("#code=%20")).toBeNull();
    expect(readInstallLink("")).toBeNull();
    expect(readInstallLink("#other=1")).toBeNull();
  });
});

describe("installFailure", () => {
  it("maps the worker's codes to one recovery each", () => {
    expect(installFailure(new ApiError({ status: 409, body: { code: "INSTALL_DONE" } }))).toBe("already_set_up");
    expect(installFailure(new ApiError({ status: 403, body: { code: "SETUP_CODE_INVALID" } }))).toBe("setup_expired");
    expect(installFailure(new ApiError({ status: 403, body: { code: "SIGNIN_CODE_INVALID" } }))).toBe("signin_expired");
  });

  it("treats anything else as worth a retry", () => {
    expect(installFailure(new ApiError({ status: 503, body: { code: "X" } }))).toBe("retry");
    expect(installFailure(new TypeError("Failed to fetch"))).toBe("retry");
  });
});
