import { describe, expect, test } from "bun:test";
import { ValidationError } from "@/shared/index.ts";
import { parseOnboardingPatch, parseStoredOnboarding } from "../onboarding-state.ts";

const NOW = new Date("2026-09-24T10:00:00.000Z");

describe("parseOnboardingPatch", () => {
  test("stamps the welcome flag with the server time", () => {
    expect(parseOnboardingPatch({ welcome: "skipped" }, NOW)).toEqual({
      welcome: { status: "skipped", at: NOW.toISOString() },
    });
  });

  test("accepts the invite_team flag the first-run build card marks", () => {
    expect(parseOnboardingPatch({ invite_team: "done" }, NOW)).toEqual({
      invite_team: { status: "done", at: NOW.toISOString() },
    });
    expect(parseOnboardingPatch({ invite_team: "skipped", welcome: "done" }, NOW)).toEqual({
      invite_team: { status: "skipped", at: NOW.toISOString() },
      welcome: { status: "done", at: NOW.toISOString() },
    });
  });

  test.each([
    [null],
    [[]],
    ["done"],
    [{}],
    [{ tour_new: "done" }],
    [{ welcome: "seen" }],
    [{ welcome: { status: "done" } }],
  ])("rejects %p", (body) => {
    expect(() => parseOnboardingPatch(body, NOW)).toThrow(ValidationError);
  });
});

describe("parseStoredOnboarding", () => {
  test("keeps a well-formed welcome flag and drops the rest", () => {
    expect(
      parseStoredOnboarding({
        welcome: { status: "done", at: "2026-09-01T00:00:00Z" },
        tour_new: { status: "done", at: "2026-09-01T00:00:00Z" },
        notify_designer_replies: true,
      }),
    ).toEqual({ welcome: { status: "done", at: "2026-09-01T00:00:00Z" } });
  });

  test("reads a stored invite_team flag", () => {
    expect(parseStoredOnboarding({ invite_team: { status: "skipped", at: "2026-12-01T00:00:00Z" } })).toEqual({
      invite_team: { status: "skipped", at: "2026-12-01T00:00:00Z" },
    });
  });

  test("accepts a JSONB value that arrives as a string", () => {
    expect(parseStoredOnboarding('{"welcome":{"status":"skipped","at":"x"}}')).toEqual({
      welcome: { status: "skipped", at: "x" },
    });
  });

  test.each([
    [undefined],
    [null],
    ["not json"],
    [[]],
    [42],
    [{ welcome: { status: "seen", at: "x" } }],
  ])("reads %p as an empty state", (raw) => {
    expect(parseStoredOnboarding(raw)).toEqual({});
  });
});
