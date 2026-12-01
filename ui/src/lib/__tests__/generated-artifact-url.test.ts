import { describe, expect, test } from "bun:test";
import type { ProjectFile } from "../../api/files";
import {
  resolveGeneratedArtifactFullPreviewPath,
  resolveGeneratedArtifactFullPreviewTarget,
  resolveGeneratedArtifactPreviewUrl,
} from "../generated-artifact-url";

function file(overrides: Partial<ProjectFile> = {}): ProjectFile {
  return {
    id: "file-1",
    projectId: "project-1",
    parentFolderId: null,
    kind: "generated_artifact",
    name: "Generation.html",
    mimeType: "text/html",
    sizeBytes: 10,
    storagePath: null,
    externalUrl: null,
    purpose: null,
    labels: [],
    metadata: {},
    uploadStatus: "active",
    currentVersionId: null,
    sourceRunId: "run-1",
    sourceTaskId: "task-1",
    uploadedBy: null,
    uploadedByName: null,
    uploadedByEmail: null,
    createdAt: "2026-04-25T00:00:00.000Z",
    updatedAt: "2026-04-25T00:00:00.000Z",
    deletedAt: null,
    ...overrides,
  };
}

describe("resolveGeneratedArtifactPreviewUrl", () => {
  test("uses validated V2 workspace provenance so Files can resolve generated sibling assets", () => {
    expect(
      resolveGeneratedArtifactPreviewUrl(
        file({
          sourceRunId: null,
          sourceTaskId: null,
          metadata: {
            taskId: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
            sessionId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
            sourcePath: "pages/launch/index.html",
          },
        }),
      ),
    ).toBe("/api/agent/sessions/aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa/files/pages/launch/index.html");
  });

  test("prefers current workspace provenance over legacy run storage", () => {
    expect(
      resolveGeneratedArtifactPreviewUrl(
        file({
          metadata: {
            taskId: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
            sessionId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
            sourcePath: "pages/current.html",
          },
        }),
      ),
    ).toBe("/api/agent/sessions/aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa/files/pages/current.html");
  });

  test("uses the artifact route for generated files so relative assets resolve", () => {
    expect(resolveGeneratedArtifactPreviewUrl(file())).toBe("/api/artifacts/run-1/ui_design/index.html");
  });

  test("preserves legacy phase embedded in generated storage_path", () => {
    expect(
      resolveGeneratedArtifactPreviewUrl(
        file({ storagePath: "aaaaaaaa-0000-0000-0000-000000000001/ui_design_v2/index.html" }),
      ),
    ).toBe("/api/artifacts/run-1/ui_design_v2/index.html");
  });

  test("metadata phase wins when present", () => {
    expect(resolveGeneratedArtifactPreviewUrl(file({ metadata: { artifactPhase: "polish" } }))).toBe(
      "/api/artifacts/run-1/polish/index.html",
    );
  });

  test("returns null for non-generated or unlinked files", () => {
    expect(resolveGeneratedArtifactPreviewUrl(file({ kind: "file" }))).toBeNull();
    expect(resolveGeneratedArtifactPreviewUrl(file({ sourceRunId: null }))).toBeNull();
  });
});

