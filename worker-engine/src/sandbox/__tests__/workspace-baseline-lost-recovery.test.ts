import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { WorkspaceBaselineLostRecovery } from "../workspace-baseline-lost-recovery.ts";
import { WORKSPACE_PULL_UNCHANGED_SINCE_PUSH } from "../workspace-stale-base-guard.ts";

const digest = (text: string) => createHash("sha256").update(text).digest("hex");
const bytes = (text: string) => Buffer.from(text);
const history = (pushable: string[], older: string[] = []) => ({
  pushable: new Set(pushable.map(digest)),
  restorable: new Set([...pushable, ...older].map(digest)),
});

describe("WorkspaceBaselineLostRecovery", () => {
  test("a copy the push could have sent is stale; any other copy over a Files version is the agent's", () => {
    const recovery = new WorkspaceBaselineLostRecovery(new Map([["notes.md", history(["v2", "v3"])]]));
    expect(recovery.decide("notes.md", bytes("v2"), bytes("v3"))).toBe(WORKSPACE_PULL_UNCHANGED_SINCE_PUSH);
    expect(recovery.decide("Notes.md", bytes("agent edit"), bytes("v3"))).toBe("write");
    expect(recovery.report()).toEqual({});
  });

  test("an intentional revert to a version older than the turn's start is the agent's work", () => {
    // v1 predates the turn; v3 was current when it started.
    const recovery = new WorkspaceBaselineLostRecovery(new Map([["notes.md", history(["v3"], ["v1"])]]));
    expect(recovery.decide("notes.md", bytes("v1"), bytes("v3"))).toBe("write");
  });

  test("a path without history, or a host copy that is no Files version, keeps the host copy and is named", () => {
    const recovery = new WorkspaceBaselineLostRecovery(new Map([["notes.md", history(["v1"])]]));
    expect(recovery.decide("big.bin", bytes("agent edit"), bytes("newer save"))).toBe("keep");
    expect(recovery.decide("notes.md", bytes("agent edit"), bytes("unmirrored save"))).toBe("keep");
    expect(recovery.decide("notes.md", bytes("agent edit"), bytes("v1"))).toBe("write");
    expect(recovery.report()).toEqual({ recoveredKeptPaths: ["big.bin", "notes.md"] });
    recovery.recordWritten("notes.md");
    expect(recovery.report()).toEqual({
      recoveredKeptPaths: ["big.bin", "notes.md"],
      recoveredUnverifiedPaths: ["notes.md"],
    });
  });

  test("paths match the way Files folds them: NFC, then locale-aware lowercase", () => {
    // Files keys the decomposed, upper-case spelling; the sandbox has the composed one.
    const recovery = new WorkspaceBaselineLostRecovery(new Map([["café.html", history(["pushed"])]]));
    expect(recovery.decide("CAFÉ.HTML", bytes("pushed"), bytes("sibling"))).toBe(WORKSPACE_PULL_UNCHANGED_SINCE_PUSH);
  });
});
