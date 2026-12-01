import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { overrideLogLevelForTest } from "@/shared/logger.ts";
import { finalizeArtifacts, resolveArtifactFinalizationOutcome } from "../artifact-finalization.ts";
import { resolveChatContextRoot } from "../chat-context.ts";
import { publishTestChatContext } from "./chat-context-fixture.ts";

describe("finalizeArtifacts", () => {
  let restoreLogLevel: () => void;
  beforeEach(() => {
    restoreLogLevel = overrideLogLevelForTest("warn");
  });
  afterEach(() => restoreLogLevel());

  test("does not turn existing presentation files into a server repair", async () => {
    const root = await mkdtemp(join(tmpdir(), "artifact-finalize-deck-review-"));
    try {
      await writeFile(join(root, "deck-tokens.css"), ":root { --brand-primary: #000; }", "utf8");

      const result = await finalizeArtifacts(root);

      expect(resolveArtifactFinalizationOutcome(result)).toEqual({ status: "completed" });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("keeps the finished turn and drops the pointer when the manifest preferred target is missing", async () => {
    const root = await mkdtemp(join(tmpdir(), "artifact-finalize-missing-"));
    try {
      await writeFile(join(root, "index.html"), "<h1>hello</h1>");
      await writeJson(root, "somic-artifacts.json", { preferredPath: "missing.html" });

      const { result, warnings } = await finalizeCapturingWarnings(root);

      expectPointerDropped(result);
      expect(warnings).toEqual([expect.objectContaining({ reason: "manifest_target_missing" })]);
      expect(JSON.stringify(warnings)).not.toContain("missing.html");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("drops the pointer when a nested manifest preferred target is genuinely missing", async () => {
    const root = await mkdtemp(join(tmpdir(), "artifact-finalize-nested-missing-"));
    try {
      await writeJson(root, "atlas-launch-deck/somic-artifacts.json", {
        preferredPath: "atlas-launch-deck/slides/missing/index.html",
      });

      const { result, warnings } = await finalizeCapturingWarnings(root);

      expectPointerDropped(result);
      expect(warnings).toEqual([expect.objectContaining({ reason: "manifest_target_missing" })]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("a manifest pointer that escapes the project tree never becomes the preview", async () => {
    const root = await mkdtemp(join(tmpdir(), "artifact-finalize-escape-"));
    try {
      await writeJson(root, "somic-artifacts.json", { preferredPath: "../outside.html" });

      const { result } = await finalizeCapturingWarnings(root);

      expectPointerDropped(result);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("drops a preferred download that has no valid download route", async () => {
    const root = await mkdtemp(join(tmpdir(), "artifact-finalize-download-route-"));
    try {
      await writeFile(join(root, "report.zip"), "zip-bytes");
      await writeJson(root, "somic-artifacts.json", {
        preferredPath: "report.zip",
        downloads: [{ path: "report.zip", label: "Report bundle" }],
      });

      const { result, warnings } = await finalizeCapturingWarnings(root);

      expectPointerDropped(result);
      expect(warnings).toEqual([expect.objectContaining({ reason: "download_route_invalid" })]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  for (const [spelling, slidePath] of [
    ["workspace-relative", "atlas-launch-deck/slides/slide-01/index.html"],
    ["bundle-relative", "slides/slide-01/index.html"],
  ] as const) {
    test(`resolves ${spelling} paths from a nested deck manifest`, async () => {
      const root = await mkdtemp(join(tmpdir(), "artifact-finalize-nested-deck-"));
      try {
        await mkdir(join(root, "atlas-launch-deck/slides/slide-01"), { recursive: true });
        await mkdir(join(root, "atlas-launch-deck/slides/slide-02"), { recursive: true });
        await writeFile(join(root, "atlas-launch-deck/deck-tokens.css"), ":root { --brand-primary: #000; }");
        await writeFile(join(root, "atlas-launch-deck/slides/slide-01/index.html"), "<h1>one</h1>");
        await writeFile(join(root, "atlas-launch-deck/slides/slide-02/index.html"), "<h1>two</h1>");
        const manifestPath = (relativePath: string) =>
          spelling === "workspace-relative" ? `atlas-launch-deck/${relativePath}` : relativePath;
        await writeJson(root, "atlas-launch-deck/somic-artifacts.json", {
          preferredPath: slidePath,
          previews: [
            { path: manifestPath("slides/slide-01/index.html"), kind: "slide" },
            { path: manifestPath("slides/slide-02/index.html"), kind: "slide" },
          ],
        });

        const result = await finalizeArtifacts(root);

        expect(result.preferredPath).toBe("atlas-launch-deck/slides/slide-01/index.html");
        expect(result.previews).toEqual([
          expect.objectContaining({ path: "atlas-launch-deck/slides/slide-01/index.html", kind: "slide" }),
          expect.objectContaining({ path: "atlas-launch-deck/slides/slide-02/index.html", kind: "slide" }),
        ]);
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    });
  }

  test("uses the current chat manifest instead of a legacy root manifest", async () => {
    const artifactsRoot = await mkdtemp(join(tmpdir(), "artifact-finalize-chat-context-"));
    const root = join(artifactsRoot, "projects", "10000000-0000-4000-8000-000000000001");
    const chatContextRoot = resolveChatContextRoot(root, "second-chat");
    try {
      await mkdir(join(root, "pages"), { recursive: true });
      await writeFile(join(root, "index.html"), "<html>legacy</html>", "utf8");
      await writeJson(root, "somic-artifacts.json", { preferredPath: "index.html" });
      await writeFile(join(root, "pages/second.html"), "<html>second</html>", "utf8");
      await publishTestChatContext(root, "second-chat");
      await writeJson(chatContextRoot, "somic-artifacts.json", {
        preferredPath: "pages/second.html",
        previews: [{ path: "pages/second.html", kind: "html" }],
      });

      const result = await finalizeArtifacts(root, { chatContextRoot });

      expect(result.preferredPath).toBe("pages/second.html");
    } finally {
      await rm(artifactsRoot, { recursive: true, force: true });
    }
  });

  test("reconciles a uniquely moved chat-scoped preferred artifact", async () => {
    const artifactsRoot = await mkdtemp(join(tmpdir(), "artifact-finalize-moved-chat-"));
    const root = join(artifactsRoot, "projects", "10000000-0000-4000-8000-000000000001");
    const chatContextRoot = resolveChatContextRoot(root, "second-chat");
    try {
      await mkdir(join(root, "moved"), { recursive: true });
      await writeFile(join(root, "moved/page.html"), "<html>moved</html>", "utf8");
      await publishTestChatContext(root, "second-chat");
      await writeJson(chatContextRoot, "somic-artifacts.json", {
        preferredPath: "old/page.html",
        previews: [{ path: "old/page.html", kind: "html" }],
      });

      const result = await finalizeArtifacts(root, { chatContextRoot });

      expect(result.manifestPreferredPath).toBeNull();
      expect(result.preferredPath).toBe("moved/page.html");
    } finally {
      await rm(artifactsRoot, { recursive: true, force: true });
    }
  });

  test("never points the preview at an empty HTML artifact", async () => {
    const root = await mkdtemp(join(tmpdir(), "artifact-finalize-empty-html-"));
    try {
      await writeFile(join(root, "index.html"), "");

      const { result } = await finalizeCapturingWarnings(root);

      expectPointerDropped(result);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("returns a preview for non-empty HTML", async () => {
    const root = await mkdtemp(join(tmpdir(), "artifact-finalize-html-"));
    try {
      await writeFile(join(root, "index.html"), "<!doctype html><html></html>");

      const result = await finalizeArtifacts(root, { sessionId: "00000000-0000-4000-8000-0000000000aa" });

      expect(result.preferredItem).toMatchObject({ type: "preview", path: "index.html" });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("attaches a download URL to a valid preferred download", async () => {
    const root = await mkdtemp(join(tmpdir(), "artifact-finalize-download-"));
    try {
      await writeFile(join(root, "report.zip"), "zip-bytes");
      await writeJson(root, "somic-artifacts.json", {
        preferredPath: "report.zip",
        downloads: [{ path: "report.zip", label: "Report bundle" }],
      });

      const result = await finalizeArtifacts(root, { sessionId: "00000000-0000-4000-8000-0000000000aa" });

      expect(result.preferredItem).toMatchObject({
        type: "download",
        path: "report.zip",
        downloadUrl: "/agent/sessions/00000000-0000-4000-8000-0000000000aa/files/report.zip/download",
      });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

async function finalizeCapturingWarnings(
  root: string,
): Promise<{ result: Awaited<ReturnType<typeof finalizeArtifacts>>; warnings: Record<string, unknown>[] }> {
  const warnings: Record<string, unknown>[] = [];
  const stderr = spyOn(process.stderr, "write").mockImplementation((chunk: string | Uint8Array) => {
    const entry = JSON.parse(String(chunk)) as Record<string, unknown>;
    if (entry.component === "artifact-finalization" && entry.level === "warn") warnings.push(entry);
    return true;
  });
  try {
    return { result: await finalizeArtifacts(root), warnings };
  } finally {
    stderr.mockRestore();
  }
}

function expectPointerDropped(result: Awaited<ReturnType<typeof finalizeArtifacts>>): void {
  expect(result.manifestPreferredPath).toBeNull();
  expect(result.preferredPath).toBeNull();
  expect(result.preferredDownloadPath).toBeNull();
}

async function writeJson(root: string, path: string, value: unknown): Promise<void> {
  const abs = join(root, path);
  await mkdir(dirname(abs), { recursive: true });
  await writeFile(abs, JSON.stringify(value), "utf8");
}
