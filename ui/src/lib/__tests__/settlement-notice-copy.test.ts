import { describe, expect, test } from "bun:test";
import {
  TURN_SETTLEMENT_NOTICE_STATES,
  TURN_SETTLEMENT_PUBLIC_SKIP_GROUP_LIMIT,
  TURN_SETTLEMENT_PUBLIC_SKIP_REASONS,
  type TurnSettlementNotice,
  WORKSPACE_BRIDGE_FAILURE_REASONS,
  WORKSPACE_BRIDGE_PHASES,
  WORKSPACE_BRIDGE_SECONDARY_ACTIONS,
} from "../../api/task-conversation";
import { describeSettlementNotice } from "../settlement-notice-copy";

function notice(overrides: Partial<TurnSettlementNotice> = {}): TurnSettlementNotice {
  return {
    state: "settlement_failed",
    supportId: "0123456789abcdef",
    primary: { phase: "host_context_apply", reason: "host_apply_failed" },
    secondary: { action: "provider_replay_refused", count: 2 },
    ...overrides,
  };
}

describe("settlement notice copy", () => {
  test("every state has plain-language copy and never shows its enum value", () => {
    for (const state of TURN_SETTLEMENT_NOTICE_STATES) {
      const copy = describeSettlementNotice(notice({ state }));
      expect(copy.title.length).toBeGreaterThan(0);
      expect(copy.body.length).toBeGreaterThan(0);
      expect(`${copy.title} ${copy.body}`).not.toContain(state);
      expect(`${copy.title} ${copy.body}`).not.toContain("_");
    }
  });

  test("every phase and reason has copy, and no enum identifier reaches the user", () => {
    for (const phase of WORKSPACE_BRIDGE_PHASES) {
      for (const reason of WORKSPACE_BRIDGE_FAILURE_REASONS) {
        const copy = describeSettlementNotice(notice({ primary: { phase, reason }, secondary: null }));
        expect(copy.details).toHaveLength(1);
        expect(copy.details[0]).not.toContain(phase);
        expect(copy.details[0]).not.toContain(reason);
        expect(copy.details[0]).not.toContain("_");
      }
    }
  });

  test("every secondary action has copy and reads as an action Studio took", () => {
    for (const action of WORKSPACE_BRIDGE_SECONDARY_ACTIONS) {
      const copy = describeSettlementNotice(notice({ primary: null, secondary: { action, count: 1 } }));
      expect(copy.details).toEqual(["We stopped this turn from being run again, so it couldn't be charged twice."]);
      expect(copy.details[0]).not.toContain(action);
    }
  });

  test("a repeated refusal names how many times without changing the cause", () => {
    const copy = describeSettlementNotice(notice({ secondary: { action: "provider_replay_refused", count: 3 } }));
    expect(copy.details[1]).toContain("3 times");
    // The refusal never displaces the primary cause; it follows it.
    expect(copy.details[0]).toContain("Stopped while");
  });

  /**
   * The reply above the notice is real and useful. Copy that reads as an error
   * would undo the whole point of stage 4.
   */
  test("the reply is never described as failed or lost", () => {
    for (const state of TURN_SETTLEMENT_NOTICE_STATES) {
      const copy = describeSettlementNotice(notice({ state }));
      const text = `${copy.title} ${copy.body}`.toLowerCase();
      for (const word of ["error", "failed", "failure", "lost", "crash", "fatal"]) {
        expect(text).not.toContain(word);
      }
    }
  });

  /**
   * Criterion 4 has a genuinely open window: a worker that dies before the
   * settlement mark is written still meets the replay fence. No sentence may
   * promise coverage the system does not have.
   */
  test("no copy generalizes beyond the one reply it sits under", () => {
    for (const state of TURN_SETTLEMENT_NOTICE_STATES) {
      const copy = describeSettlementNotice(notice({ state }));
      const text = `${copy.title} ${copy.body}`.toLowerCase();
      for (const claim of ["always", "never lose", "nothing is lost", "every turn", "guarantee"]) {
        expect(text).not.toContain(claim);
      }
    }
  });

  /**
   * The case this phase/reason pair exists for: recovery reopened the workspace
   * and found a rebuilt one. That turn used to be reported as saved, so the
   * detail has to say the changes were not there — not that "part of it" came
   * back, which would describe a partial save that never happened.
   */
  test("a rebuilt workspace is described as holding none of the turn's changes", () => {
    const copy = describeSettlementNotice(
      notice({
        state: "settlement_failed",
        primary: { phase: "sandbox_runtime_reached", reason: "sandbox_runtime_replaced" },
        secondary: null,
      }),
    );
    expect(copy.details[0]).toBe(
      "Stopped while reopening the workspace this turn ran in: it had already been rebuilt, so this turn's changes were no longer in it.",
    );
  });

  /**
   * #2200: recovery reopened a workspace that held none of the files the turn
   * wrote. Nothing proves why, so the copy states what was seen and claims no
   * rebuild it cannot show.
   */
  test("an empty reopened workspace is described as missing the turn's files", () => {
    const copy = describeSettlementNotice(
      notice({
        state: "settlement_failed",
        primary: { phase: "sandbox_runtime_reached", reason: "sandbox_workspace_empty" },
        secondary: null,
      }),
    );
    expect(copy.details[0]).toBe(
      "Stopped while reopening the workspace this turn ran in: it no longer held any of the files this turn wrote.",
    );
    expect(copy.details[0]).not.toContain("rebuilt");
  });

  test("an archived turn's copy names the chat ending rather than a failure", () => {
    const copy = describeSettlementNotice(notice({ state: "archived", primary: null, secondary: null }));
    expect(`${copy.title} ${copy.body}`).toContain("chat ended");
    // The reply itself is still there and still useful; only the saving step
    // did not finish.
    expect(copy.body).toContain("stays here");
  });

  test("rolling archived no-loss copy says saving finished and never warns of possible loss", () => {
    const copy = describeSettlementNotice(
      notice({
        state: "archived",
        primary: null,
        secondary: null,
        receipt: {
          published: [],
          publicationFailures: [],
          synced: { count: 1, paths: ["site/index.html"] },
          skipped: [],
          loss: { certainty: "none", knownCount: 0, knownPaths: [] },
        },
      }),
    );
    expect(copy.title).toBe("This turn's changes were saved before the chat ended");
    expect(copy.body).toBe("The reply above and this turn's project changes were saved. The chat then ended.");
    expect(`${copy.title} ${copy.body}`).not.toMatch(/still saving|did not finish|may not have been saved/i);
  });

  test("a turn with no diagnosis has no details to disclose", () => {
    const copy = describeSettlementNotice(notice({ primary: null, secondary: null, supportId: null }));
    expect(copy.details).toEqual([]);
    expect(copy.supportId).toBeNull();
  });

  test("the support id is carried through for a designer to quote", () => {
    expect(describeSettlementNotice(notice()).supportId).toBe("0123456789abcdef");
  });

  test("renders published, synced, skipped source/reason, and exact loss facts", () => {
    const copy = describeSettlementNotice(
      notice({
        primary: null,
        secondary: null,
        receipt: {
          published: [{ path: "site/index.html", url: "https://example.test/site" }],
          publicationFailures: [{ path: "site/preview.html", reason: "publication_failed" }],
          synced: { count: 2, paths: ["site/app.css", "site/index.html"] },
          skipped: [{ source: "pull", reason: "save_incomplete", count: 1, paths: ["video.mov"] }],
          loss: { certainty: "known", knownCount: 1, knownPaths: ["video.mov"] },
        },
      }),
    );

    expect(copy.details).toEqual([
      "Published site/index.html: https://example.test/site",
      "Could not publish site/preview.html.",
      "Saved 2 project paths: site/app.css, site/index.html.",
      "Skipped 1 path during workspace pull (the save did not finish): video.mov.",
      "Known unsaved paths (1): video.mov.",
    ]);
    expect(JSON.stringify(copy)).not.toContain("transfer_failed");
  });

  test("bounds legacy unbounded path arrays and never renders omitted paths", () => {
    const paths = Array.from({ length: 75 }, (_, index) => `generated/file-${index}.txt`);
    const copy = describeSettlementNotice(
      notice({
        primary: null,
        secondary: null,
        receipt: {
          published: [],
          publicationFailures: [],
          synced: { count: 75, paths },
          skipped: [
            { source: "project_files", reason: "already_saved", count: 75, paths },
            { source: "pull", reason: "save_incomplete", count: 2, paths: ["known.txt"] },
          ],
          loss: { certainty: "known", knownCount: 75, knownPaths: paths },
        },
      }),
    );

    expect(copy.details[0]).toContain("generated/file-19.txt");
    expect(copy.details[0]).toContain("55 more not shown");
    expect(copy.details[0]).not.toContain("generated/file-20.txt");
    expect(copy.details[0]).not.toContain("generated/file-74.txt");
    expect(copy.details[1]).toContain("generated/file-19.txt");
    expect(copy.details[1]).toContain("55 more not shown");
    expect(copy.details[1]).not.toContain("generated/file-20.txt");
    expect(copy.details[1]).not.toContain("generated/file-74.txt");
    expect(copy.details[2]).toBe(
      "Skipped 2 paths during workspace pull (the save did not finish); known paths: known.txt.",
    );
    expect(copy.details[3]).toContain("generated/file-19.txt");
    expect(copy.details[3]).toContain("55 more not shown");
    expect(copy.details[3]).not.toContain("generated/file-20.txt");
    expect(copy.details[3]).not.toContain("generated/file-74.txt");
  });

  test("never renders a legacy skip group beyond the public group bound", () => {
    const skipped = Array.from({ length: TURN_SETTLEMENT_PUBLIC_SKIP_GROUP_LIMIT + 1 }, (_, index) => ({
      source: "pull" as const,
      reason: "save_incomplete" as const,
      count: 1,
      paths: [`legacy-skip-${index}.txt`],
    }));
    const copy = describeSettlementNotice(
      notice({
        primary: null,
        secondary: null,
        receipt: {
          published: [],
          publicationFailures: [],
          synced: { count: 0, paths: [] },
          skipped,
          loss: { certainty: "none", knownCount: 0, knownPaths: [] },
        },
      }),
    );

    expect(copy.details).toHaveLength(TURN_SETTLEMENT_PUBLIC_SKIP_GROUP_LIMIT);
    expect(copy.details.at(-1)).toContain(`legacy-skip-${TURN_SETTLEMENT_PUBLIC_SKIP_GROUP_LIMIT - 1}.txt`);
    expect(JSON.stringify(copy)).not.toContain(`legacy-skip-${TURN_SETTLEMENT_PUBLIC_SKIP_GROUP_LIMIT}.txt`);
  });

  test("uses declared omitted counts without joining paths the worker did not send", () => {
    const paths = Array.from({ length: 20 }, (_, index) => `generated/file-${index}.txt`);
    const copy = describeSettlementNotice(
      notice({
        primary: null,
        secondary: null,
        receipt: {
          published: [],
          publishedCount: 0,
          publishedOmittedCount: 0,
          publicationFailures: [],
          publicationFailuresCount: 0,
          publicationFailuresOmittedCount: 0,
          synced: { count: 75, paths, pathsOmittedCount: 55 },
          skipped: [
            {
              source: "pull",
              reason: "save_incomplete",
              count: 75,
              paths,
              pathsOmittedCount: 55,
            },
          ],
          loss: { certainty: "known", knownCount: 75, knownPaths: paths, knownPathsOmittedCount: 55 },
        },
      }),
    );

    expect(copy.details).toEqual([
      `Saved 75 project paths: ${paths.join(", ")}; 55 more not shown.`,
      `Skipped 75 paths during workspace pull (the save did not finish): ${paths.join(", ")}; 55 more not shown.`,
      `Known unsaved paths (75): ${paths.join(", ")}; 55 more not shown.`,
    ]);
  });

  test("plainly says when synced, skipped, and lost path samples were all omitted", () => {
    const copy = describeSettlementNotice(
      notice({
        primary: null,
        secondary: null,
        receipt: {
          published: [],
          publishedCount: 0,
          publishedOmittedCount: 0,
          publicationFailures: [],
          publicationFailuresCount: 0,
          publicationFailuresOmittedCount: 0,
          synced: { count: 2, paths: [], pathsOmittedCount: 2 },
          skipped: [
            {
              source: "pull",
              reason: "save_incomplete",
              count: 2,
              paths: [],
              pathsOmittedCount: 2,
            },
          ],
          loss: { certainty: "known", knownCount: 2, knownPaths: [], knownPathsOmittedCount: 2 },
        },
      }),
    );

    expect(copy.details).toEqual([
      "Saved 2 project paths; paths were not shown.",
      "Skipped 2 paths during workspace pull (the save did not finish); paths were not shown.",
      "Known unsaved paths (2); paths were not shown.",
    ]);
    expect(copy.details.join(" ")).not.toContain(": ;");
  });

  test("states unknown loss plainly without claiming any path is safe", () => {
    const copy = describeSettlementNotice(
      notice({
        primary: null,
        secondary: null,
        receipt: {
          published: [],
          publicationFailures: [],
          synced: { count: 0, paths: [] },
          skipped: [{ source: "pull", reason: "save_incomplete", count: 1, paths: [] }],
          loss: { certainty: "unknown", knownCount: 0, knownPaths: [] },
        },
      }),
    );
    expect(copy.details).toContain(
      "Skipped 1 path during workspace pull (the save did not finish); exact paths were not captured.",
    );
    expect(copy.details).toContain("Awesomic could not determine exactly which project changes were not saved.");
    expect(JSON.stringify(copy).toLowerCase()).not.toContain("safe");
  });

  test("labels a concurrent partial snapshot count as a lower bound, never an exact total", () => {
    const copy = describeSettlementNotice(
      notice({
        primary: null,
        secondary: null,
        receipt: {
          published: [],
          publicationFailures: [],
          synced: { count: 0, paths: [] },
          skipped: [
            {
              source: "pull",
              reason: "save_incomplete",
              count: 2,
              countCertainty: "lower_bound",
              paths: ["known-a.mov", "known-b.mov"],
            },
          ],
          loss: { certainty: "unknown", knownCount: 2, knownPaths: ["known-a.mov", "known-b.mov"] },
        },
      }),
    );

    expect(copy.details[0]).toBe(
      "At least 2 paths were skipped during workspace pull (the save did not finish): known-a.mov, known-b.mov.",
    );
    expect(copy.details[0]).not.toStartWith("Skipped 2 paths");
  });

  test("uses count-neutral skip reason copy for multiple paths", () => {
    const copy = describeSettlementNotice(
      notice({
        primary: null,
        secondary: null,
        receipt: {
          published: [],
          publicationFailures: [],
          synced: { count: 0, paths: [] },
          skipped: [{ source: "project_files", reason: "too_large", count: 2, paths: ["a.mov", "b.mov"] }],
          loss: { certainty: "known", knownCount: 2, knownPaths: ["a.mov", "b.mov"] },
        },
      }),
    );

    expect(copy.details[0]).toBe("Skipped 2 paths during project-file save (too large to save): a.mov, b.mov.");
  });

  test("every public skip reason has client-owned copy and exposes no enum or internal wording", () => {
    for (const reason of TURN_SETTLEMENT_PUBLIC_SKIP_REASONS) {
      const copy = describeSettlementNotice(
        notice({
          primary: null,
          secondary: null,
          receipt: {
            published: [],
            publicationFailures: [],
            synced: { count: 0, paths: [] },
            skipped: [{ source: "project_files", reason, count: 1, paths: ["work.txt"] }],
            loss: { certainty: "known", knownCount: 1, knownPaths: ["work.txt"] },
          },
        }),
      );
      expect(copy.details[0]).not.toContain(reason);
      expect(copy.details[0]).not.toContain("provider");
      expect(copy.details[0]).not.toContain("cleanup");
      expect(copy.details[0]).not.toContain("replay");
      expect(copy.details[0]).not.toContain("_");
    }
  });
});
