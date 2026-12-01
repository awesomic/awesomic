import { afterEach, describe, expect, mock, test } from "bun:test";
import {
  clearEmailConfirmationToken,
  peekEmailConfirmationToken,
  scrubEmailConfirmationToken,
  stashEmailConfirmationTokenFromLocation,
} from "../email-confirm-token";
import { scrubQrFragmentsDeep } from "../sentry";

afterEach(clearEmailConfirmationToken);

describe("email confirmation token boot handling", () => {
  test("moves the token into memory and strips it before app boot", () => {
    const replaceState = mock(() => undefined);
    stashEmailConfirmationTokenFromLocation(
      { pathname: "/confirm-email", search: "?source=email", hash: "#token=mailbox-bearer&done=1" },
      { state: { idx: 0 }, replaceState },
    );

    expect(peekEmailConfirmationToken()).toBe("mailbox-bearer");
    expect(replaceState).toHaveBeenCalledWith({ idx: 0 }, "", "/confirm-email?source=email#done=1");
  });

  test("leaves unrelated pages alone", () => {
    const replaceState = mock(() => undefined);
    stashEmailConfirmationTokenFromLocation(
      { pathname: "/projects", search: "", hash: "#token=ordinary-filter" },
      { state: null, replaceState },
    );
    expect(peekEmailConfirmationToken()).toBeNull();
    expect(replaceState).not.toHaveBeenCalled();
  });
});

describe("email confirmation token telemetry scrubbing", () => {
  test("redacts token query parameters in strings and nested Sentry payloads", () => {
    const url = "https://studio.test/confirm-email?source=email&token=mailbox-bearer#done";
    expect(scrubEmailConfirmationToken(url)).toBe(
      "https://studio.test/confirm-email?source=email&token=[redacted]#done",
    );
    const event = { request: { url }, breadcrumbs: [{ data: { from: "/confirm-email#token=mailbox-bearer" } }] };
    expect(JSON.stringify(scrubQrFragmentsDeep(event))).not.toContain("mailbox-bearer");
    expect(scrubEmailConfirmationToken("https://studio.test/confirm-email#token=mailbox-bearer")).toBe(
      "https://studio.test/confirm-email#token=[redacted]",
    );
  });
});
