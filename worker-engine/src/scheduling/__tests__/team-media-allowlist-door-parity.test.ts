/**
 * The team MEDIA allowlist is enforced on every paid image/video egress path,
 * and it is enforced where the model is finally concrete rather than only where
 * a job is queued.
 *
 * Three reasons this file exists, and all three are about the control being
 * real rather than merely present.
 *
 * 1. THE SUBMIT IS A SEPARATE DOOR FROM THE ENQUEUE. Every enqueue path can
 *    persist `model = NULL`: `resolveRevisionModel` deliberately degrades an
 *    excluded or retired prior model to null, and the canonical/MCP shot path
 *    may never name one. The worker then fills it from its own default. So a
 *    queue-time check alone cannot see the model the job actually spends on,
 *    and a policy tightened while the job waited would never apply.
 *
 * 2. BOTH CATEGORIES AND BOTH RUNTIMES. The host worker calls OpenRouter
 *    directly; the sandboxed agent goes through the broker. Neither can see the
 *    other's traffic, so each needs its own check — for image AND for video.
 *
 * 3. IT LIVES HERE SO IT ACTUALLY RUNS. `.github/workflows/tests.yml` excludes
 *    the `agent` and `api` areas from the Worker suites lane wholesale
 *    (`excluded_areas='agent api'`), so the policy's unit tests beside its
 *    module run locally and in preflight but in NO CI lane. `src/scheduling` is
 *    not excluded — the same reason the text allowlist's parity suite sits here.
 */

import { describe, expect, test } from "bun:test";
import {
  assertMediaModelAllowedForTeam,
  isMediaModelAllowedForTeam,
  type MediaModelKind,
  resolveMediaModelDenial,
} from "@/agent/model-capabilities/team-media-allowlist.ts";
import { ValidationError } from "@/shared/index.ts";

const WORKER_SOURCE = await Bun.file("src/queue/video-generation-worker.ts").text();
const BROKER_SOURCE = await Bun.file("src/sandbox/proxy/openrouter-image-admission.ts").text();
const ENQUEUE_SOURCE = await Bun.file("src/video-studio/job-actions.ts").text();

const IMAGE_MODEL = "google/gemini-3.1-flash-image";
const VIDEO_MODEL = "google/veo-3.1-lite";

describe("every paid media egress path consults the team ceiling", () => {
  /**
   * Derived, not enumerated: the assertion is that each source that resolves an
   * effective media model also names the policy. A new door added to one of
   * these files without a check fails here; a hand-listed door census would
   * simply not mention it.
   */
  test("the worker checks the ceiling at BOTH points where it resolves a default model", () => {
    const resolutions = [...WORKER_SOURCE.matchAll(/row\.model \?\? deps\.(image|video)GenModel/g)].map((m) => m[1]);
    // Both processors resolve a default; if a third media processor appears,
    // this count changes and the author has to decide about its ceiling.
    expect(resolutions.sort()).toEqual(["image", "video"]);
    expect(WORKER_SOURCE).toContain('assertTeamAllowsMediaModel(deps, row, "image"');
    expect(WORKER_SOURCE).toContain('assertTeamAllowsMediaModel(deps, row, "video"');
    expect(WORKER_SOURCE).toContain("loadTeamMediaPolicy");
  });

  test("the worker checks BEFORE the provider call and BEFORE the paid reservation", () => {
    const imageCheck = WORKER_SOURCE.indexOf('assertTeamAllowsMediaModel(deps, row, "image"');
    const imageCall = WORKER_SOURCE.indexOf("deps.imageClient.editImage");
    expect(imageCheck).toBeGreaterThan(-1);
    expect(imageCheck).toBeLessThan(imageCall);

    const videoCheck = WORKER_SOURCE.indexOf('assertTeamAllowsMediaModel(deps, row, "video"');
    const reservation = WORKER_SOURCE.indexOf("const reservation = ");
    expect(videoCheck).toBeGreaterThan(-1);
    expect(videoCheck).toBeLessThan(reservation);
  });

  test("a job resuming from an existing provider job id is NOT re-checked", () => {
    // It has already been paid for. Refusing it there would abandon a running
    // generation the team was charged for without preventing any spend, and the
    // owner's intent is to stop NEW spend.
    const resumeBranch = WORKER_SOURCE.slice(
      WORKER_SOURCE.indexOf("if (row.provider_job_id) {"),
      WORKER_SOURCE.indexOf("const reservation = "),
    );
    const guardInResume = resumeBranch.indexOf("assertTeamAllowsMediaModel");
    const elseBoundary = resumeBranch.indexOf("} else {");
    expect(elseBoundary).toBeGreaterThan(-1);
    // The only occurrence inside this slice must come after the `else`.
    expect(guardInResume === -1 || guardInResume > elseBoundary).toBe(true);
  });

  test("the sandbox broker checks the ceiling for image and video creation", () => {
    expect(BROKER_SOURCE).toContain("loadTeamMediaPolicy");
    expect(BROKER_SOURCE).toContain("isMediaModelAllowedForTeam");
    // A read failure must deny, never fall through to permissive: a database
    // blip may not become a bypass of a spend control.
    expect(BROKER_SOURCE).toContain('unavailable("image admission team policy unavailable")');
  });

  test("the Video Studio enqueue fails fast so a person is refused at click time", () => {
    expect(ENQUEUE_SOURCE).toContain("resolveMediaModelDenial");
    expect(ENQUEUE_SOURCE).toContain("teamMediaRefusalMessage");
    // It reads the team through the project it already selected, rather than
    // trusting a caller-supplied team.
    expect(ENQUEUE_SOURCE).toContain("team_id FROM video_projects");
  });
});

