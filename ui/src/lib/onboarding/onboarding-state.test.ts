import { describe, expect, it } from "bun:test";
import {
  isWelcomeReplay,
  needsWelcome,
  parseOnboardingState,
  WELCOME_REPLAY_PATH,
  welcomeReplayReplacesEntry,
  withOnboardingFlag,
  withoutWelcomeReplay,
  withWelcome,
} from "./onboarding-state";

const AT = "2026-09-24T10:00:00.000Z";

describe("onboarding state", () => {
  it("reads the welcome flag and drops everything else", () => {
    expect(
      parseOnboardingState({ welcome: { status: "skipped", at: AT }, tourNew: { status: "done", at: AT } }),
    ).toEqual({ welcome: { status: "skipped", at: AT } });
    expect(parseOnboardingState({ welcome: { status: "seen", at: AT } })).toEqual({});
    expect(parseOnboardingState({ welcome: { status: "done" } })).toEqual({});
  });

  it("shows the welcome only once the account has answered without a flag", () => {
    expect(parseOnboardingState(undefined)).toBeUndefined();
    expect(parseOnboardingState([])).toBeUndefined();
    expect(needsWelcome(undefined)).toBe(false);
    expect(needsWelcome({})).toBe(true);
    expect(needsWelcome({ welcome: { status: "done", at: AT } })).toBe(false);
  });

  it("records the outcome without touching the rest of the state", () => {
    expect(withWelcome({}, "skipped", AT)).toEqual({ welcome: { status: "skipped", at: AT } });
  });

  it("recognises the replay request the account menu sends and strips only it", () => {
    const [path, query] = WELCOME_REPLAY_PATH.split("?");
    expect(path).toBe("/explore");
    expect(isWelcomeReplay(new URLSearchParams(query))).toBe(true);
    expect(isWelcomeReplay(new URLSearchParams("welcome=1"))).toBe(false);
    expect(isWelcomeReplay(new URLSearchParams(""))).toBe(false);
    expect(withoutWelcomeReplay(new URLSearchParams(`${query}&prompt=hi`)).toString()).toBe("prompt=hi");
  });

  it("replaces the history entry only when the replay starts on /new", () => {
    expect(welcomeReplayReplacesEntry("/explore")).toBe(true);
    expect(welcomeReplayReplacesEntry("/projects/p1")).toBe(false);
    expect(welcomeReplayReplacesEntry("/settings/account")).toBe(false);
  });

  it("reads the invite-team flag beside the welcome and sets it without touching the welcome", () => {
    const state = parseOnboardingState({
      welcome: { status: "skipped", at: AT },
      inviteTeam: { status: "done", at: AT },
    });
    expect(state).toEqual({ welcome: { status: "skipped", at: AT }, inviteTeam: { status: "done", at: AT } });
    expect(withOnboardingFlag({ welcome: { status: "done", at: AT } }, "inviteTeam", "skipped", AT)).toEqual({
      welcome: { status: "done", at: AT },
      inviteTeam: { status: "skipped", at: AT },
    });
  });
});
