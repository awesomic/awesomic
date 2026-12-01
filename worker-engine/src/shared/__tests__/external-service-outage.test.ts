import { describe, expect, test } from "bun:test";
import {
  ExternalServiceError,
  ExternalServiceTimeoutError,
  ExternalServiceUnreachableError,
  isExternalServiceOutage,
  isExternalServiceTimeout,
  ValidationError,
} from "@/shared/errors.ts";

const timedOut = () => new ExternalServiceTimeoutError("marketplace", new DOMException("timed out", "TimeoutError"));
const unreachable = () => new ExternalServiceUnreachableError("marketplace", new TypeError("fetch failed"));

// #5309: an outage (timeout or no connection) is the other service's, not a Studio Issue.
describe("isExternalServiceOutage", () => {
  test("is true for a timeout, an unreachable service, and either one re-wrapped by a caller", () => {
    expect(isExternalServiceOutage(timedOut())).toBe(true);
    expect(isExternalServiceOutage(unreachable())).toBe(true);
    expect(isExternalServiceOutage(new ExternalServiceError("billing", "upstream", unreachable()))).toBe(true);
    expect(isExternalServiceOutage(new ExternalServiceError("billing", "upstream", timedOut()))).toBe(true);
  });

  test("is false for a bad status or malformed answer, and for errors that are not a service's", () => {
    expect(isExternalServiceOutage(new ExternalServiceError("marketplace", "request failed with status 500"))).toBe(
      false,
    );
    expect(isExternalServiceOutage(new ValidationError("bad input"))).toBe(false);
    expect(isExternalServiceOutage(new Error("could not be reached"))).toBe(false);
    expect(isExternalServiceOutage(null)).toBe(false);
  });

  test("an unreachable service keeps the plain 502 contract and is not a timeout", () => {
    const error = unreachable();
    expect(error).toBeInstanceOf(ExternalServiceError);
    expect(error.message).toBe("External service error [marketplace]: could not be reached");
    expect(error.statusCode).toBe(502);
    expect(error.code).toBe("EXTERNAL_SERVICE_ERROR");
    expect(isExternalServiceTimeout(error)).toBe(false);
  });
});