describe("the policy answers the same at every door", () => {
  const cases: ReadonlyArray<{ kind: MediaModelKind; model: string }> = [
    { kind: "image", model: IMAGE_MODEL },
    { kind: "video", model: VIDEO_MODEL },
  ];

  for (const { kind, model } of cases) {
    test(`${kind}: an unconfigured allowlist permits the model`, () => {
      expect(isMediaModelAllowedForTeam(null, model)).toBe(true);
      expect(() => assertMediaModelAllowedForTeam(kind, null, model)).not.toThrow();
    });

    test(`${kind}: a configured allowlist refuses a model it does not name`, () => {
      expect(isMediaModelAllowedForTeam([model], "some/other-model")).toBe(false);
      expect(() => assertMediaModelAllowedForTeam(kind, [model], "some/other-model")).toThrow(ValidationError);
    });

    test(`${kind}: an omitted model is refused rather than slipping past unnamed`, () => {
      // The worker resolves its default before calling this, so an undefined
      // model reaching the policy means something failed to resolve — admitting
      // it would be the bypass the whole control exists to close.
      expect(isMediaModelAllowedForTeam([model], undefined)).toBe(false);
    });
  }

  test("a refusal names the permitted models, because only `message` reaches the browser", () => {
    try {
      assertMediaModelAllowedForTeam("video", [VIDEO_MODEL], "forbidden/model");
      throw new Error("expected a refusal");
    } catch (err) {
      expect(err).toBeInstanceOf(ValidationError);
      expect((err as ValidationError).message).toContain(VIDEO_MODEL);
    }
  });

  test("the team reason outranks the project's when both forbid the model", () => {
    // Telling a person "excluded in this project" would send them to edit a
    // project setting that cannot unblock them.
    expect(
      resolveMediaModelDenial({
        allowlist: ["other/model"],
        model: VIDEO_MODEL,
        projectExclusions: [VIDEO_MODEL],
      }),
    ).toBe("team");
  });

  test("a project may narrow the team ceiling but never widen it", () => {
    expect(resolveMediaModelDenial({ allowlist: null, model: VIDEO_MODEL, projectExclusions: [VIDEO_MODEL] })).toBe(
      "project",
    );
    expect(resolveMediaModelDenial({ allowlist: [VIDEO_MODEL], model: VIDEO_MODEL, projectExclusions: [] })).toBeNull();
  });
});
