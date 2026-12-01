import { describe, expect, it } from "bun:test";
import { isAgentFinishedTransition, shouldPlayCompletionSound } from "../use-completion-sound";

describe("isAgentFinishedTransition", () => {
  it("fires when a running turn settles to idle (work finished)", () => {
    expect(isAgentFinishedTransition("running", "idle")).toBe(true);
  });

  it("fires when a running turn pauses to ask the user", () => {
    expect(isAgentFinishedTransition("running", "awaiting_user")).toBe(true);
  });

  it("fires when a queued turn resolves straight to idle", () => {
    expect(isAgentFinishedTransition("queued", "idle")).toBe(true);
  });

  it("does not fire while the turn is still progressing (queued → running)", () => {
    expect(isAgentFinishedTransition("queued", "running")).toBe(false);
  });

  it("does not fire on failure or interruption", () => {
    expect(isAgentFinishedTransition("running", "error")).toBe(false);
    expect(isAgentFinishedTransition("running", "interrupted")).toBe(false);
    expect(isAgentFinishedTransition("running", "archived")).toBe(false);
  });

  it("does not fire on mount or before any work started (null prev)", () => {
    expect(isAgentFinishedTransition(null, "idle")).toBe(false);
    expect(isAgentFinishedTransition(null, "awaiting_user")).toBe(false);
  });

  it("does not fire when an idle session simply loads (idle → idle)", () => {
    expect(isAgentFinishedTransition("idle", "idle")).toBe(false);
  });

  it("does not re-fire once already at rest (idle → awaiting_user)", () => {
    expect(isAgentFinishedTransition("idle", "awaiting_user")).toBe(false);
  });
});

describe("shouldPlayCompletionSound", () => {
  it("does not play for completion transitions while sound is gated", () => {
    expect(shouldPlayCompletionSound("running", "idle", false)).toBe(false);
    expect(shouldPlayCompletionSound("queued", "awaiting_user", false)).toBe(false);
  });

  it("plays for completion transitions once sound is allowed", () => {
    expect(shouldPlayCompletionSound("running", "idle", true)).toBe(true);
    expect(shouldPlayCompletionSound("queued", "awaiting_user", true)).toBe(true);
  });
});
