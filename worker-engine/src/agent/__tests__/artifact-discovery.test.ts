import { describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { ArtifactManifestRejection } from "../artifact-discovery.ts";
import {
  ARTIFACT_BUNDLE_ROOT_FIELD,
  discoverArtifacts,
  discoverArtifactsFromFiles,
  discoverArtifactsWithContext,
  inspectArtifactBundleBoundary,
  relativePathWithinBundle,
  withArtifactDownloadUrls,
} from "../artifact-discovery.ts";
import { resolveChatContextRoot } from "../chat-context.ts";
import { publishTestChatContext } from "./chat-context-fixture.ts";

function file(path: string, size = 1, mimeType = path.endsWith(".html") ? "text/html" : "application/octet-stream") {
  return { path, size, mimeType, mtimeMs: 1 };
}

describe("relativePathWithinBundle", () => {
  test("strips only the nested manifest's own bundle prefix", () => {
    expect(relativePathWithinBundle("decks/a/slides/slide-01/index.html", "decks/a")).toBe(
      "slides/slide-01/index.html",
    );
    expect(relativePathWithinBundle("slides/slide-01/index.html", "decks/a")).toBe("slides/slide-01/index.html");
    expect(relativePathWithinBundle("decks/a/slides/slide-01/index.html", "")).toBe(
      "decks/a/slides/slide-01/index.html",
    );
    expect(relativePathWithinBundle("decks/b/x.html", "decks/a")).toBe("decks/b/x.html");
    expect(relativePathWithinBundle("decks/ab/x.html", "decks/a")).toBe("decks/ab/x.html");
  });
});

describe("discoverArtifactsFromFiles", () => {
  test("pins the bundle root wire field", () => {
    expect(ARTIFACT_BUNDLE_ROOT_FIELD).toBe("bundleRoot");
  });

  test("uses somic artifact hints before heuristic files", () => {
    const result = discoverArtifactsFromFiles(
      [file("pages/about/index.html"), file("slides/slide-01/index.html"), file("index.html")],
      [{ path: "pages/about/index.html", kind: "page", label: "About", source: "v2" }],
    );
    expect(result.preferredPath).toBe("pages/about/index.html");
    expect(result.previews.map((p) => p.path)).toEqual([
      "pages/about/index.html",
      "index.html",
      "slides/slide-01/index.html",
    ]);
    expect(result.previews[0]).toMatchObject({ kind: "page", label: "About", pageSlug: "about", source: "v2" });
  });

  test("prefers an authored nested index over browser reference clones", () => {
    const result = discoverArtifactsFromFiles([
      file("artifacts/example.com-clone.html"),
      file("artifacts/example.com-reference.html"),
      file("artifacts/index.html"),
      file(".studio/refs/imports/source/index.html"),
      file(".studio/refs/references/source/index.html"),
    ]);

    expect(result.preferredPath).toBe("artifacts/index.html");
    expect(result.previews.map((preview) => preview.path)).toEqual([
      "artifacts/index.html",
      "artifacts/example.com-clone.html",
      "artifacts/example.com-reference.html",
    ]);
    expect(result.items.some((item) => item.path.startsWith(".studio/"))).toBe(false);
  });

  test("discovers flat pages, slides, and imported legacy preview paths", () => {
    const result = discoverArtifactsFromFiles(
      [
        file("pages/about.html"),
        file("slides/slide-01/index.html"),
        file("legacy/current/index.html"),
        file("legacy/current/pages/pricing.html"),
      ],
      [],
    );
    expect(result.previews).toEqual([
      {
        path: "pages/about.html",
        bundleRoot: "",
        kind: "page",
        label: "about",
        pageSlug: "about",
        source: "v2",
      },
      {
        path: "slides/slide-01/index.html",
        bundleRoot: "",
        kind: "slide",
        label: "slide-01",
        group: "slides",
        slideIndex: 1,
        source: "v2",
      },
      {
        path: "legacy/current/index.html",
        bundleRoot: "",
        kind: "single",
        label: "Imported preview",
        group: "legacy",
        source: "legacy_import",
      },
      {
        path: "legacy/current/pages/pricing.html",
        bundleRoot: "",
        kind: "page",
        label: "pricing",
        group: "legacy",
        pageSlug: "pricing",
        source: "legacy_import",
      },
    ]);
  });

  test("canonical slide paths override a generic html manifest kind", () => {
    // Production regression 2026-07-22: generated manifests used kind=html for
    // canonical slide paths. Trusting the generic hint hid the filmstrip even
    // though all slide files existed and direct-file preview links worked.
    const result = discoverArtifactsFromFiles(
      [file("slides/slide-01/index.html"), file("slides/slide-02/index.html")],
      {
        preferredPath: "slides/slide-01/index.html",
        previews: [
          { path: "slides/slide-01/index.html", kind: "html", label: "01 - Cover" },
          { path: "slides/slide-02/index.html", kind: "html", label: "02 - Outcomes" },
        ],
      },
    );

    expect(result.previews).toEqual([
      {
        path: "slides/slide-01/index.html",
        bundleRoot: "",
        kind: "slide",
        label: "01 - Cover",
        group: "slides",
        slideIndex: 1,
        source: "v2",
      },
      {
        path: "slides/slide-02/index.html",
        bundleRoot: "",
        kind: "slide",
        label: "02 - Outcomes",
        group: "slides",
        slideIndex: 2,
        source: "v2",
      },
    ]);
    expect(result.preferredItem).toMatchObject({
      path: "slides/slide-01/index.html",
      previewKind: "slide",
      slideIndex: 1,
    });
  });

  test("ignores legacy/runs/<id>/ HTML archives (full per-run snapshots, not previews)", () => {
    // The legacy backfill mirrors every pre-v2 run into `legacy/runs/<runId>/`
    // for AI-context reference. Those mirrors include reference clones,
    // researcher scrapes, ux specs, and per-revision intermediate HTML. None
    // of them belong in the preview gallery — only `legacy/current/` is the
    // canonical material the user should see.
    const result = discoverArtifactsFromFiles(
      [
        file("legacy/current/index.html"),
        file("legacy/runs/run-1/ui_design/index.html"),
        file("legacy/runs/run-1/reference/www.competitor.com-clone.html"),
        file("legacy/runs/run-2/revision_edit/index.html"),
      ],
      [{ path: "legacy/current/index.html", kind: "single", label: "Imported preview", source: "legacy_import" }],
    );

    expect(result.previews.map((p) => p.path)).toEqual(["legacy/current/index.html"]);
    expect(result.preferredPath).toBe("legacy/current/index.html");
  });

  test("hides internal deploy_preview artifacts when canonical slides exist", () => {
    const result = discoverArtifactsFromFiles(
      [
        file("slides/slide-01/index.html"),
        file("slides/slide-02/index.html"),
        file("artifacts/deploys/deploy-abc/slide-01.html"),
        file("artifacts/deploys/deploy-def/slide-02.html"),
      ],
      [],
    );
    expect(result.previews.map((p) => p.path)).toEqual(["slides/slide-01/index.html", "slides/slide-02/index.html"]);
  });

  test("hides internal seed HTML while ordinary references remain previewable", () => {
    const result = discoverArtifactsFromFiles(
      [
        file("slides/slide-01/index.html"),
        file("slides/slide-02/index.html"),
        file(".studio/refs/references/www.cerebras.ai-clone.html"),
        file(".studio/refs/project-files/brand-guide.html"),
        file("references/site.html"),
      ],
      [],
    );
    expect(result.previews.map((p) => p.path)).toEqual([
      "slides/slide-01/index.html",
      "slides/slide-02/index.html",
      "references/site.html",
    ]);
  });

  test("returns an empty preview set when no previewable artifact exists", () => {
    expect(discoverArtifactsFromFiles([{ path: "brief.md", size: 1, mimeType: "text/markdown", mtimeMs: 1 }])).toEqual({
      previews: [],
      downloads: [],
      items: [],
      preferredPath: null,
      preferredDownloadPath: null,
      preferredItem: null,
      manifestPreferredPath: null,
    });
  });

  test("does not silently fall back when the manifest preferred target is missing", () => {
    const result = discoverArtifactsFromFiles([file("index.html")], {
      preferredPath: "missing.html",
      previews: [{ path: "missing.html", kind: "single" }],
    });

    expect(result.manifestPreferredPath).toBe("missing.html");
    expect(result.preferredPath).toBeNull();
    expect(result.preferredDownloadPath).toBeNull();
    expect(result.preferredItem).toBeNull();
    expect(result.previews.map((p) => p.path)).toEqual(["index.html"]);
  });

  test("does not expose zero-byte HTML as a preview artifact", () => {
    const result = discoverArtifactsFromFiles([file("index.html", 0)]);

    expect(result.previews).toEqual([]);
    expect(result.items).toEqual([]);
    expect(result.preferredPath).toBeNull();
  });

  test("does not expose zero-byte named markdown deliverables as downloads", () => {
    const result = discoverArtifactsFromFiles([file("report.md", 0, "text/markdown")], {
      preferredPath: "report.md",
      downloads: [{ path: "report.md", label: "Report" }],
    });

    expect(result.manifestPreferredPath).toBe("report.md");
    expect(result.downloads).toEqual([]);
    expect(result.items).toEqual([]);
    expect(result.preferredDownloadPath).toBeNull();
  });

  test("discovers ZIP files as downloadable artifacts without adding them to previews", () => {
    const result = discoverArtifactsFromFiles([file("final-deliverable.zip", 42, "application/zip")]);

    expect(result.previews).toEqual([]);
    expect(result.downloads).toEqual([
      {
        path: "final-deliverable.zip",
        bundleRoot: "",
        label: "final-deliverable.zip",
        mimeType: "application/zip",
        size: 42,
        source: "v2",
      },
    ]);
    expect(result.items).toEqual([
      {
        type: "download",
        path: "final-deliverable.zip",
        bundleRoot: "",
        label: "final-deliverable.zip",
        mimeType: "application/zip",
        size: 42,
        source: "v2",
      },
    ]);
  });

  test("selects a manifest preferred download without promoting it to previews", () => {
    const result = discoverArtifactsFromFiles([file("brand-kit.zip", 99, "application/zip")], {
      preferredPath: "brand-kit.zip",
      downloads: [{ path: "brand-kit.zip", label: "Brand kit" }],
    });

    expect(result.preferredPath).toBeNull();
    expect(result.preferredDownloadPath).toBe("brand-kit.zip");
    expect(result.preferredItem).toMatchObject({
      type: "download",
      path: "brand-kit.zip",
      label: "Brand kit",
      mimeType: "application/zip",
      size: 99,
    });
  });

  test("keeps successful root HTML preview paths and ordering while adding items", () => {
    const result = discoverArtifactsFromFiles([file("index.html", 12)]);

    expect(result.previews).toEqual([
      {
        path: "index.html",
        bundleRoot: "",
        kind: "single",
        label: "index",
        source: "v2",
      },
    ]);
    expect(result.preferredPath).toBe("index.html");
    expect(result.preferredDownloadPath).toBeNull();
    expect(result.preferredItem).toMatchObject({
      type: "preview",
      path: "index.html",
      previewKind: "single",
      label: "index",
      mimeType: "text/html",
      size: 12,
      source: "v2",
    });
  });

  test("can attach session-scoped download URLs to downloadable items", () => {
    const result = withArtifactDownloadUrls(
      discoverArtifactsFromFiles([file("deliverables/final report.zip", 12, "application/zip")]),
      "00000000-0000-4000-8000-0000000000aa",
    );

    expect(result.downloads[0]?.downloadUrl).toBe(
      "/agent/sessions/00000000-0000-4000-8000-0000000000aa/files/deliverables/final%20report.zip/download",
    );
    expect(result.items[0]).toMatchObject({
      type: "download",
      downloadUrl:
        "/agent/sessions/00000000-0000-4000-8000-0000000000aa/files/deliverables/final%20report.zip/download",
    });
  });
});

describe("chat-scoped artifact manifests", () => {
  test("targeted root boundary inspection uses the current chat manifest", async () => {
    const artifactsRoot = await mkdtemp(join(tmpdir(), "artifact-chat-boundary-"));
    const root = join(artifactsRoot, "projects", "10000000-0000-4000-8000-000000000001");
    const chatContextRoot = resolveChatContextRoot(root, "current-chat");
    try {
      await mkdir(root, { recursive: true });
      await publishTestChatContext(root, "current-chat");
      await writeManifest(root, "", {
        previews: [{ path: "slides/slide-01/index.html", kind: "slide" }],
      });
      await writeWorkspaceFile(
        chatContextRoot,
        "somic-artifacts.json",
        JSON.stringify({
          previews: [{ path: "slides/slide-02/index.html", kind: "slide" }],
        }),
      );

      await expect(inspectArtifactBundleBoundary(root, "", { chatContextRoot })).resolves.toEqual({
        declaredSlidePaths: ["slides/slide-02/index.html"],
      });
    } finally {
      await rm(artifactsRoot, { recursive: true, force: true });
    }
  });

  test("prefers the current chat manifest and falls back to legacy root only when scoped metadata is absent", async () => {
    const artifactsRoot = await mkdtemp(join(tmpdir(), "artifact-chat-context-"));
    const root = join(artifactsRoot, "projects", "10000000-0000-4000-8000-000000000001");
    const chatContextRoot = resolveChatContextRoot(root, "second-chat");
    try {
      await mkdir(root, { recursive: true });
      await publishTestChatContext(root, "second-chat");
      await writeWorkspaceFile(root, "index.html", "<html>root</html>");
      await writeWorkspaceFile(root, "pages/second.html", "<html>second</html>");
      await writeManifest(root, "", { preferredPath: "index.html", previews: [{ path: "index.html", kind: "html" }] });

      const legacy = await discoverArtifacts(root, { chatContextRoot });
      expect(legacy.preferredPath).toBe("index.html");

      await writeWorkspaceFile(
        chatContextRoot,
        "somic-artifacts.json",
        JSON.stringify({
          preferredPath: "pages/second.html",
          previews: [{ path: "pages/second.html", kind: "html" }],
        }),
      );
      const scoped = await discoverArtifacts(root, { chatContextRoot });
      expect(scoped.preferredPath).toBe("pages/second.html");

      await writeWorkspaceFile(chatContextRoot, "somic-artifacts.json", "{not-json");
      const malformedScoped = await discoverArtifacts(root, { chatContextRoot });
      expect(malformedScoped.preferredPath).not.toBe("index.html");
    } finally {
      await rm(artifactsRoot, { recursive: true, force: true });
    }
  });

  test("does not follow a planted scoped manifest leaf symlink into another chat", async () => {
    const artifactsRoot = await mkdtemp(join(tmpdir(), "artifact-chat-leaf-symlink-"));
    const root = join(artifactsRoot, "projects", "10000000-0000-4000-8000-000000000001");
    const chatContextRoot = resolveChatContextRoot(root, "current-chat");
    const siblingContextRoot = resolveChatContextRoot(root, "sibling-chat");
    try {
      await mkdir(root, { recursive: true });
      await mkdir(chatContextRoot, { recursive: true, mode: 0o700 });
      await mkdir(siblingContextRoot, { recursive: true, mode: 0o700 });
      await writeManifest(root, "", { preferredPath: "index.html", previews: [{ path: "index.html", kind: "html" }] });
      await writeWorkspaceFile(root, "index.html", "<html>root</html>");
      await writeWorkspaceFile(
        siblingContextRoot,
        "somic-artifacts.json",
        JSON.stringify({ preferredPath: "outside-only.html", previews: [] }),
      );
      await symlink(join(siblingContextRoot, "somic-artifacts.json"), join(chatContextRoot, "somic-artifacts.json"));

      const result = await discoverArtifacts(root, { chatContextRoot });

      expect(result.manifestPreferredPath).toBeNull();
      expect(result.preferredPath).not.toBe("index.html");
    } finally {
      await rm(artifactsRoot, { recursive: true, force: true });
    }
  });

  test("does not follow a planted scoped context-root symlink into another chat", async () => {
    const artifactsRoot = await mkdtemp(join(tmpdir(), "artifact-chat-root-symlink-"));
    const root = join(artifactsRoot, "projects", "10000000-0000-4000-8000-000000000001");
    const chatContextRoot = resolveChatContextRoot(root, "current-chat");
    const siblingContextRoot = resolveChatContextRoot(root, "sibling-chat");
    try {
      await mkdir(root, { recursive: true });
      await mkdir(siblingContextRoot, { recursive: true, mode: 0o700 });
      await writeManifest(root, "", { preferredPath: "index.html", previews: [{ path: "index.html", kind: "html" }] });
      await writeWorkspaceFile(root, "index.html", "<html>root</html>");
      await writeWorkspaceFile(
        siblingContextRoot,
        "somic-artifacts.json",
        JSON.stringify({ preferredPath: "outside-only.html", previews: [] }),
      );
      await symlink(siblingContextRoot, chatContextRoot);

      const result = await discoverArtifacts(root, { chatContextRoot });

      expect(result.manifestPreferredPath).toBeNull();
      expect(result.preferredPath).not.toBe("index.html");
    } finally {
      await rm(artifactsRoot, { recursive: true, force: true });
    }
  });
});

describe("discoverArtifacts bundle manifests", () => {
  test("inspects one bundle boundary without walking the workspace", async () => {
    const root = await mkdtemp(join(tmpdir(), "artifact-targeted-boundary-"));
    try {
      await writeManifest(root, "decks/q3", {
        previews: [
          { path: "slides/slide-01/index.html", kind: "slide" },
          { path: "pages/about/index.html", kind: "page" },
        ],
      });
      await writeWorkspaceFile(root, "decks/q4/somic-artifacts.json", JSON.stringify({ previews: [{}] }));

      await expect(inspectArtifactBundleBoundary(root, "decks/q3")).resolves.toEqual({
        declaredSlidePaths: ["slides/slide-01/index.html"],
      });
      await expect(inspectArtifactBundleBoundary(root, "decks/q4")).resolves.toEqual({
        declaredSlidePaths: null,
      });
      await expect(inspectArtifactBundleBoundary(root, "decks/missing")).resolves.toBeNull();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("a Drive project's bundle boundary reads its manifest from the given tree, not the host folder", async () => {
    const root = await mkdtemp(join(tmpdir(), "artifact-boundary-tree-"));
    try {
      // The frozen host copy declares a different slide list.
      await writeManifest(root, "decks/q3", { previews: [{ path: "slides/slide-09/index.html", kind: "slide" }] });
      const tree = {
        list: async () => [],
        readText: async (path: string) => {
          if (path !== "decks/q3/somic-artifacts.json") throw new Error("absent");
          return JSON.stringify({ previews: [{ path: "slides/slide-01/index.html", kind: "slide" }] });
        },
      };
      await expect(inspectArtifactBundleBoundary(root, "decks/q3", { tree })).resolves.toEqual({
        declaredSlidePaths: ["slides/slide-01/index.html"],
      });
      await expect(inspectArtifactBundleBoundary(root, "decks/missing", { tree })).resolves.toBeNull();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("treats symlinked and oversized targeted bundle manifests as untrusted", async () => {
    const root = await mkdtemp(join(tmpdir(), "artifact-targeted-boundary-untrusted-"));
    const outside = await mkdtemp(join(tmpdir(), "artifact-targeted-boundary-outside-"));
    try {
      await writeWorkspaceFile(
        outside,
        "somic-artifacts.json",
        JSON.stringify({ previews: [{ path: "slides/slide-99/index.html", kind: "slide" }] }),
      );
      await mkdir(join(root, "decks/leaf"), { recursive: true });
      await symlink(join(outside, "somic-artifacts.json"), join(root, "decks/leaf/somic-artifacts.json"));
      await mkdir(join(root, "decks"), { recursive: true });
      await symlink(outside, join(root, "decks/parent"));
      await writeWorkspaceFile(root, "decks/oversized/somic-artifacts.json", "x".repeat(16 * 1024 * 1024 + 1));

      for (const bundleRoot of ["decks/leaf", "decks/parent", "decks/oversized"]) {
        await expect(inspectArtifactBundleBoundary(root, bundleRoot)).resolves.toEqual({
          declaredSlidePaths: null,
        });
      }
    } finally {
      await rm(root, { recursive: true, force: true });
      await rm(outside, { recursive: true, force: true });
    }
  });
  test("keeps a root manifest equivalent to the legacy scan for the declared preview set", async () => {
    const root = await mkdtemp(join(tmpdir(), "artifact-root-bundle-"));
    try {
      await writeWorkspaceFile(root, "slides/slide-01/index.html", "<html>one</html>");
      await writeWorkspaceFile(root, "slides/slide-02/index.html", "<html>two</html>");

      const legacyScan = await discoverArtifacts(root);
      await writeManifest(root, "", {
        previews: [
          { path: "slides/slide-01/index.html", kind: "slide" },
          { path: "slides/slide-02/index.html", kind: "slide" },
        ],
      });
      const rootBundle = await discoverArtifacts(root);

      expect(rootBundle.previews).toEqual(legacyScan.previews);
      expect(rootBundle.items).toEqual(legacyScan.items);
      expect(rootBundle.previews.every((preview) => preview.bundleRoot === "")).toBe(true);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("discovers two nested bundles without cross-bleed and excludes undeclared stale slides", async () => {
    const root = await mkdtemp(join(tmpdir(), "artifact-nested-bundles-"));
    try {
      await writeWorkspaceFile(root, "decks/alpha/slides/slide-01/index.html", "<html>alpha one</html>");
      await writeWorkspaceFile(root, "decks/alpha/slides/slide-02/index.html", "<html>alpha stale</html>");
      await writeWorkspaceFile(root, "client/bravo/slides/slide-01/index.html", "<html>bravo one</html>");
      await writeWorkspaceFile(root, "client/bravo/slides/slide-02/index.html", "<html>bravo two</html>");
      await writeManifest(root, "decks/alpha", {
        preferredPath: "slides/slide-01/index.html",
        previews: [{ path: "slides/slide-01/index.html", kind: "html", label: "Alpha cover" }],
      });
      await writeManifest(root, "client/bravo", {
        preferredPath: "slides/slide-02/index.html",
        previews: [
          { path: "slides/slide-01/index.html", kind: "slide", label: "Bravo cover" },
          { path: "slides/slide-02/index.html", kind: "slide", label: "Bravo close" },
        ],
      });

      const context = await discoverArtifactsWithContext(root);
      const result = context.result;

      expect(result.previews).toEqual([
        {
          path: "client/bravo/slides/slide-01/index.html",
          kind: "slide",
          label: "Bravo cover",
          group: "slides",
          slideIndex: 1,
          source: "v2",
          bundleRoot: "client/bravo",
        },
        {
          path: "client/bravo/slides/slide-02/index.html",
          kind: "slide",
          label: "Bravo close",
          group: "slides",
          slideIndex: 2,
          source: "v2",
          bundleRoot: "client/bravo",
        },
        {
          path: "decks/alpha/slides/slide-01/index.html",
          kind: "slide",
          label: "Alpha cover",
          group: "slides",
          slideIndex: 1,
          source: "v2",
          bundleRoot: "decks/alpha",
        },
      ]);
      expect(result.previews.map((preview) => preview.path)).not.toContain("decks/alpha/slides/slide-02/index.html");
      expect(result.items.map((item) => item.bundleRoot)).toEqual(["client/bravo", "client/bravo", "decks/alpha"]);
      expect(result.manifestPreferredPath).toBe("client/bravo/slides/slide-02/index.html");
      expect(context.bundleRoots).toEqual(["client/bravo", "decks/alpha"]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("keeps a physical legacy root deck beside a valid nested manifest bundle", async () => {
    const root = await mkdtemp(join(tmpdir(), "artifact-mixed-legacy-root-"));
    try {
      await writeWorkspaceFile(root, "slides/slide-01/index.html", "<html>legacy one</html>");
      await writeWorkspaceFile(root, "slides/slide-02/index.html", "<html>legacy two</html>");
      await writeWorkspaceFile(root, "decks/alpha/slides/slide-01/index.html", "<html>alpha one</html>");
      await writeWorkspaceFile(root, "decks/alpha/slides/slide-02/index.html", "<html>alpha stale</html>");
      await writeManifest(root, "decks/alpha", {
        previews: [{ path: "slides/slide-01/index.html", kind: "slide" }],
      });

      const result = await discoverArtifacts(root);

      expect(result.previews.map((preview) => preview.path)).toEqual([
        "decks/alpha/slides/slide-01/index.html",
        "slides/slide-01/index.html",
        "slides/slide-02/index.html",
      ]);
      expect(result.previews.map((preview) => preview.bundleRoot)).toEqual(["decks/alpha", "", ""]);
      expect(result.previews.map((preview) => preview.path)).not.toContain("decks/alpha/slides/slide-02/index.html");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("keeps legacy artifact.json hints beside a valid nested manifest bundle", async () => {
    const root = await mkdtemp(join(tmpdir(), "artifact-mixed-legacy-hints-"));
    try {
      await writeWorkspaceFile(root, "slides/slide-01/index.html", "<html>legacy one</html>");
      await writeWorkspaceFile(
        root,
        "artifact.json",
        JSON.stringify({
          preferredPath: "slides/slide-01/index.html",
          previews: [{ path: "slides/slide-01/index.html", kind: "slide", label: "Legacy cover" }],
        }),
      );
      await writeWorkspaceFile(root, "decks/alpha/slides/slide-01/index.html", "<html>alpha one</html>");
      await writeManifest(root, "decks/alpha", {
        previews: [{ path: "slides/slide-01/index.html", kind: "slide", label: "Alpha cover" }],
      });

      const result = await discoverArtifacts(root);

      expect(result.previews).toEqual([
        expect.objectContaining({
          path: "decks/alpha/slides/slide-01/index.html",
          bundleRoot: "decks/alpha",
          label: "Alpha cover",
        }),
        expect.objectContaining({
          path: "slides/slide-01/index.html",
          bundleRoot: "",
          label: "Legacy cover",
        }),
      ]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("falls back only inside a malformed sibling bundle without scanning into valid nested bundles", async () => {
    const root = await mkdtemp(join(tmpdir(), "artifact-malformed-sibling-"));
    try {
      await writeWorkspaceFile(root, "decks/alpha/slides/slide-01/index.html", "<html>alpha one</html>");
      await writeWorkspaceFile(root, "decks/alpha/slides/slide-02/index.html", "<html>alpha stale</html>");
      await writeWorkspaceFile(root, "decks/bravo/slides/slide-01/index.html", "<html>bravo fallback</html>");
      await writeWorkspaceFile(root, "decks/bravo/revisions/v2/slides/slide-01/index.html", "<html>v2 one</html>");
      await writeWorkspaceFile(root, "decks/bravo/revisions/v2/slides/slide-02/index.html", "<html>v2 stale</html>");
      await writeManifest(root, "decks/alpha", {
        previews: [{ path: "slides/slide-01/index.html", kind: "slide" }],
      });
      await writeWorkspaceFile(root, "decks/bravo/somic-artifacts.json", JSON.stringify({ previews: [{}] }));
      await writeManifest(root, "decks/bravo/revisions/v2", {
        previews: [{ path: "slides/slide-01/index.html", kind: "slide" }],
      });

      const result = await discoverArtifacts(root);

      expect(result.previews.map((preview) => preview.path)).toEqual([
        "decks/alpha/slides/slide-01/index.html",
        "decks/bravo/revisions/v2/slides/slide-01/index.html",
        "decks/bravo/slides/slide-01/index.html",
      ]);
      expect(result.previews).toContainEqual(
        expect.objectContaining({
          path: "decks/bravo/slides/slide-01/index.html",
          bundleRoot: "decks/bravo",
          kind: "slide",
          slideIndex: 1,
        }),
      );
      expect(result.previews.map((preview) => preview.path)).not.toContain("decks/alpha/slides/slide-02/index.html");
      expect(result.previews.map((preview) => preview.path)).not.toContain(
        "decks/bravo/revisions/v2/slides/slide-02/index.html",
      );
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("rejects non-string hint paths and keeps root fallback outside a valid nested bundle", async () => {
    const root = await mkdtemp(join(tmpdir(), "artifact-shallow-invalid-root-"));
    try {
      await writeWorkspaceFile(root, "slides/slide-01/index.html", "<html>root fallback</html>");
      await writeWorkspaceFile(root, "decks/alpha/slides/slide-01/index.html", "<html>alpha declared</html>");
      await writeWorkspaceFile(root, "decks/alpha/slides/slide-02/index.html", "<html>alpha stale</html>");
      await writeWorkspaceFile(root, "somic-artifacts.json", JSON.stringify({ previews: [{ path: 123 }] }));
      await writeManifest(root, "decks/alpha", {
        previews: [{ path: "slides/slide-01/index.html", kind: "slide" }],
      });

      const result = await discoverArtifacts(root);

      expect(result.previews.map((preview) => preview.path)).toEqual([
        "decks/alpha/slides/slide-01/index.html",
        "slides/slide-01/index.html",
      ]);
      expect(result.previews).toContainEqual(
        expect.objectContaining({
          path: "slides/slide-01/index.html",
          bundleRoot: "",
        }),
      );
      expect(result.previews.map((preview) => preview.path)).not.toContain("decks/alpha/slides/slide-02/index.html");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("uses only manifest-declared downloads when any valid bundle manifest exists", async () => {
    const root = await mkdtemp(join(tmpdir(), "artifact-manifest-downloads-"));
    try {
      await writeWorkspaceFile(root, "deck/slides/slide-01/index.html", "<html>one</html>");
      await writeWorkspaceFile(root, "deck/declared.pdf", "declared");
      await writeWorkspaceFile(root, "deck/stale.zip", "stale");
      await writeWorkspaceFile(root, "orphan.zip", "orphan");
      await writeManifest(root, "deck", {
        previews: [{ path: "slides/slide-01/index.html", kind: "slide" }],
        downloads: [{ path: "declared.pdf", label: "Deck PDF" }],
      });

      const result = await discoverArtifacts(root);

      expect(result.downloads).toEqual([
        {
          path: "deck/declared.pdf",
          bundleRoot: "deck",
          label: "Deck PDF",
          mimeType: "application/pdf",
          size: 8,
          source: "v2",
        },
      ]);
      expect(result.items.map((item) => item.path)).toEqual(["deck/slides/slide-01/index.html", "deck/declared.pdf"]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("a manifest declaring 11 slides does not append a stale tail through slide 20", async () => {
    const root = await mkdtemp(join(tmpdir(), "artifact-stale-tail-"));
    try {
      for (let index = 1; index <= 20; index += 1) {
        const slide = String(index).padStart(2, "0");
        await writeWorkspaceFile(root, `pitch/slides/slide-${slide}/index.html`, `<html>${slide}</html>`);
      }
      await writeManifest(root, "pitch", {
        previews: Array.from({ length: 11 }, (_, offset) => ({
          path: `slides/slide-${String(offset + 1).padStart(2, "0")}/index.html`,
          kind: "slide",
        })),
      });

      const result = await discoverArtifacts(root);

      expect(result.previews).toHaveLength(11);
      expect(result.previews.at(-1)).toMatchObject({
        path: "pitch/slides/slide-11/index.html",
        slideIndex: 11,
        bundleRoot: "pitch",
      });
      expect(result.previews.some((preview) => preview.path.includes("slide-12"))).toBe(false);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("bounds manifest discovery depth and skips non-artifact workspace trees", async () => {
    const root = await mkdtemp(join(tmpdir(), "artifact-bundle-boundaries-"));
    try {
      const validRoot = "one/two/three/four/five/six";
      await writeWorkspaceFile(root, `${validRoot}/index.html`, "<html>valid</html>");
      await writeManifest(root, validRoot, {
        previews: [{ path: "index.html", kind: "single" }],
      });

      for (const ordinaryRoot of ["references/example", "imports/source"]) {
        await writeWorkspaceFile(root, `${ordinaryRoot}/index.html`, `<html>${ordinaryRoot}</html>`);
        await writeManifest(root, ordinaryRoot, {
          previews: [{ path: "index.html", kind: "single" }],
        });
      }

      for (const excludedRoot of [
        "one/two/three/four/five/six/seven",
        ".studio/refs/internal",
        "artifacts/deploys/deploy-1",
      ]) {
        await writeWorkspaceFile(root, `${excludedRoot}/index.html`, `<html>${excludedRoot}</html>`);
        await writeManifest(root, excludedRoot, {
          previews: [{ path: "index.html", kind: "single" }],
        });
      }

      const result = await discoverArtifacts(root);

      expect(result.previews.map((preview) => preview.path)).toEqual([
        "imports/source/index.html",
        `${validRoot}/index.html`,
        "references/example/index.html",
      ]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("uses bundle-scoped fallback when the only candidate manifest is malformed", async () => {
    const root = await mkdtemp(join(tmpdir(), "artifact-invalid-bundle-"));
    try {
      await writeWorkspaceFile(root, "draft/slides/slide-01/index.html", "<html>draft</html>");
      await writeWorkspaceFile(root, "draft/somic-artifacts.json", JSON.stringify({ previews: "not-an-array" }));

      const result = await discoverArtifacts(root);

      expect(result.previews).toEqual([
        {
          path: "draft/slides/slide-01/index.html",
          bundleRoot: "draft",
          kind: "slide",
          label: "slide-01",
          group: "slides",
          slideIndex: 1,
          source: "v2",
        },
      ]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

async function writeManifest(root: string, bundleRoot: string, manifest: Record<string, unknown>): Promise<void> {
  await writeWorkspaceFile(root, join(bundleRoot, "somic-artifacts.json"), JSON.stringify(manifest));
}

async function writeWorkspaceFile(root: string, path: string, content: string): Promise<void> {
  const absolute = join(root, path);
  await mkdir(dirname(absolute), { recursive: true });
  await writeFile(absolute, content, "utf-8");
}

describe("invalid bundle manifests are named, not silently swallowed", () => {
  async function discoverWith(manifest: string) {
    const cwd = await mkdtemp(join(tmpdir(), "manifest-reason-"));
    try {
      await writeFile(join(cwd, "somic-artifacts.json"), manifest, "utf-8");
      await writeFile(join(cwd, "index.html"), "<html><body>hi</body></html>", "utf-8");
      return await discoverArtifactsWithContext(cwd);
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
  }

  const rejections: [ArtifactManifestRejection, string, string][] = [
    ["not_json", "{ this is not json", "a manifest the agent left half-written"],
    ["not_an_object", '["previews"]', "a top-level array"],
    ["previews_not_hints", '{"previews":[{"path":42}]}', "a preview whose path is not a string"],
    ["downloads_not_hints", '{"downloads":"out.zip"}', "downloads as a bare string"],
    ["items_not_hints", '{"items":[{"kind":"slide"}]}', "an item with no path"],
    ["preview_not_a_hint", '{"preview":{"kind":"page"}}', "a single preview with no path"],
    ["download_not_a_hint", '{"download":7}', "a single download that is not an object"],
    ["preferred_path_unsafe", '{"preferredPath":"../../etc/passwd"}', "a traversing preferred path"],
  ];

  for (const [reason, manifest, description] of rejections) {
    test(`${description} is reported as ${reason}`, async () => {
      const context = await discoverWith(manifest);

      expect(context.invalidManifests).toEqual([{ path: "somic-artifacts.json", reason }]);
    });
  }

  test("a valid manifest is not reported and still drives discovery", async () => {
    const context = await discoverWith(
      '{"previews":[{"path":"index.html","kind":"html"}],"preferredPath":"index.html"}',
    );

    expect(context.invalidManifests).toEqual([]);
    expect(context.result.manifestPreferredPath).toBe("index.html");
  });

  test("a rejected manifest still falls back to its own bundle", async () => {
    const context = await discoverWith("{ broken");

    // The fallback behaviour is unchanged: only the reporting moved.
    expect(context.bundleRoots).toContain("");
    expect(context.result.previews.map((preview) => preview.path)).toContain("index.html");
  });
});
