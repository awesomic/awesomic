import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { closeSync, readFileSync } from "node:fs";
import { link, mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RUNNER_FILESYSTEM_TURNS_DIRECTORY } from "../../../runtime/runner-filesystem-policy.ts";
import {
  artifactStaticHeaders,
  getTaskPreviewTaskId,
  isTaskPreviewArtifactPath,
  openArtifactRootFile,
  resolveArtifactFileWithFallback,
  shouldServeDeckTokensFallback,
} from "../artifact-static.ts";
import { FETCH_DEST_HEADER, TOP_LEVEL_DOCUMENT_FETCH_DEST } from "../sandbox-csp.ts";

describe("openArtifactRootFile", () => {
  const TASK_ID = "00000000-0000-4000-8000-000000000321";
  const TURN_SESSION = "6f1c2b3a-4d5e-4f60-8a7b-9c0d1e2f3a4b";
  let root: string;

  beforeAll(async () => {
    root = await mkdtemp(join(tmpdir(), "somic-artifact-platform-"));
    await mkdir(join(root, TASK_ID, "site"), { recursive: true });
    await mkdir(join(root, TASK_ID, ".somic-provider-state", "codex"), { recursive: true });
    await mkdir(join(root, "run-1", ".codex"), { recursive: true });
    await writeFile(join(root, "outside.txt"), "outside");
    await writeFile(join(root, TASK_ID, "site", "index.html"), "<!doctype html>");
    await writeFile(join(root, TASK_ID, ".somic-provider-state", "codex", "auth.json"), "private-state");
    await writeFile(join(root, "run-1", ".codex", "config.toml"), "not a task tree");
    await mkdir(join(root, TASK_ID, RUNNER_FILESYSTEM_TURNS_DIRECTORY, TURN_SESSION), { recursive: true });
    await writeFile(join(root, TASK_ID, RUNNER_FILESYSTEM_TURNS_DIRECTORY, TURN_SESSION, "mcp.json"), "proxy-token");
    await symlink(join(root, "outside.txt"), join(root, TASK_ID, "site", "escape.txt"));
    await symlink("index.html", join(root, TASK_ID, "site", "alias.html"));
    await link(
      join(root, TASK_ID, ".somic-provider-state", "codex", "auth.json"),
      join(root, TASK_ID, "site", "hard.txt"),
    );
  });

  afterAll(async () => {
    await rm(root, { recursive: true, force: true });
  });

  async function readOpened(path: string): Promise<{ kind: string; text?: string }> {
    const opened = await openArtifactRootFile(root, path);
    if (opened.kind !== "found") return { kind: opened.kind };
    try {
      return { kind: opened.kind, text: readFileSync(opened.fd, "utf8") };
    } finally {
      closeSync(opened.fd);
    }
  }

  it("serves ordinary files and in-tree links below a task root", async () => {
    expect(await readOpened(join(root, TASK_ID, "site", "index.html"))).toEqual({
      kind: "found",
      text: "<!doctype html>",
    });
    expect(await readOpened(join(root, TASK_ID, "site", "alias.html"))).toEqual({
      kind: "found",
      text: "<!doctype html>",
    });
  });

  it("refuses a link whose canonical target leaves the task root", async () => {
    expect(await readOpened(join(root, TASK_ID, "site", "escape.txt"))).toEqual({ kind: "forbidden" });
  });

  it("refuses provider state and a hard link that shares its bytes", async () => {
    expect(await readOpened(join(root, TASK_ID, ".somic-provider-state", "codex", "auth.json"))).toEqual({
      kind: "forbidden",
    });
    expect(await readOpened(join(root, TASK_ID, "site", "hard.txt"))).toEqual({ kind: "forbidden" });
  });

  it("refuses a turn's temporary root pulled into the task tree", async () => {
    expect(await readOpened(join(root, TASK_ID, RUNNER_FILESYSTEM_TURNS_DIRECTORY, TURN_SESSION, "mcp.json"))).toEqual({
      kind: "forbidden",
    });
  });

  it("reads the validated file even when its name is swapped for a link afterwards", async () => {
    const page = join(root, TASK_ID, "site", "swap.html");
    await writeFile(page, "validated");
    const opened = await openArtifactRootFile(root, page);
    expect(opened.kind).toBe("found");
    if (opened.kind !== "found") return;
    try {
      await rm(page);
      await symlink("../.somic-provider-state/codex/auth.json", page);
      expect(readFileSync(opened.fd, "utf8")).toBe("validated");
    } finally {
      closeSync(opened.fd);
    }
  });

  it("leaves a root that is not a task or run id to its own gate", async () => {
    expect(await openArtifactRootFile(root, join(root, "run-1", ".codex", "config.toml"))).toEqual({
      kind: "not_below_root",
    });
  });
});

