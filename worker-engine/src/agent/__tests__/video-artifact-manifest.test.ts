import { expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { discoverArtifacts } from "@/agent/artifact-discovery.ts";
import { createMcpGeneratedVideoExtractor } from "@/monitoring/mcp-generated-video-extractor.ts";
import { registerVideoArtifactDownload } from "../video-artifact-manifest.ts";
import { ARTIFACT_MANIFEST_FILE } from "../workspace-platform-files.ts";
import { publishTestChatContext } from "./chat-context-fixture.ts";

/**
 * Builds the exact on-disk shape `chat-context-paths.ts` requires: the project
 * workspace at `<artifacts>/projects/<projectId>` and the chat's private
 * metadata root in the sibling store, deliberately outside that workspace.
 */
async function chatProjectWorkspace(slug: string) {
  const artifactsRoot = await mkdtemp(join(tmpdir(), "video-artifact-chat-"));
  const projectId = randomUUID();
  const cwdPath = join(artifactsRoot, "projects", projectId);
  const chatContextRoot = join(artifactsRoot, ".somic-chat-contexts", projectId, slug);
  await mkdir(cwdPath, { recursive: true });
  await mkdir(chatContextRoot, { recursive: true, mode: 0o700 });
  return { artifactsRoot, cwdPath, chatContextRoot };
}

async function writeVideo(cwdPath: string, relativePath: string) {
  await mkdir(join(cwdPath, "videos"), { recursive: true });
  await Bun.write(join(cwdPath, relativePath), new Uint8Array(16));
}

test("a generated video is registered on the ordering chat, never in the shared project manifest", async () => {
  const { artifactsRoot, cwdPath, chatContextRoot } = await chatProjectWorkspace("chat-a");
  try {
    await writeVideo(cwdPath, "videos/vid-test.mp4");

    const outcome = await registerVideoArtifactDownload(
      cwdPath,
      { workspacePath: "videos/vid-test.mp4", label: "vid-test.mp4" },
      chatContextRoot,
    );

    expect(outcome).toBe("registered");
    expect(await Bun.file(join(chatContextRoot, ARTIFACT_MANIFEST_FILE)).json()).toEqual({
      downloads: [{ type: "download", path: "videos/vid-test.mp4", label: "vid-test.mp4", mimeType: "video/mp4" }],
    });
    // The shared project tree is the one every chat of the project reads.
    expect(await Bun.file(join(cwdPath, ARTIFACT_MANIFEST_FILE)).exists()).toBe(false);
  } finally {
    await rm(artifactsRoot, { recursive: true, force: true });
  }
});

test("a sibling chat of the same project surfaces no card for a video it did not order", async () => {
  const { artifactsRoot, cwdPath, chatContextRoot } = await chatProjectWorkspace("chat-a");
  try {
    await writeVideo(cwdPath, "videos/vid-test.mp4");
    await registerVideoArtifactDownload(
      cwdPath,
      { workspacePath: "videos/vid-test.mp4", label: "vid-test.mp4" },
      chatContextRoot,
    );

    // A sibling chat reads the same project tree with its own (absent) scoped
    // manifest. `.mp4` is never auto-discovered, so it must see nothing.
    expect((await discoverArtifacts(cwdPath)).downloads).toEqual([]);
  } finally {
    await rm(artifactsRoot, { recursive: true, force: true });
  }
});

test("a legacy task workspace with no chat context keeps its workspace-root manifest", async () => {
  const workspace = await mkdtemp(join(tmpdir(), "video-artifact-manifest-legacy-"));
  try {
    await writeVideo(workspace, "videos/vid-test.mp4");
    await writeFile(
      join(workspace, ARTIFACT_MANIFEST_FILE),
      JSON.stringify({ preferredPath: null, previews: [] }),
      "utf8",
    );

    const first = await registerVideoArtifactDownload(workspace, {
      workspacePath: "videos/vid-test.mp4",
      label: "vid-test.mp4",
    });
    const second = await registerVideoArtifactDownload(workspace, {
      workspacePath: "videos/vid-test.mp4",
      label: "vid-test.mp4",
    });

    expect([first, second]).toEqual(["registered", "already_registered"]);
    expect(await Bun.file(join(workspace, ARTIFACT_MANIFEST_FILE)).json()).toEqual({
      preferredPath: null,
      previews: [],
      downloads: [{ type: "download", path: "videos/vid-test.mp4", label: "vid-test.mp4", mimeType: "video/mp4" }],
    });
    expect((await discoverArtifacts(workspace)).downloads).toEqual([
      expect.objectContaining({ path: "videos/vid-test.mp4", mimeType: "video/mp4", size: 16 }),
    ]);
  } finally {
    await rm(workspace, { recursive: true, force: true });
  }
});

test("every concurrent registration survives", async () => {
  const { artifactsRoot, cwdPath, chatContextRoot } = await chatProjectWorkspace("chat-a");
  try {
    const paths = ["videos/vid-first.mp4", "videos/vid-second.mp4"];
    await Promise.all(paths.map((path) => writeVideo(cwdPath, path)));

    await Promise.all(
      paths.map((workspacePath) =>
        registerVideoArtifactDownload(
          cwdPath,
          { workspacePath, label: workspacePath.slice(workspacePath.lastIndexOf("/") + 1) },
          chatContextRoot,
        ),
      ),
    );

    const manifest = await Bun.file(join(chatContextRoot, ARTIFACT_MANIFEST_FILE)).json();
    expect(manifest.downloads.map((download: { path: string }) => download.path).sort()).toEqual(paths);
  } finally {
    await rm(artifactsRoot, { recursive: true, force: true });
  }
});

test("a reported path the turn did not actually land never reaches a manifest", async () => {
  const { artifactsRoot, cwdPath, chatContextRoot } = await chatProjectWorkspace("chat-a");
  try {
    const missing = await registerVideoArtifactDownload(
      cwdPath,
      { workspacePath: "videos/never-pulled.mp4", label: "never-pulled.mp4" },
      chatContextRoot,
    );
    const escaping = await registerVideoArtifactDownload(
      cwdPath,
      { workspacePath: "../../escaped.mp4", label: "escaped.mp4" },
      chatContextRoot,
    );

    expect([missing, escaping]).toEqual(["missing_file", "missing_file"]);
    expect(await Bun.file(join(chatContextRoot, ARTIFACT_MANIFEST_FILE)).exists()).toBe(false);
    expect(await Bun.file(join(cwdPath, ARTIFACT_MANIFEST_FILE)).exists()).toBe(false);
  } finally {
    await rm(artifactsRoot, { recursive: true, force: true });
  }
});

test("a reported path that is not an .mp4 never becomes a video card, even when the file exists", async () => {
  const artifactsRoot = await mkdtemp(join(tmpdir(), "video-artifact-not-a-video-"));
  const cwdPath = join(artifactsRoot, "projects", randomUUID());
  try {
    await mkdir(cwdPath, { recursive: true });
    const orderingChat = await publishTestChatContext(cwdPath, "chat-a");
    await writeFile(join(cwdPath, "notes.txt"), "private notes", "utf8");
    await writeFile(join(cwdPath, ".env"), "SECRET=1", "utf8");
    await writeVideo(cwdPath, "videos/ok.mp4");
    // A name that claims .mp4 but resolves to a non-video file is judged by
    // what it resolves to, not by what the transcript called it.
    await symlink(join(cwdPath, ".env"), join(cwdPath, "videos", "x.mp4"));

    const register = (workspacePath: string, mirroredPaths?: ReadonlySet<string>) =>
      registerVideoArtifactDownload(cwdPath, { workspacePath, label: "clip.mp4" }, orderingChat, mirroredPaths);

    expect(await register("notes.txt")).toBe("not_a_video");
    expect(await register(".env")).toBe("not_a_video");
    expect(await register("videos/x.mp4")).toBe("not_a_video");
    // A Drive turn's proof is the set of paths it mirrored; that branch refuses too.
    expect(await register(".env", new Set([".env"]))).toBe("not_a_video");
    // A real generated video in the same turn still gets its card.
    expect(await register("videos/ok.mp4")).toBe("registered");

    expect(await Bun.file(join(cwdPath, ARTIFACT_MANIFEST_FILE)).exists()).toBe(false);
    const ordering = await discoverArtifacts(cwdPath, { chatContextRoot: orderingChat });
    expect(ordering.downloads.map(({ path, mimeType }) => ({ path, mimeType }))).toEqual([
      { path: "videos/ok.mp4", mimeType: "video/mp4" },
    ]);
  } finally {
    await rm(artifactsRoot, { recursive: true, force: true });
  }
});

test("the whole worker chain: a turn's tool result becomes a card on the ordering chat only", async () => {
  const { artifactsRoot, cwdPath, chatContextRoot } = await chatProjectWorkspace("chat-a");
  try {
    await writeVideo(cwdPath, "videos/clip.mp4");

    // Exactly what the turn stream carries for a settled generate_video call.
    const extractor = createMcpGeneratedVideoExtractor();
    extractor.observe({
      content: { type: "tool_use", toolUseId: "t1", toolName: "mcp__imagegen__generate_video" },
    });
    const observed = extractor.observe({
      content: {
        type: "tool_result",
        toolUseId: "t1",
        isError: false,
        output: [
          {
            type: "text",
            text: JSON.stringify({
              url: "videos/clip.mp4",
              video_id: "vid-1",
              path: `${cwdPath}/videos/clip.mp4`,
              size_bytes: 16,
            }),
          },
        ],
      },
    });
    expect(observed).not.toBeNull();

    // The worker registers what the confined tool reported, against this chat.
    const outcome = await registerVideoArtifactDownload(
      cwdPath,
      { workspacePath: observed?.workspacePath ?? "", label: observed?.label ?? "" },
      chatContextRoot,
    );
    expect(outcome).toBe("registered");

    // The card lands in the ordering chat's own manifest — the file
    // `discoverArtifacts` reads for that chat, and only for that chat.
    expect(await Bun.file(join(chatContextRoot, ARTIFACT_MANIFEST_FILE)).json()).toEqual({
      downloads: [{ type: "download", path: "videos/clip.mp4", label: "clip.mp4", mimeType: "video/mp4" }],
    });

    // A sibling chat of the same project reads the shared tree and sees nothing:
    // the project-root manifest was never written, and `.mp4` is not auto-discovered.
    expect(await Bun.file(join(cwdPath, ARTIFACT_MANIFEST_FILE)).exists()).toBe(false);
    expect((await discoverArtifacts(cwdPath)).downloads).toEqual([]);
  } finally {
    await rm(artifactsRoot, { recursive: true, force: true });
  }
});

test("the ordering chat sees a video generated inside a nested bundle folder; a sibling chat does not", async () => {
  const artifactsRoot = await mkdtemp(join(tmpdir(), "video-artifact-nested-bundle-"));
  const cwdPath = join(artifactsRoot, "projects", randomUUID());
  try {
    await mkdir(cwdPath, { recursive: true });
    const orderingChat = await publishTestChatContext(cwdPath, "chat-a");
    const siblingChat = await publishTestChatContext(cwdPath, "chat-b");
    // A nested deck with its own bundle manifest in the shared tree; the agent
    // passed it a bundle-local `output_dir`, as artifact-planning tells it to.
    await mkdir(join(cwdPath, "campaign", "videos"), { recursive: true });
    await writeFile(join(cwdPath, "campaign", ARTIFACT_MANIFEST_FILE), JSON.stringify({ previews: [] }), "utf8");
    await Bun.write(join(cwdPath, "campaign/videos/clip.mp4"), new Uint8Array(16));
    await writeVideo(cwdPath, "videos/top.mp4");
    for (const workspacePath of ["campaign/videos/clip.mp4", "videos/top.mp4"]) {
      const outcome = await registerVideoArtifactDownload(
        cwdPath,
        { workspacePath, label: workspacePath.slice(workspacePath.lastIndexOf("/") + 1) },
        orderingChat,
      );
      expect(outcome).toBe("registered");
    }

    // Discovery as the ordering chat: both cards, the nested one under the
    // bundle that owns its file.
    const ordering = await discoverArtifacts(cwdPath, { chatContextRoot: orderingChat });
    expect(ordering.downloads.map(({ path, bundleRoot }) => ({ path, bundleRoot }))).toEqual([
      { path: "campaign/videos/clip.mp4", bundleRoot: "campaign" },
      { path: "videos/top.mp4", bundleRoot: "" },
    ]);

    // A sibling chat of the same project, and a chat-less read, see neither.
    expect((await discoverArtifacts(cwdPath, { chatContextRoot: siblingChat })).downloads).toEqual([]);
    expect((await discoverArtifacts(cwdPath)).downloads).toEqual([]);
    expect(await Bun.file(join(cwdPath, ARTIFACT_MANIFEST_FILE)).exists()).toBe(false);
  } finally {
    await rm(artifactsRoot, { recursive: true, force: true });
  }
});
