/**
 * Tests for the `video_graph_updated` self-echo policy.
 *
 * These pin the decision itself, independent of the store's save internals:
 * each of the three suppression layers is exercised in isolation, and the
 * must-not-weaken case (a genuine second writer) is asserted directly.
 */

import { beforeEach, describe, expect, it } from "bun:test";
import {
  graphRevisionWatermark,
  hasIssuedMutation,
  isSelfOriginatedGraphRevision,
  rememberSelfMutation,
  resetSelfMutationLedger,
  SELF_MUTATION_MEMORY,
  shouldMarkGraphConflict,
} from "../video-graph-self-echo";

beforeEach(() => {
  resetSelfMutationLedger();
});

describe("issued-mutation ledger", () => {
  it("recognises an id this client issued, and not one it did not", () => {
    rememberSelfMutation("mine-1");
    expect(hasIssuedMutation("mine-1")).toBe(true);
    expect(hasIssuedMutation("someone-elses")).toBe(false);
    expect(hasIssuedMutation(null)).toBe(false);
    expect(hasIssuedMutation(undefined)).toBe(false);
  });

  it("stays bounded, evicting oldest first", () => {
    for (let i = 0; i < SELF_MUTATION_MEMORY + 5; i++) rememberSelfMutation(`id-${i}`);
    expect(hasIssuedMutation("id-0")).toBe(false); // evicted
    expect(hasIssuedMutation(`id-${SELF_MUTATION_MEMORY + 4}`)).toBe(true); // newest kept
  });
});

describe("isSelfOriginatedGraphRevision", () => {
  it("layer 1 — matches an origin id we issued even with nothing in flight", () => {
    rememberSelfMutation("mine-1");
    expect(isSelfOriginatedGraphRevision({ originClientMutationId: "mine-1", savePending: false })).toBe(true);
  });

  it("layer 2 — suppresses while our own save is still in flight (older server sends no origin id)", () => {
    expect(
      isSelfOriginatedGraphRevision({
        originClientMutationId: null,
        savePending: true,
        incomingRevision: 6,
        pendingSaveExpectedRevision: 6,
      }),
    ).toBe(true);
  });

  it("layer 2 is SCOPED — a revision above the one our save will produce is still foreign", () => {
    // Regression: unscoped in-flight suppression swallowed a genuine remote edit
    // outright. Nothing re-runs after the PUT settles, so a user who then stops
    // editing would keep a stale canvas with no conflict notice.
    expect(
      isSelfOriginatedGraphRevision({
        originClientMutationId: null,
        savePending: true,
        incomingRevision: 9,
        pendingSaveExpectedRevision: 6,
      }),
    ).toBe(false);
  });

  it("treats a foreign origin id with nothing in flight as remote", () => {
    expect(isSelfOriginatedGraphRevision({ originClientMutationId: "theirs", savePending: false })).toBe(false);
  });
});

describe("graphRevisionWatermark", () => {
  it("takes whichever of store/acknowledged revision is further ahead", () => {
    expect(graphRevisionWatermark(5, 9)).toBe(9);
    expect(graphRevisionWatermark(12, 3)).toBe(12);
    expect(graphRevisionWatermark(4, null)).toBe(4);
  });
});

describe("shouldMarkGraphConflict", () => {
  const base = {
    graphDirty: true,
    incomingRevision: 10,
    storeRevision: 5,
    acknowledgedRevision: 5,
    savePending: false,
  };

  it("a genuine second writer still raises a conflict — the guarantee this must not weaken", () => {
    expect(shouldMarkGraphConflict({ ...base, originClientMutationId: "theirs" })).toBe(true);
  });

  it("our own echo never raises a conflict, at any arrival order", () => {
    rememberSelfMutation("mine-1");
    // echo beats the PUT response back (save still in flight)
    expect(shouldMarkGraphConflict({ ...base, originClientMutationId: "mine-1", savePending: true })).toBe(false);
    // echo lands after the response settled
    expect(shouldMarkGraphConflict({ ...base, originClientMutationId: "mine-1", savePending: false })).toBe(false);
    // older server omits the origin id, but our save is still in flight and the
    // revision is the one that save will produce
    expect(
      shouldMarkGraphConflict({
        ...base,
        incomingRevision: 6,
        originClientMutationId: null,
        savePending: true,
        pendingSaveExpectedRevision: 6,
      }),
    ).toBe(false);
  });

  it("a foreign revision arriving DURING our save still conflicts — not swallowed", () => {
    // The case the reviewer flagged: without scoping, this returned false and
    // nothing ever re-surfaced it, so the user silently kept a stale canvas.
    expect(
      shouldMarkGraphConflict({
        ...base,
        incomingRevision: 20,
        originClientMutationId: null,
        savePending: true,
        pendingSaveExpectedRevision: 6,
      }),
    ).toBe(true);
  });

  it("never conflicts when there is nothing unsaved to lose", () => {
    expect(shouldMarkGraphConflict({ ...base, graphDirty: false, originClientMutationId: "theirs" })).toBe(false);
  });

  it("ignores a revision we already own", () => {
    expect(shouldMarkGraphConflict({ ...base, incomingRevision: 5, originClientMutationId: "theirs" })).toBe(false);
    // acknowledged ahead of the store revision still counts as owned
    expect(
      shouldMarkGraphConflict({
        ...base,
        incomingRevision: 7,
        storeRevision: 5,
        acknowledgedRevision: 7,
        originClientMutationId: "theirs",
      }),
    ).toBe(false);
  });
});