describe("resolveArtifactFileWithFallback", () => {
  const artifactsDir = join(tmpdir(), `somic-artifact-static-${Date.now()}-${Math.random().toString(36).slice(2)}`);
  const runDir = "run-1/ui_design_p_pricing/images";
  const realName = "img-mo51yajx-4snupma1.jpg";

  beforeAll(async () => {
    await mkdir(join(artifactsDir, runDir), { recursive: true });
    await writeFile(join(artifactsDir, runDir, realName), "real-image-bytes");
  });

  afterAll(async () => {
    await rm(artifactsDir, { recursive: true, force: true });
  });

  it("returns the direct file when it exists", async () => {
    const r = await resolveArtifactFileWithFallback(artifactsDir, `${runDir}/${realName}`);
    expect(r.kind).toBe("found");
    if (r.kind !== "found") throw new Error("type guard");
    expect(r.stripped).toBe(false);
    expect(r.filePath.endsWith(realName)).toBe(true);
  });

  it("falls back to a whitespace-stripped name when the direct path 404s", async () => {
    const r = await resolveArtifactFileWithFallback(artifactsDir, `${runDir}/img-mo51yaj x-4snupma1.jpg`);
    expect(r.kind).toBe("found");
    if (r.kind !== "found") throw new Error("type guard");
    expect(r.stripped).toBe(true);
    expect(r.filePath.endsWith(realName)).toBe(true);
  });

  it("falls back when the space is percent-encoded", async () => {
    const r = await resolveArtifactFileWithFallback(artifactsDir, `${runDir}/img-mo51yaj%20x-4snupma1.jpg`);
    expect(r.kind).toBe("found");
    if (r.kind !== "found") throw new Error("type guard");
    expect(r.stripped).toBe(true);
    expect(r.filePath.endsWith(realName)).toBe(true);
  });

  it("treats malformed percent escapes and traversal as forbidden", async () => {
    expect((await resolveArtifactFileWithFallback(artifactsDir, `${runDir}/img-%E0%.jpg`)).kind).toBe("forbidden");
    expect((await resolveArtifactFileWithFallback(artifactsDir, "../etc/passwd")).kind).toBe("forbidden");
    expect((await resolveArtifactFileWithFallback(artifactsDir, `${runDir}/img\u0000.jpg`)).kind).toBe("forbidden");
  });

  it("returns not_found when neither direct nor stripped path exists", async () => {
    expect((await resolveArtifactFileWithFallback(artifactsDir, `${runDir}/img-nope yes-zzz.jpg`)).kind).toBe(
      "not_found",
    );
    expect((await resolveArtifactFileWithFallback(artifactsDir, `${runDir}/img-absent-absent.jpg`)).kind).toBe(
      "not_found",
    );
  });

  it("types a file by its extension in any case", async () => {
    const files = {
      "Logo.SVG": "image/svg+xml",
      "Style.CSS": "text/css",
      "IMG_1234.JPG": "image/jpeg",
      "a.svg": "image/svg+xml",
    };
    for (const name of Object.keys(files)) await writeFile(join(artifactsDir, runDir, name), "bytes");

    const types: Record<string, string> = {};
    for (const name of Object.keys(files)) {
      const r = await resolveArtifactFileWithFallback(artifactsDir, `${runDir}/${name}`);
      types[name] = r.kind === "found" ? (r.file.type.split(";")[0] ?? "") : r.kind;
    }

    expect(types).toEqual(files);
  });

  it("allows a virtual deck-tokens.css fallback for presentation slide runs", async () => {
    await mkdir(join(artifactsDir, "deck-run", "ui_design_presentations_p_slide_01"), { recursive: true });
    await writeFile(
      join(artifactsDir, "deck-run", "ui_design_presentations_p_slide_01", "index.html"),
      "<html></html>",
    );

    expect(shouldServeDeckTokensFallback(artifactsDir, "deck-run/deck-tokens.css")).toBe(true);
    expect(shouldServeDeckTokensFallback(artifactsDir, "deck-run/missing.css")).toBe(false);
    expect(shouldServeDeckTokensFallback(artifactsDir, "../deck-tokens.css")).toBe(false);
  });
});

