import { describe, expect, test } from "bun:test";
import {
  buildSyntheticChatSequence,
  planLegacyArtifactImportChainFromFiles,
  planLegacyArtifactImportFromFiles,
} from "../legacy-backfill.ts";

describe("planLegacyArtifactImportFromFiles", () => {
  test("maps single-page, multi-page, flat page, and presentation artifacts into v2 legacy/current layout", () => {
    const plan = planLegacyArtifactImportFromFiles("run-1", [
      "ui_design/index.html",
      "ui_design/assets/app.css",
      "ui_design/about.html",
      "ui_design_p_pricing/index.html",
      "ui_design_p_pricing/images/hero.png",
      "revision_edit_p_about/index.html",
      "ui_design_presentations_p_slide_01/index.html",
      "ui_design_presentations_p_slide_01/slide.json",
    ]);

    expect(plan.files).toEqual([
      { sourceRelPath: "ui_design/index.html", destRelPath: "index.html" },
      { sourceRelPath: "ui_design/assets/app.css", destRelPath: "assets/app.css" },
      { sourceRelPath: "ui_design/about.html", destRelPath: "pages/about.html" },
      { sourceRelPath: "ui_design_p_pricing/index.html", destRelPath: "pages/pricing/index.html" },
      { sourceRelPath: "ui_design_p_pricing/images/hero.png", destRelPath: "pages/pricing/images/hero.png" },
      { sourceRelPath: "revision_edit_p_about/index.html", destRelPath: "pages/about/index.html" },
      { sourceRelPath: "ui_design_presentations_p_slide_01/index.html", destRelPath: "slides/slide-01/index.html" },
      { sourceRelPath: "ui_design_presentations_p_slide_01/slide.json", destRelPath: "slides/slide-01/slide.json" },
    ]);
    expect(plan.previews).toEqual([
      {
        path: "legacy/current/index.html",
        kind: "single",
        label: "Imported preview",
        group: "legacy",
        source: "legacy_import",
      },
      {
        path: "legacy/current/pages/about.html",
        kind: "page",
        label: "about",
        group: "legacy",
        pageSlug: "about",
        source: "legacy_import",
      },
      {
        path: "legacy/current/pages/pricing/index.html",
        kind: "page",
        label: "pricing",
        group: "legacy",
        pageSlug: "pricing",
        source: "legacy_import",
      },
      {
        path: "legacy/current/pages/about/index.html",
        kind: "page",
        label: "about",
        group: "legacy",
        pageSlug: "about",
        source: "legacy_import",
      },
      {
        path: "legacy/current/slides/slide-01/index.html",
        kind: "slide",
        label: "slide-01",
        group: "legacy",
        slideIndex: 1,
        source: "legacy_import",
      },
    ]);
  });

  test("ignores nested deploy snapshots created by the MCP deploy tool", () => {
    // The MCP `deploy` server materializes the rendered page under
    // `<phase>/artifacts/deploys/deploy-<id>/index.html`. It's the same bytes
    // as `<phase>/index.html`, just snapshotted for the public deploy URL.
    // Pre-fix the snapshot showed up as `kind: "html"` and, being inserted
    // first by alphabetical file order, became the preferredPath instead of
    // the proper `legacy/current/index.html`.
    const plan = planLegacyArtifactImportFromFiles("run-with-deploys", [
      "ui_design/artifacts/deploys/deploy-abc123/index.html",
      "ui_design/artifacts/deploys/deploy-abc123/assets/app.css",
      "ui_design/index.html",
      "ui_design/images/hero.png",
    ]);

    expect(plan.files).toEqual([
      { sourceRelPath: "ui_design/index.html", destRelPath: "index.html" },
      { sourceRelPath: "ui_design/images/hero.png", destRelPath: "images/hero.png" },
    ]);
    expect(plan.previews.map((p) => p.path)).toEqual(["legacy/current/index.html"]);
  });

  test("ignores tool-data phases (reference clones, research scrapes, copywriting JSON)", () => {
    // The researcher captures competitor sites as HTML under reference/ and
    // research/. Pre-fix these were mapped to pages/ and the alphabetically-
    // first one (www.example-a.com-clone.html) became the preferred preview
    // for the whole task — hiding the real ui_design/index.html. Only proper
    // artifact phases should produce previews / copied files.
    const plan = planLegacyArtifactImportFromFiles("run-research-noise", [
      "reference/www.example-a.com-clone.html",
      "reference/www.example-a.com-reference.html",
      "reference/www.example-b.com-clone.html",
      "research/notes.json",
      "copywriting/copy.json",
      "ux_design/spec.json",
      "ui_design/index.html",
      "ui_design/images/hero.png",
    ]);

    expect(plan.files).toEqual([
      { sourceRelPath: "ui_design/index.html", destRelPath: "index.html" },
      { sourceRelPath: "ui_design/images/hero.png", destRelPath: "images/hero.png" },
    ]);
    expect(plan.previews.map((p) => p.path)).toEqual(["legacy/current/index.html"]);
  });

  test("returns no preview for failed or partial legacy runs without html artifacts", () => {
    const plan = planLegacyArtifactImportFromFiles("failed-run", ["ui_design/assets/app.css"]);

    expect(plan.files).toEqual([{ sourceRelPath: "ui_design/assets/app.css", destRelPath: "assets/app.css" }]);
    expect(plan.previews).toEqual([]);
  });

  test("plans revision chains with child changes and parent fallback for untouched artifacts", () => {
    const plan = planLegacyArtifactImportChainFromFiles([
      {
        runId: "parent-run",
        files: ["ui_design/index.html", "ui_design_p_about/index.html", "ui_design_p_pricing/index.html"],
      },
      {
        runId: "revision-run",
        files: ["revision_edit_p_about/index.html"],
      },
    ]);

    expect(plan.files).toEqual([
      { runId: "parent-run", sourceRelPath: "ui_design/index.html", destRelPath: "index.html" },
      {
        runId: "revision-run",
        sourceRelPath: "revision_edit_p_about/index.html",
        destRelPath: "pages/about/index.html",
      },
      { runId: "parent-run", sourceRelPath: "ui_design_p_pricing/index.html", destRelPath: "pages/pricing/index.html" },
    ]);
    expect(plan.previews.map((preview) => preview.path)).toEqual([
      "legacy/current/index.html",
      "legacy/current/pages/about/index.html",
      "legacy/current/pages/pricing/index.html",
    ]);
  });
});