describe("resolveGeneratedArtifactFullPreviewPath", () => {
  test("uses the workspace source path for current storage-backed generated files", () => {
    expect(
      resolveGeneratedArtifactFullPreviewPath(
        file({
          name: "Renamed presentation",
          storagePath: "teams/team-1/projects/project-1/files/file-1/v1.html",
          metadata: { sourcePath: "slides/slide-03.html" },
        }),
      ),
    ).toBe("slides/slide-03.html");
  });

  test("resolves a legacy html path only when storage provenance matches the source run", () => {
    expect(
      resolveGeneratedArtifactFullPreviewPath(
        file({
          name: "Dream AI App Generated Artifact",
          mimeType: null,
          storagePath: "run-1/ui_design/index.html",
        }),
      ),
    ).toBe("index.html");
  });

  test("preserves nested html paths after the generated run and phase prefix", () => {
    expect(
      resolveGeneratedArtifactFullPreviewPath(
        file({
          name: "Generated artifact",
          mimeType: null,
          storagePath: "run-1/ui_design/pages/about.html",
        }),
      ),
    ).toBe("pages/about.html");
  });

  test("supports Markdown, media, PDF, JSON, and code workspace paths", () => {
    for (const path of [
      "docs/brief.md",
      "images/hero.png",
      "video/demo.mp4",
      "exports/report.pdf",
      "data/metrics.json",
      "src/example.ts",
    ]) {
      expect(resolveGeneratedArtifactFullPreviewPath(file({ metadata: { sourcePath: path } }))).toBe(path);
    }
  });

  test("rejects incomplete or mismatched provenance", () => {
    expect(resolveGeneratedArtifactFullPreviewPath(file({ sourceTaskId: null }))).toBeNull();
    expect(resolveGeneratedArtifactFullPreviewPath(file({ sourceRunId: null }))).toBeNull();
    expect(
      resolveGeneratedArtifactFullPreviewPath(
        file({ name: "index.html", storagePath: "different-run/ui_design/index.html" }),
      ),
    ).toBeNull();
    expect(resolveGeneratedArtifactFullPreviewPath(file({ name: "index.html", storagePath: null }))).toBeNull();
    expect(resolveGeneratedArtifactFullPreviewPath(file({ kind: "file", name: "index.html" }))).toBeNull();
  });

  test("rejects unsafe and unsupported workspace paths", () => {
    for (const path of [
      "/absolute/index.html",
      "../outside.html",
      "pages/../outside.html",
      "pages\\index.html",
      "pages//index.html",
      "pages/index.html?token=secret",
      "pages/index.html#fragment",
      "pages/%2Findex.html",
      "pages/%5cindex.html",
      "pages/%2e%2e/index.html",
      "downloads/archive.zip",
    ]) {
      expect(resolveGeneratedArtifactFullPreviewPath(file({ metadata: { sourcePath: path } }))).toBeNull();
    }
  });
});

describe("resolveGeneratedArtifactFullPreviewTarget", () => {
  test("binds current V2 metadata provenance without requiring legacy run linkage", () => {
    expect(
      resolveGeneratedArtifactFullPreviewTarget(
        file({
          sourceRunId: null,
          sourceTaskId: null,
          metadata: {
            taskId: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
            sessionId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
            sourcePath: "slides/slide-03.html",
          },
        }),
      ),
    ).toEqual({
      taskId: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
      sessionId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
      filePath: "slides/slide-03.html",
    });
  });

  test("does not combine stale legacy task linkage with newer V2 metadata", () => {
    expect(
      resolveGeneratedArtifactFullPreviewTarget(
        file({
          sourceRunId: "stale-run",
          sourceTaskId: "stale-task",
          metadata: {
            taskId: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
            sessionId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
            sourcePath: "pages/current.html",
          },
        }),
      ),
    ).toEqual({
      taskId: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
      sessionId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
      filePath: "pages/current.html",
    });
  });

  test("uses run-derived task and storage provenance only as a legacy fallback", () => {
    expect(
      resolveGeneratedArtifactFullPreviewTarget(
        file({
          storagePath: "run-1/ui_design/pages/legacy.html",
          metadata: {
            sessionId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
          },
        }),
      ),
    ).toEqual({
      taskId: "task-1",
      sessionId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
      filePath: "pages/legacy.html",
    });
  });

  test("rejects handoff without valid producing-session provenance", () => {
    expect(resolveGeneratedArtifactFullPreviewTarget(file({ metadata: { sourcePath: "index.html" } }))).toBeNull();
    expect(
      resolveGeneratedArtifactFullPreviewTarget(
        file({ metadata: { sessionId: "not-a-session", sourcePath: "index.html" } }),
      ),
    ).toBeNull();
  });
});