describe("task preview artifact paths", () => {
  const taskId = "00000000-0000-4000-8000-000000000123";

  it("accepts only the exact task-previews UUID JPEG shape", () => {
    expect(getTaskPreviewTaskId(`task-previews/${taskId}.jpg`)).toBe(taskId);
    expect(isTaskPreviewArtifactPath(`task-previews/${taskId}.jpg`)).toBe(true);
  });

  it("marks malformed and traversal-shaped task preview paths for rejection", () => {
    for (const path of [
      "task-previews/not-a-uuid.jpg",
      `task-previews/${taskId}.png`,
      `task-previews/${taskId}.jpg/extra`,
      "task-previews/%2e%2e/private.jpg",
    ]) {
      expect(isTaskPreviewArtifactPath(path)).toBe(true);
      expect(getTaskPreviewTaskId(path)).toBeNull();
    }
  });
});

describe("artifactStaticHeaders", () => {
  const frameRequest = new Request("http://studio.test/x", { headers: { [FETCH_DEST_HEADER]: "iframe" } });

  it("a top-level visit to a Trends preview page downloads it; the framed preview still renders", () => {
    const page = { contentType: "text/html; charset=utf-8", cacheControl: "no-cache", anyOriginMayRead: true };
    const visit = new Request("http://studio.test/x", {
      headers: { [FETCH_DEST_HEADER]: TOP_LEVEL_DOCUMENT_FETCH_DEST },
    });

    const visited = artifactStaticHeaders({ request: visit, ...page });
    expect(visited.get("Content-Disposition")).toBe("attachment");
    expect(visited.get("Vary")).toBe(FETCH_DEST_HEADER);
    const framed = artifactStaticHeaders({ request: frameRequest, ...page });
    expect(framed.get("Content-Disposition")).toBeNull();
    expect(framed.get("Vary")).toBe(FETCH_DEST_HEADER);
  });

  it("lets a sandboxed preview page fetch the file only when the caller says any origin may read it", () => {
    const base = { contentType: "model/gltf-binary", cacheControl: "no-cache, must-revalidate" };

    expect(
      artifactStaticHeaders({ request: frameRequest, ...base, anyOriginMayRead: true }).get(
        "Access-Control-Allow-Origin",
      ),
    ).toBe("*");
    expect(artifactStaticHeaders({ request: frameRequest, ...base }).get("Access-Control-Allow-Origin")).toBeNull();
  });

  it("adds nosniff and sandbox CSP for active document artifact types", () => {
    const headers = artifactStaticHeaders({
      request: frameRequest,
      contentType: "text/html; charset=utf-8",
      cacheControl: "no-cache, must-revalidate",
      contentLength: 42,
    });

    expect(headers.get("Content-Type")).toBe("text/html; charset=utf-8");
    expect(headers.get("Content-Length")).toBe("42");
    expect(headers.get("Cache-Control")).toBe("no-cache, must-revalidate");
    expect(headers.get("X-Content-Type-Options")).toBe("nosniff");
    expect(headers.get("Content-Security-Policy")).toContain("sandbox allow-scripts");
    expect(headers.get("Content-Security-Policy")).not.toContain("allow-same-origin");
  });

  it("sandboxes XML artifacts, which a browser runs as a document", () => {
    for (const ext of [".xml", ".rss", ".atom", ".xsl"]) {
      const headers = artifactStaticHeaders({
        request: frameRequest,
        contentType: Bun.file(`feed${ext}`).type,
        cacheControl: "no-cache",
      });
      expect(headers.get("Content-Security-Policy")).toContain("sandbox allow-scripts");
      expect(headers.get("X-Content-Type-Options")).toBe("nosniff");
    }
  });

  it("keeps passive artifact assets renderable: the sandbox CSP is inert on an image", () => {
    const headers = artifactStaticHeaders({
      request: frameRequest,
      contentType: "image/png",
      cacheControl: "no-cache, must-revalidate",
    });

    expect(headers.get("Content-Type")).toBe("image/png");
    expect(headers.get("X-Content-Type-Options")).toBe("nosniff");
    expect(headers.get("Content-Security-Policy")).toContain("sandbox allow-scripts");
  });

  it("leaves PDF unsandboxed so the built-in viewer keeps rendering it", () => {
    const headers = artifactStaticHeaders({
      request: frameRequest,
      contentType: "application/pdf",
      cacheControl: "no-cache",
    });
    expect(headers.get("X-Content-Type-Options")).toBe("nosniff");
    expect(headers.get("Content-Security-Policy")).toBeNull();
  });
});