describe("buildSyntheticChatSequence", () => {
  const RUN_PARENT = "00000000-0000-0000-0000-000000000001";
  const RUN_R1 = "00000000-0000-0000-0000-000000000002";
  const RUN_R2 = "00000000-0000-0000-0000-000000000003";

  function makeRun(id: string, parent: string | null, feedback: string | null, startedAt = "2026-04-17T12:00:00Z") {
    return {
      id,
      task_id: "task-1",
      status: "completed" as const,
      parent_run_id: parent,
      payload: {},
      revision_feedback: feedback,
      created_at: new Date(startedAt),
      started_at: new Date(startedAt),
      ended_at: new Date(startedAt),
    };
  }

  function makeStep(runId: string, phase: string) {
    return { run_id: runId, phase, status: "completed" as const, started_at: null, ended_at: null };
  }

  test("brief + per-revision user/assistant pairs + closing note", () => {
    const runs = [
      makeRun(RUN_PARENT, null, null, "2026-04-17T12:00:00Z"),
      makeRun(RUN_R1, RUN_PARENT, "ITERATION 2: make CTAs bolder", "2026-04-17T13:00:00Z"),
      makeRun(RUN_R2, RUN_R1, "ITERATION 3: tighten copy", "2026-04-17T14:00:00Z"),
    ];
    const steps = [
      makeStep(RUN_PARENT, "research"),
      makeStep(RUN_PARENT, "ui_design"),
      makeStep(RUN_R1, "revision_edit"),
      makeStep(RUN_R2, "revision_edit"),
    ];

    const seq = buildSyntheticChatSequence("Build a landing page for ClinFlow AI.", runs, steps);

    expect(seq).toEqual([
      { role: "user", text: "Build a landing page for ClinFlow AI." },
      { role: "assistant", text: "Generation completed. Phases: research, ui_design." },
      { role: "user", text: "ITERATION 2: make CTAs bolder" },
      { role: "assistant", text: "Revision completed. Phases: revision_edit." },
      { role: "user", text: "ITERATION 3: tighten copy" },
      { role: "assistant", text: "Revision completed. Phases: revision_edit." },
      {
        role: "assistant",
        text: "Imported files, preview metadata, and checkpoint are available in this v2 workspace.",
      },
    ]);
  });

  test("single-run task with no revisions emits brief + summary + closing note", () => {
    const runs = [makeRun(RUN_PARENT, null, null)];
    const steps = [makeStep(RUN_PARENT, "ui_design"), makeStep(RUN_PARENT, "quality_review")];

    const seq = buildSyntheticChatSequence("Build something.", runs, steps);

    expect(seq).toEqual([
      { role: "user", text: "Build something." },
      { role: "assistant", text: "Generation completed. Phases: ui_design, quality_review." },
      {
        role: "assistant",
        text: "Imported files, preview metadata, and checkpoint are available in this v2 workspace.",
      },
    ]);
  });

  test("falls back to a placeholder when no brief is available", () => {
    const runs = [makeRun(RUN_PARENT, null, null)];
    const seq = buildSyntheticChatSequence("", runs, []);
    expect(seq[0]).toEqual({ role: "user", text: "Imported legacy generation" });
  });

  test("orders runs by start time, regardless of input order", () => {
    const seq = buildSyntheticChatSequence(
      "Brief",
      [
        makeRun(RUN_R1, RUN_PARENT, "Make it shinier", "2026-04-17T13:00:00Z"),
        makeRun(RUN_PARENT, null, null, "2026-04-17T12:00:00Z"),
      ],
      [makeStep(RUN_PARENT, "ui_design")],
    );

    expect(seq.map((m) => m.role)).toEqual(["user", "assistant", "user", "assistant", "assistant"]);
    expect(seq[2]).toEqual({ role: "user", text: "Make it shinier" });
  });
});
