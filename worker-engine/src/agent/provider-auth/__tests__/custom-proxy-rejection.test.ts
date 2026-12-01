import { describe, expect, test } from "bun:test";
import { ProviderSubscriptionErrorCode } from "../../../integrations/provider-subscription-contract.ts";
import {
  customProxyAuthRejection,
  customProxyRejectionAfterThrow,
  customProxyRejectionCause,
} from "../custom-proxy-rejection.ts";
import { ProviderSubscriptionTurnError } from "../errors.ts";

const PROXY_401 = "unexpected status 401 Unauthorized: Missing or invalid bearer token";
const CLI_EXIT = "codex CLI exited 1: ERROR codex_skills_extension: failed to scan skill path";

describe("customProxyAuthRejection", () => {
  test("a proxy auth failure becomes a typed auth_expired error", () => {
    const error = customProxyAuthRejection("custom_proxy", PROXY_401);
    expect(error).toBeInstanceOf(ProviderSubscriptionTurnError);
    expect(error?.code).toBe(ProviderSubscriptionErrorCode.AuthExpired);
  });

  test.each([
    "studio",
    "user_subscription",
    undefined,
  ] as const)("a 401 on %s credentials is not a proxy rejection", (source) => {
    expect(customProxyAuthRejection(source, PROXY_401)).toBeNull();
  });

  test("a proxy failure that is not an auth failure is left alone", () => {
    expect(customProxyAuthRejection("custom_proxy", "Selected model is at capacity.")).toBeNull();
    expect(customProxyAuthRejection("custom_proxy", "429 Too Many Requests")).toBeNull();
  });

  // Claude Code tags a 403 (a proxy policy refusing a model) with the same member as a 401.
  test("the structured Claude member alone does not say the proxy refused its token", () => {
    expect(customProxyAuthRejection("custom_proxy", "authentication_failed")).toBeNull();
  });
});

describe("customProxyRejectionAfterThrow", () => {
  test("a reported rejection wins over the CLI exit that followed it", () => {
    expect(customProxyRejectionAfterThrow("custom_proxy", [PROXY_401], CLI_EXIT)?.code).toBe(
      ProviderSubscriptionErrorCode.AuthExpired,
    );
  });

  test("a thrown rejection counts when nothing was reported", () => {
    expect(customProxyRejectionAfterThrow("custom_proxy", [], PROXY_401)?.code).toBe(
      ProviderSubscriptionErrorCode.AuthExpired,
    );
  });

  test("an unrelated crash stays an unrelated crash", () => {
    expect(customProxyRejectionAfterThrow("custom_proxy", ["stream closed"], CLI_EXIT)).toBeNull();
    expect(customProxyRejectionAfterThrow("studio", [PROXY_401], CLI_EXIT)).toBeNull();
  });
});

describe("customProxyRejectionCause", () => {
  test("names the cause from the message or from the typed error", () => {
    expect(customProxyRejectionCause("custom_proxy", PROXY_401)).toBe("custom_proxy_auth_rejected");
    const typed = new ProviderSubscriptionTurnError(ProviderSubscriptionErrorCode.AuthExpired);
    expect(customProxyRejectionCause("custom_proxy", typed.message, typed)).toBe("custom_proxy_auth_rejected");
  });

  test("gives no cause off the proxy or for another typed code", () => {
    const typed = new ProviderSubscriptionTurnError(ProviderSubscriptionErrorCode.AuthExpired);
    expect(customProxyRejectionCause("user_subscription", typed.message, typed)).toBeNull();
    const limit = new ProviderSubscriptionTurnError(ProviderSubscriptionErrorCode.ProviderLimit);
    expect(customProxyRejectionCause("custom_proxy", limit.message, limit)).toBeNull();
  });
});
