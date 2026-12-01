import { describe, expect, test } from "bun:test";
import { STUDIO_PASSWORD_LINK_SENT, StudioPasswordLinkSentError } from "./password-reset-link.ts";

describe("StudioPasswordLinkSentError", () => {
  test("answers 403 with its own code, and the link only when the local checkout has one", () => {
    const local = new StudioPasswordLinkSentError("http://localhost:5350/login?reset_token=t");
    expect(local.statusCode).toBe(403);
    expect(local.toJSON()).toMatchObject({
      code: STUDIO_PASSWORD_LINK_SENT,
      reset_url: "http://localhost:5350/login?reset_token=t",
    });
    const deployed = new StudioPasswordLinkSentError(null).toJSON();
    expect(deployed.code).toBe(STUDIO_PASSWORD_LINK_SENT);
    expect("reset_url" in deployed).toBe(false);
  });
});
