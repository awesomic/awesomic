import { describe, expect, it } from "bun:test";
import { installStoragePolyfills } from "../../test-utils/storage-polyfill";
import {
  buildLoginPathWithReturnTo,
  consumeAuthReturnTo,
  readAuthReturnTo,
  stashAuthReturnTo,
} from "../auth-return-to";

describe("the path a guarded route hands to the sign-in page", () => {
  it("reads a same-origin path and refuses anything that leaves this origin", () => {
    expect(readAuthReturnTo(new URLSearchParams({ returnTo: "/settings/billing" }))).toBe("/settings/billing");
    for (const value of ["//evil.example", "/\\evil.example", "https://evil.example", "javascript:alert(1)"]) {
      expect(readAuthReturnTo(new URLSearchParams({ returnTo: value }))).toBeNull();
    }
    expect(readAuthReturnTo(new URLSearchParams())).toBeNull();
    expect(readAuthReturnTo()).toBeNull();
  });

  it("leaves the connect flow's own paths to the connect flow", () => {
    expect(readAuthReturnTo(new URLSearchParams({ returnTo: "/oauth/authorize?client_id=x" }))).toBeNull();
    expect(readAuthReturnTo(new URLSearchParams({ returnTo: "/api/sites/access?site=1&return=%2Fdocs" }))).toBeNull();
  });

  it("builds the sign-in address that resumes the attempted path", () => {
    const path = buildLoginPathWithReturnTo("/settings/billing");
    expect(path?.startsWith("/login?")).toBe(true);
    expect(new URLSearchParams(path?.split("?")[1] ?? "").get("returnTo")).toBe("/settings/billing");
    expect(buildLoginPathWithReturnTo("//evil.example")).toBeNull();
  });

  it("can open the signup address for a page meant for new people", () => {
    const path = buildLoginPathWithReturnTo("/workshop/demo-event", "/signup");
    expect(path?.startsWith("/signup?")).toBe(true);
    expect(new URLSearchParams(path?.split("?")[1] ?? "").get("returnTo")).toBe("/workshop/demo-event");
    expect(buildLoginPathWithReturnTo("//evil.example", "/signup")).toBeNull();
  });

  it("keeps the attempted path across the email-verification hop, once", () => {
    installStoragePolyfills();
    stashAuthReturnTo("/settings/billing");
    // The emailed verification link opens a new page load: the path is read back from storage.
    expect(consumeAuthReturnTo()).toBe("/settings/billing");
    expect(consumeAuthReturnTo()).toBeNull();
  });

  it("never keeps an off-origin path, and forgets an expired one", () => {
    const { localStorage } = installStoragePolyfills();
    stashAuthReturnTo("//evil.example");
    expect(consumeAuthReturnTo()).toBeNull();

    localStorage.setItem(
      "somic.auth_return_to",
      JSON.stringify({ path: "/settings/billing", expiresAt: Date.now() - 1 }),
    );
    expect(consumeAuthReturnTo()).toBeNull();
  });
});
