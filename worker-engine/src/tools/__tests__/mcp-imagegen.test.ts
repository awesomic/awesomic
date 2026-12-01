/**
 * Tests for the image storage and cost tracker modules.
 */

import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import {
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  truncateSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { installStubFfmpeg, STUB_JPEG_DATA_URI, STUB_PNG_DATA_URI } from "../imagegen/__tests__/stub-ffmpeg.ts";
import { CostTracker } from "../imagegen/cost-tracker.ts";
import { type ImageStorageConfig, sanitizeImageBasename, saveImage } from "../imagegen/image-storage.ts";
import {
  InvalidImageReferenceError,
  invalidImageReferenceToolPayload,
  MAX_INLINE_IMAGE_REQUEST_BYTES,
  MAX_LOCAL_IMAGE_REFERENCE_BYTES,
  redactImageReferenceForLog,
  resolveProviderImageReference,
} from "../imagegen/local-image-resolver.ts";
import { ImageModelRefusalError } from "../imagegen/openrouter-client.ts";
import { saveVideoData, type VideoStorageConfig } from "../imagegen/video-storage.ts";
import {
  buildEditedImagePayload,
  buildGeneratedImagePayload,
  buildGeneratedImageVariantsPayload,
  buildGeneratedVideoPayload,
  buildVideoFailurePayload,
  IMAGE_OUTPUT_DIRECTORY_PARAMETER_SCHEMA,
  imagegenServer,
  imageToolErrorPayload,
  isBrokeredBaseUrl,
  modelRefusalToolPayload,
  prepareEditImageParams,
  prepareGenerateImageParams,
  prepareGenerateVideoParams,
  prepareVideoOutputStorage,
  REFERENCE_IMAGES_PARAMETER_SCHEMA,
  resolveTaskTemporaryRoot,
  resolveTaskWorkspaceCwd,
} from "../mcp-imagegen.ts";

const TEST_IMAGES_DIR = join(import.meta.dir, "..", "..", "..", "artifacts", "test-images");
const TEST_VIDEOS_DIR = join(import.meta.dir, "..", "..", "..", "artifacts", "test-videos");
const TEST_RESOLVER_DIR = join(import.meta.dir, "..", "..", "..", "artifacts", "test-image-resolver");
const PNG_BYTES = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/p9sAAAAASUVORK5CYII=",
  "base64",
);
const JPEG_BYTES = Buffer.from("/9j/4AAQSkZJRg==", "base64");
const MP4_BYTES = new Uint8Array([
  0x00, 0x00, 0x00, 0x10, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d, 0x00, 0x00, 0x00, 0x00,
]);

const testStorageConfig: ImageStorageConfig = {
  storageDir: TEST_IMAGES_DIR,
  baseUrl: "http://localhost:3000/images",
};

const testVideoStorageConfig: VideoStorageConfig = {
  storageDir: TEST_VIDEOS_DIR,
  baseUrl: "http://localhost:3000/videos",
};

describe("local image reference resolver", () => {
  beforeEach(() => {
    rmSync(TEST_RESOLVER_DIR, { recursive: true, force: true });
    mkdirSync(join(TEST_RESOLVER_DIR, "images"), { recursive: true });
    writeFileSync(join(TEST_RESOLVER_DIR, "images", "source.png"), PNG_BYTES);
    writeFileSync(join(TEST_RESOLVER_DIR, "images", "mask.png"), PNG_BYTES);
    writeFileSync(join(TEST_RESOLVER_DIR, "images", "photo.jpg"), JPEG_BYTES);
    writeFileSync(join(TEST_RESOLVER_DIR, "images", "vector.svg"), "<svg><rect /></svg>");
    writeFileSync(join(TEST_RESOLVER_DIR, "images", "page.html"), "<!doctype html><html></html>");
  });

  afterEach(() => {
    rmSync(TEST_RESOLVER_DIR, { recursive: true, force: true });
  });

  test("converts workspace-relative image paths to provider-safe data URLs", async () => {
    const resolved = await resolveProviderImageReference("images/source.png", {
      cwd: TEST_RESOLVER_DIR,
      field: "image_url",
    });

    expect(resolved).toStartWith("data:image/png;base64,");
    expect(resolved).toContain(PNG_BYTES.toString("base64"));
  });

  test("converts cwd-absolute image paths under the workspace", async () => {
    const resolved = await resolveProviderImageReference(join(TEST_RESOLVER_DIR, "images", "source.png"), {
      cwd: TEST_RESOLVER_DIR,
      field: "image_url",
    });

    expect(resolved).toStartWith("data:image/png;base64,");
  });

  test("passes through HTTPS image URLs and image data URIs", async () => {
    await expect(
      resolveProviderImageReference("https://cdn.example.com/source.png?token=secret", {
        cwd: TEST_RESOLVER_DIR,
        field: "image_url",
      }),
    ).resolves.toBe("https://cdn.example.com/source.png?token=secret");
    await expect(
      resolveProviderImageReference("data:image/png;base64,abc==", {
        cwd: TEST_RESOLVER_DIR,
        field: "image_url",
      }),
    ).resolves.toBe("data:image/png;base64,abc==");
  });

  test("rejects traversal, file URLs, symlink escapes, missing files, and non-image files", async () => {
    const outsideDir = join(TEST_RESOLVER_DIR, "..", "outside-image-resolver");
    rmSync(outsideDir, { recursive: true, force: true });
    mkdirSync(outsideDir, { recursive: true });
    writeFileSync(join(outsideDir, "outside.png"), PNG_BYTES);
    symlinkSync(join(outsideDir, "outside.png"), join(TEST_RESOLVER_DIR, "images", "escape.png"));

    const cases = [
      "../outside.png",
      "file:///tmp/source.png",
      "images/escape.png",
      "images/missing.png",
      "images/vector.svg",
      "images/page.html",
    ];

    for (const input of cases) {
      await expect(
        resolveProviderImageReference(input, {
          cwd: TEST_RESOLVER_DIR,
          field: "image_url",
        }),
      ).rejects.toBeInstanceOf(InvalidImageReferenceError);
    }

    rmSync(outsideDir, { recursive: true, force: true });
  });

  test("rejects non-PNG local and data URI masks", async () => {
    await expect(
      resolveProviderImageReference("images/photo.jpg", {
        cwd: TEST_RESOLVER_DIR,
        field: "mask_url",
        requirePng: true,
      }),
    ).rejects.toMatchObject({ kind: "invalid_image_reference", reason: "mask_must_be_png" });
    await expect(
      resolveProviderImageReference("data:image/jpeg;base64,abc==", {
        cwd: TEST_RESOLVER_DIR,
        field: "mask_url",
        requirePng: true,
      }),
    ).rejects.toMatchObject({ kind: "invalid_image_reference", reason: "mask_must_be_png" });
  });

  test("rejects oversized local inputs before reading bytes", async () => {
    writeFileSync(join(TEST_RESOLVER_DIR, "images", "large.png"), Buffer.concat([PNG_BYTES, Buffer.alloc(4)]));

    await expect(
      resolveProviderImageReference("images/large.png", {
        cwd: TEST_RESOLVER_DIR,
        field: "image_url",
        maxBytes: PNG_BYTES.length + 1,
      }),
    ).rejects.toMatchObject({ kind: "invalid_image_reference", reason: "file_too_large" });
  });

  describe("one provider request's inline image budget", () => {
    const writePhoto = (name: string, bytes: number) => {
      const path = join(TEST_RESOLVER_DIR, "images", name);
      writeFileSync(path, PNG_BYTES);
      truncateSync(path, bytes);
    };
    const writeGif = (name: string, bytes: number) => {
      const path = join(TEST_RESOLVER_DIR, "images", name);
      writeFileSync(path, "GIF89a");
      truncateSync(path, bytes);
    };
    const encoded = (bytes: number) => "data:image/png;base64,".length + Math.ceil(bytes / 3) * 4;

    test("two photos each under the per-file cap but over the total are sent as smaller copies", async () => {
      // Prod 2026-11-03: references that each passed the file cap added up to
      // 20-22 MB once encoded, and the agent was told to shrink them by hand.
      // The stub ffmpeg answers every copy with a tiny image; real ffmpeg runs
      // in inline-image-fit.test.ts.
      const restore = installStubFfmpeg();
      try {
        writePhoto("room.png", 8_000_000);
        writePhoto("rug (1).png", 8_000_000);
        const original = readFileSync(join(TEST_RESOLVER_DIR, "images", "room.png"));

        const fitted = await prepareGenerateImageParams(
          { prompt: "Swap the rug", aspect_ratio: "1:1", reference_images: ["images/room.png", "images/rug (1).png"] },
          TEST_RESOLVER_DIR,
        );

        const sent = fitted.reference_images ?? [];
        // The fixture PNG declares an alpha channel, so its copy stays PNG.
        expect(sent[0]).toBe(STUB_PNG_DATA_URI);
        expect(sent[1]?.length).toBe(encoded(8_000_000));
        expect(sent.reduce((sum, url) => sum + url.length, 0)).toBeLessThanOrEqual(MAX_INLINE_IMAGE_REQUEST_BYTES);
        // The originals in the workspace are never rewritten.
        expect(readFileSync(join(TEST_RESOLVER_DIR, "images", "room.png")).equals(original)).toBe(true);
      } finally {
        restore();
      }
    });

    test("images Studio cannot make smaller copies of are still refused with sizes and a fix", async () => {
      // Prod 2026-10-22: two large photos became a 29,942,129-byte body and the
      // provider answered a raw 413. GIFs are counted but never re-encoded.
      writeGif("room.gif", 8_000_000);
      writeGif("rug (1).gif", 8_000_000);
      expect(encoded(8_000_000) * 2).toBeGreaterThan(MAX_INLINE_IMAGE_REQUEST_BYTES);

      const rejected = await prepareGenerateImageParams(
        { prompt: "Swap the rug", aspect_ratio: "1:1", reference_images: ["images/room.gif", "images/rug (1).gif"] },
        TEST_RESOLVER_DIR,
      ).catch((err: unknown) => err);
      expect(rejected).toBeInstanceOf(InvalidImageReferenceError);
      const payload = invalidImageReferenceToolPayload(rejected as InvalidImageReferenceError);
      expect(payload).toMatchObject({
        error_kind: "invalid_image_reference",
        field: "reference_images",
        reason: "request_too_large",
      });
      expect(payload.hint).toContain("images/room.gif: 10.7 MB");
      expect(payload.hint).toContain("images/rug (1).gif: 10.7 MB");
      expect(payload.hint).toContain("21.3 MB");
      expect(payload.hint).toContain("19.0 MB");
      expect(payload.hint).toContain("ffmpeg");
    });

    test("an HTTPS reference beside a large photo is sent as a URL and does not count", async () => {
      writePhoto("room.png", 8_000_000);
      const fits = await prepareGenerateImageParams(
        {
          prompt: "Swap the rug",
          aspect_ratio: "1:1",
          reference_images: ["images/room.png", "https://cdn.example.com/rug.png"],
        },
        TEST_RESOLVER_DIR,
      );
      expect(fits.reference_images?.[0]?.length).toBe(encoded(8_000_000));
      expect(fits.reference_images?.[1]).toBe("https://cdn.example.com/rug.png");
    });

    test("an edit counts the image and its mask together", async () => {
      writePhoto("room.png", 8_000_000);
      writePhoto("mask.png", 8_000_000);
      await expect(
        prepareEditImageParams(
          { image_url: "images/room.png", instruction: "warmer", mask_url: "images/mask.png" },
          TEST_RESOLVER_DIR,
        ),
      ).rejects.toMatchObject({ field: "image_url", reason: "request_too_large" });
    });

    test("the per-file cap alone keeps a single image, such as a video first frame, inside one request", async () => {
      expect(Math.ceil(MAX_LOCAL_IMAGE_REFERENCE_BYTES / 3) * 4 + 64).toBeLessThanOrEqual(
        MAX_INLINE_IMAGE_REQUEST_BYTES,
      );
      writePhoto("frame.png", MAX_LOCAL_IMAGE_REFERENCE_BYTES);
      await expect(
        prepareGenerateVideoParams({ prompt: "Animate" }, "images/frame.png", TEST_RESOLVER_DIR),
      ).resolves.toMatchObject({ firstFrameUrl: expect.stringMatching(/^data:image\/png;base64,/) });
    });

    test("an AVIF reference reaches every image and video tool as a copy the model accepts", async () => {
      // Prod 2026-11-04/09: `data:image/avif` failed every call with a provider 400.
      // The stub ffmpeg answers with a tiny JPEG; real AVIF decoding runs in
      // inline-image-fit.test.ts.
      const restore = installStubFfmpeg();
      try {
        writeFileSync(
          join(TEST_RESOLVER_DIR, "images", "style reference3d .avif"),
          Buffer.concat([Buffer.from([0, 0, 0, 0x1c]), Buffer.from("ftypavif\0\0\0\0avifmif1miaf")]),
        );

        const generate = await prepareGenerateImageParams(
          { prompt: "In this style", aspect_ratio: "1:1", reference_images: ["images/style reference3d .avif"] },
          TEST_RESOLVER_DIR,
        );
        const edit = await prepareEditImageParams(
          { image_url: "images/style reference3d .avif", instruction: "warmer" },
          TEST_RESOLVER_DIR,
        );
        const video = await prepareGenerateVideoParams(
          { prompt: "Animate" },
          "images/style reference3d .avif",
          TEST_RESOLVER_DIR,
        );

        expect(generate.reference_images).toEqual([STUB_JPEG_DATA_URI]);
        expect(edit.image_url).toBe(STUB_JPEG_DATA_URI);
        expect(video.firstFrameUrl).toBe(STUB_JPEG_DATA_URI);
      } finally {
        restore();
      }
    });

    test("data URI references are counted and labelled without echoing their bytes", async () => {
      const dataUri = `data:image/png;base64,${"A".repeat(MAX_INLINE_IMAGE_REQUEST_BYTES / 2)}`;
      const rejected = await prepareGenerateImageParams(
        {
          prompt: "Swap",
          aspect_ratio: "1:1",
          reference_images: ["https://cdn.example.com/rug.png", dataUri, dataUri],
        },
        TEST_RESOLVER_DIR,
      ).catch((err: unknown) => err);
      expect(rejected).toMatchObject({ reason: "request_too_large" });
      expect((rejected as InvalidImageReferenceError).hint).toContain(
        "reference 2 (data URI): 9.5 MB, reference 3 (data URI): 9.5 MB",
      );
      expect((rejected as InvalidImageReferenceError).hint).not.toContain("AAAA");
    });
  });

  test("an oversized single file names its size and how to shrink it", async () => {
    writeFileSync(join(TEST_RESOLVER_DIR, "images", "huge.png"), PNG_BYTES);
    truncateSync(join(TEST_RESOLVER_DIR, "images", "huge.png"), 21_000_000);
    const rejected = await resolveProviderImageReference("images/huge.png", {
      cwd: TEST_RESOLVER_DIR,
      field: "reference_images",
    }).catch((err: unknown) => err);
    expect(rejected).toMatchObject({ reason: "file_too_large" });
    expect((rejected as InvalidImageReferenceError).hint).toContain(
      "images/huge.png: 21.0 MB; one image may be at most 14.0 MB",
    );
    expect((rejected as InvalidImageReferenceError).hint).toContain("ffmpeg");
  });

  test("prepares MCP params with resolved edit and reference image inputs", async () => {
    const generateParams = await prepareGenerateImageParams(
      {
        prompt: "Use the brand photo",
        aspect_ratio: "1:1",
        reference_images: ["images/source.png", "https://cdn.example.com/ref.png"],
      },
      TEST_RESOLVER_DIR,
    );
    expect(generateParams.reference_images?.[0]).toStartWith("data:image/png;base64,");
    expect(generateParams.reference_images?.[1]).toBe("https://cdn.example.com/ref.png");

    const editParams = await prepareEditImageParams(
      { image_url: "images/source.png", instruction: "brighten", mask_url: "images/mask.png" },
      TEST_RESOLVER_DIR,
    );
    expect(editParams.image_url).toStartWith("data:image/png;base64,");
    expect(editParams.mask_url).toStartWith("data:image/png;base64,");

    const localVideoParams = await prepareGenerateVideoParams(
      { prompt: "Animate the source image", seconds: 6, size: "1920x1080" },
      "images/source.png",
      TEST_RESOLVER_DIR,
    );
    expect(localVideoParams.firstFrameUrl).toStartWith("data:image/png;base64,");
    expect(localVideoParams.firstFrameUrl).toContain(PNG_BYTES.toString("base64"));

    await expect(
      prepareGenerateVideoParams({ prompt: "Animate HTTPS" }, "https://cdn.example.com/source.png", TEST_RESOLVER_DIR),
    ).resolves.toMatchObject({ firstFrameUrl: "https://cdn.example.com/source.png" });
    await expect(
      prepareGenerateVideoParams({ prompt: "Animate data" }, "data:image/png;base64,abc==", TEST_RESOLVER_DIR),
    ).resolves.toMatchObject({ firstFrameUrl: "data:image/png;base64,abc==" });
  });

  test("redacts data URIs and local paths from log metadata", () => {
    expect(redactImageReferenceForLog("data:image/png;base64,secret")).toBe("image/png;base64,<redacted>");
    expect(redactImageReferenceForLog("images/source.png")).toBe("<local-image-reference>");
    expect(redactImageReferenceForLog("https://cdn.example.com/source.png?token=secret")).toBe(
      "https://cdn.example.com/source.png",
    );
  });
});

describe("image references in the turn's own temporary folder", () => {
  // The production layout: the project tree and every chat's `$TMPDIR` side by side under artifacts/.
  let artifacts: string;
  let workspace: string;
  let temporaryRoot: string;
  let otherSessionRoot: string;
  const SESSION = "e3591b9c-d7bb-4a1c-ac8b-b4faea18c21d";
  const OTHER_SESSION = "0b0b0b0b-1111-4222-8333-444444444444";

  beforeEach(() => {
    artifacts = join(mkdtempSync(join(tmpdir(), "image-ref-scratch-")), "artifacts");
    workspace = join(artifacts, "projects", "11111111-2222-4333-8444-555555555555");
    temporaryRoot = join(artifacts, ".somic-agent-turns", SESSION);
    otherSessionRoot = join(artifacts, ".somic-agent-turns", OTHER_SESSION);
    mkdirSync(join(workspace, "images"), { recursive: true });
    mkdirSync(temporaryRoot, { recursive: true });
    mkdirSync(otherSessionRoot, { recursive: true });
    writeFileSync(join(workspace, "images", "source.png"), PNG_BYTES);
    writeFileSync(join(temporaryRoot, "hand-mask.png"), PNG_BYTES);
    writeFileSync(join(temporaryRoot, "notes.txt"), "not an image");
    writeFileSync(join(otherSessionRoot, "their-mask.png"), PNG_BYTES);
  });

  afterEach(() => {
    rmSync(join(artifacts, ".."), { recursive: true, force: true });
  });

  test("reads a mask the agent wrote under its own $TMPDIR, by the full path its prompt names", async () => {
    const editParams = await prepareEditImageParams(
      {
        image_url: "images/source.png",
        instruction: "close the hand",
        mask_url: join(temporaryRoot, "hand-mask.png"),
      },
      workspace,
      temporaryRoot,
    );

    expect(editParams.mask_url).toBe(`data:image/png;base64,${PNG_BYTES.toString("base64")}`);
    expect(editParams.image_url).toStartWith("data:image/png;base64,");
  });

  test("reads $TMPDIR references and video first frames through the same resolver", async () => {
    const generateParams = await prepareGenerateImageParams(
      { prompt: "match the hand", aspect_ratio: "1:1", reference_images: [join(temporaryRoot, "hand-mask.png")] },
      workspace,
      temporaryRoot,
    );
    expect(generateParams.reference_images?.[0]).toStartWith("data:image/png;base64,");

    const videoParams = await prepareGenerateVideoParams(
      { prompt: "animate it" },
      join(temporaryRoot, "hand-mask.png"),
      workspace,
      temporaryRoot,
    );
    expect(videoParams.firstFrameUrl).toStartWith("data:image/png;base64,");
  });

  test("refuses another chat's temporary folder, escapes, and absolute paths elsewhere", async () => {
    const outside = join(artifacts, "..", "outside.png");
    writeFileSync(outside, PNG_BYTES);
    symlinkSync(join(otherSessionRoot, "their-mask.png"), join(temporaryRoot, "link-to-other.png"));
    symlinkSync(otherSessionRoot, join(temporaryRoot, "other-folder"));

    const cases: Array<[string, string]> = [
      [join(otherSessionRoot, "their-mask.png"), "outside_workspace"],
      [`${temporaryRoot}/../${OTHER_SESSION}/their-mask.png`, "path_traversal"],
      [join(temporaryRoot, "link-to-other.png"), "outside_workspace"],
      [join(temporaryRoot, "other-folder", "their-mask.png"), "outside_workspace"],
      [outside, "outside_workspace"],
      ["/etc/hostname", "outside_workspace"],
      [join(artifacts, ".somic-agent-turns"), "outside_workspace"],
      [join(temporaryRoot, "notes.txt"), "unsupported_image_type"],
      [join(temporaryRoot, "missing.png"), "missing_file"],
    ];
    for (const [input, reason] of cases) {
      await expect(
        resolveProviderImageReference(input, { cwd: workspace, temporaryRoot, field: "mask_url", requirePng: true }),
      ).rejects.toMatchObject({ kind: "invalid_image_reference", reason });
    }
  });

  test("refuses what Studio keeps for itself inside $TMPDIR, while the agent's own files there stay readable", async () => {
    const cursorHome = join(temporaryRoot, "cursor-home-0b0b0b0b-1111-4222-8333-444444444444");
    const owned = [
      join(temporaryRoot, "provider-state", "claude", "x.png"),
      join(temporaryRoot, "provider-output", "x.png"),
      join(temporaryRoot, ".claude", "x.png"),
      join(temporaryRoot, ".claude.json"),
      join(temporaryRoot, ".somic-thin-mcp-1.json"),
      join(temporaryRoot, "workspace-apps.json"),
      join(cursorHome, ".cursor", "x.png"),
    ];
    for (const path of owned) {
      mkdirSync(join(path, ".."), { recursive: true });
      writeFileSync(path, PNG_BYTES);
    }
    mkdirSync(join(cursorHome, "tmp"), { recursive: true });
    writeFileSync(join(cursorHome, "tmp", "cursor-mask.png"), PNG_BYTES);
    writeFileSync(join(temporaryRoot, "provider-state-notes.png"), PNG_BYTES);

    for (const input of owned) {
      const rejected = await resolveProviderImageReference(input, {
        cwd: workspace,
        temporaryRoot,
        field: "image_url",
      }).catch((err: unknown) => err);
      expect(rejected, input).toMatchObject({ reason: "outside_workspace" });
      expect((rejected as InvalidImageReferenceError).hint, input).toContain("a folder Studio keeps for itself");
    }
    for (const input of [join(cursorHome, "tmp", "cursor-mask.png"), join(temporaryRoot, "provider-state-notes.png")]) {
      await expect(
        resolveProviderImageReference(input, { cwd: workspace, temporaryRoot, field: "image_url" }),
        input,
      ).resolves.toStartWith("data:image/png;base64,");
    }
  });

  test("a backslash is refused before any folder rule, so it cannot hide provider-state from the deny list", async () => {
    mkdirSync(join(temporaryRoot, "provider-state", "claude"), { recursive: true });
    writeFileSync(join(temporaryRoot, "provider-state", "claude", "secret.png"), PNG_BYTES);

    for (const input of [
      `${temporaryRoot}/provider-state\\claude\\secret.png`,
      `${temporaryRoot}\\provider-state/claude/secret.png`,
      "images\\source.png",
    ]) {
      const rejected = await resolveProviderImageReference(input, {
        cwd: workspace,
        temporaryRoot,
        field: "image_url",
      }).catch((err: unknown) => err);
      expect(rejected, input).toMatchObject({ reason: "path_traversal" });
      expect((rejected as InvalidImageReferenceError).hint, input).toContain("use `/` between folders");
    }
  });

  test("a folder link to nowhere is named as a missing file, not as a link the agent made", async () => {
    symlinkSync(join(artifacts, "gone"), join(temporaryRoot, "dangling"));

    await expect(
      resolveProviderImageReference(join(temporaryRoot, "dangling", "mask.png"), {
        cwd: workspace,
        temporaryRoot,
        field: "mask_url",
      }),
    ).rejects.toMatchObject({ reason: "missing_file" });
  });

  test("a symlink in the agent's own folder or the workspace cannot lead into provider-state", async () => {
    mkdirSync(join(temporaryRoot, "provider-state", "codex"), { recursive: true });
    writeFileSync(join(temporaryRoot, "provider-state", "codex", "avatar.png"), PNG_BYTES);
    symlinkSync(join(temporaryRoot, "provider-state", "codex", "avatar.png"), join(temporaryRoot, "innocent.png"));
    symlinkSync(join(temporaryRoot, "provider-state"), join(temporaryRoot, "state-folder"));
    symlinkSync(join(temporaryRoot, "provider-state", "codex", "avatar.png"), join(workspace, "images", "linked.png"));

    for (const input of [
      join(temporaryRoot, "innocent.png"),
      join(temporaryRoot, "state-folder", "codex", "avatar.png"),
      "images/linked.png",
      join(workspace, "images", "linked.png"),
    ]) {
      await expect(
        resolveProviderImageReference(input, { cwd: workspace, temporaryRoot, field: "image_url" }),
        input,
      ).rejects.toMatchObject({ reason: "outside_workspace" });
    }
  });

  test("Studio's folders stay refused even when the workspace root would contain them", async () => {
    mkdirSync(join(temporaryRoot, "provider-state"), { recursive: true });
    writeFileSync(join(temporaryRoot, "provider-state", "avatar.png"), PNG_BYTES);

    await expect(
      resolveProviderImageReference(`.somic-agent-turns/${SESSION}/provider-state/avatar.png`, {
        cwd: artifacts,
        temporaryRoot,
        field: "image_url",
      }),
    ).rejects.toMatchObject({ reason: "outside_workspace" });
    await expect(
      resolveProviderImageReference(`.somic-agent-turns/${SESSION}/hand-mask.png`, {
        cwd: artifacts,
        temporaryRoot,
        field: "image_url",
      }),
    ).resolves.toStartWith("data:image/png;base64,");
  });

  test("a relative path still starts at the workspace root, never at $TMPDIR", async () => {
    await expect(
      resolveProviderImageReference("hand-mask.png", { cwd: workspace, temporaryRoot, field: "mask_url" }),
    ).rejects.toMatchObject({ reason: "missing_file" });
    await expect(
      resolveProviderImageReference("images/source.png", { cwd: workspace, temporaryRoot, field: "image_url" }),
    ).resolves.toStartWith("data:image/png;base64,");
  });

  test("without a server-set temporary folder the workspace is still the only local root", async () => {
    const rejected = await resolveProviderImageReference(join(temporaryRoot, "hand-mask.png"), {
      cwd: workspace,
      field: "mask_url",
    }).catch((err: unknown) => err);

    expect(rejected).toMatchObject({ reason: "outside_workspace" });
    expect((rejected as InvalidImageReferenceError).hint).toBe(
      "Use an HTTPS URL, an image/png data URI, or a PNG path relative to the workspace root for masks.",
    );
  });

  test("a temporary folder that is missing or not a plain absolute path admits nothing", async () => {
    for (const configured of [join(artifacts, ".somic-agent-turns", "missing"), "relative/tmp", `${temporaryRoot}/`]) {
      await expect(
        resolveProviderImageReference(join(temporaryRoot, "hand-mask.png"), {
          cwd: workspace,
          temporaryRoot: configured,
          field: "image_url",
        }),
      ).rejects.toMatchObject({ reason: "outside_workspace" });
      // A folder that admits nothing is never offered to the agent in a hint either.
      for (const input of [join(temporaryRoot, "hand-mask.png"), "images/missing.png", "data:image/gif;base64,R0lG"]) {
        const rejected = await resolveProviderImageReference(input, {
          cwd: workspace,
          temporaryRoot: configured,
          field: "mask_url",
          requirePng: true,
        }).catch((err: unknown) => err);
        expect((rejected as InvalidImageReferenceError).hint, `${configured} ${input}`).not.toContain("$TMPDIR");
      }
    }
  });

  test("a hard link is refused wherever it is, so it cannot carry a provider-state file out under another name", async () => {
    mkdirSync(join(temporaryRoot, "provider-state", "codex"), { recursive: true });
    writeFileSync(join(temporaryRoot, "provider-state", "codex", "avatar.png"), PNG_BYTES);
    linkSync(join(temporaryRoot, "provider-state", "codex", "avatar.png"), join(temporaryRoot, "innocent.png"));
    linkSync(join(workspace, "images", "source.png"), join(workspace, "images", "source-alias.png"));

    for (const input of [join(temporaryRoot, "innocent.png"), "images/source-alias.png", "images/source.png"]) {
      await expect(
        resolveProviderImageReference(input, { cwd: workspace, temporaryRoot, field: "image_url" }),
        input,
      ).rejects.toMatchObject({ reason: "outside_workspace" });
    }
  });

  test("tells the agent its $TMPDIR files are accepted when a refusal happens", async () => {
    const rejected = await resolveProviderImageReference(join(otherSessionRoot, "their-mask.png"), {
      cwd: workspace,
      temporaryRoot,
      field: "mask_url",
    }).catch((err: unknown) => err);

    expect(invalidImageReferenceToolPayload(rejected as InvalidImageReferenceError)).toEqual({
      error: "Invalid image reference for mask_url: outside_workspace",
      error_kind: "invalid_image_reference",
      field: "mask_url",
      reason: "outside_workspace",
      hint: "Use an HTTPS URL, an image/png data URI, or a PNG path relative to the workspace root, or the full path of a file you wrote under `$TMPDIR` for masks.",
    });
  });

  test("the tool process reads the folder only from its server-set env", () => {
    expect(resolveTaskTemporaryRoot({ SOMIC_TASK_TMPDIR: temporaryRoot })).toBe(temporaryRoot);
    expect(resolveTaskTemporaryRoot({ SOMIC_TASK_TMPDIR: "  " })).toBeUndefined();
    expect(resolveTaskTemporaryRoot({ TMPDIR: "/tmp", HOME: temporaryRoot })).toBeUndefined();
  });
});

describe("image-storage", () => {
  beforeEach(() => {
    mkdirSync(TEST_IMAGES_DIR, { recursive: true });
  });

  afterEach(() => {
    try {
      rmSync(TEST_IMAGES_DIR, { recursive: true, force: true });
    } catch {
      // Ignore cleanup errors
    }
  });

  describe("saveImage", () => {
    test("sanitizes descriptive basenames to lowercase ASCII kebab case", () => {
      expect(sanitizeImageBasename("  Crème brûlée — Hero.PNG  ")).toBe("creme-brulee-hero");
      expect(sanitizeImageBasename("../../Launch / Hero")).toBe("launch-hero");
      expect(sanitizeImageBasename("Привіт 👋")).toBeUndefined();
    });

    test("uses a descriptive basename while keeping the MIME-derived extension", async () => {
      const result = await saveImage("data:image/jpeg;base64,/9j/4AAQSkZJRg==", testStorageConfig, {
        basename: "Campaign Hero.PNG",
      });

      expect(result.id).toBe("campaign-hero");
      expect(result.path).toEndWith("campaign-hero.jpg");
      expect(result.url).toEndWith("campaign-hero.jpg");
    });

    test("deduplicates descriptive basenames without overwriting existing files", async () => {
      const imageData = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUg==";
      const [first, second, third] = await Promise.all([
        saveImage(imageData, testStorageConfig, { basename: "Launch Hero" }),
        saveImage(imageData, testStorageConfig, { basename: "Launch Hero" }),
        saveImage(imageData, testStorageConfig, { basename: "Launch Hero" }),
      ]);

      expect(new Set([first.id, second.id, third.id])).toEqual(
        new Set(["launch-hero", "launch-hero-2", "launch-hero-3"]),
      );
    });

    test("falls back to the existing random id for an invalid basename", async () => {
      const result = await saveImage("data:image/png;base64,iVBORw0KGgoAAAANSUhEUg==", testStorageConfig, {
        basename: "🎨 Привіт",
      });

      expect(result.id).toMatch(/^img-/);
    });

    test("saves base64 data URI and returns metadata", async () => {
      const imageData = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUg==";
      const result = await saveImage(imageData, testStorageConfig);

      expect(result.id).toBeDefined();
      expect(result.id).toMatch(/^img-/);
      expect(result.url).toContain("http://localhost:3000/images/");
      expect(result.path).toBeDefined();
      expect(result.size_bytes).toBeGreaterThan(0);
      expect(result.created_at).toBeDefined();
    });

    test("writes file to disk", async () => {
      const imageData = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUg==";
      const result = await saveImage(imageData, testStorageConfig);

      const file = Bun.file(result.path);
      const exists = await file.exists();
      expect(exists).toBe(true);
    });

    test("handles JPEG data URIs", async () => {
      const imageData = "data:image/jpeg;base64,/9j/4AAQSkZJRg==";
      const result = await saveImage(imageData, testStorageConfig);

      expect(result.path).toContain(".jpg");
    });

    test("handles raw base64 as PNG", async () => {
      const imageData = "iVBORw0KGgoAAAANSUhEUg==";
      const result = await saveImage(imageData, testStorageConfig);

      expect(result.path).toContain(".png");
    });

    test("generates unique image IDs", async () => {
      const imageData = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUg==";
      const result1 = await saveImage(imageData, testStorageConfig);
      const result2 = await saveImage(imageData, testStorageConfig);

      expect(result1.id).not.toBe(result2.id);
    });

    test("throws on empty data", async () => {
      await expect(saveImage("", testStorageConfig)).rejects.toThrow("Image data cannot be empty");
    });

    test("uses file:// URL with default-style config", async () => {
      const localConfig: ImageStorageConfig = {
        storageDir: TEST_IMAGES_DIR,
        baseUrl: "file://",
      };
      const imageData = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUg==";
      const result = await saveImage(imageData, localConfig);

      expect(result.url).toStartWith("file://");
    });

    test("keeps creating the storage directory for legacy unverified configs", async () => {
      const legacyStorageDir = join(TEST_IMAGES_DIR, "legacy-nested");
      const result = await saveImage("data:image/png;base64,iVBORw0KGgoAAAANSUhEUg==", {
        storageDir: legacyStorageDir,
        baseUrl: "images",
      });

      expect(result.path).toStartWith(legacyStorageDir);
      expect(await Bun.file(result.path).exists()).toBe(true);
    });
  });
});

describe("imagegen MCP input contracts", () => {
  test("reference_images drops null slots instead of refusing the call", () => {
    // Production: `reference_images: [null]` was refused with
    // "expected string, received null at reference_images[0]".
    expect(REFERENCE_IMAGES_PARAMETER_SCHEMA.parse([null])).toEqual([]);
    expect(REFERENCE_IMAGES_PARAMETER_SCHEMA.parse(["images/room.png", null])).toEqual(["images/room.png"]);
    expect(REFERENCE_IMAGES_PARAMETER_SCHEMA.parse(["images/room.png"])).toEqual(["images/room.png"]);
    expect(REFERENCE_IMAGES_PARAMETER_SCHEMA.parse(undefined)).toBeUndefined();

    expect(REFERENCE_IMAGES_PARAMETER_SCHEMA.safeParse([42]).success).toBe(false);
    expect(REFERENCE_IMAGES_PARAMETER_SCHEMA.safeParse(["a", "b", "c", "d"]).success).toBe(false);
  });

  test("output_dir and first_frame are exposed and rejected before provider calls", async () => {
    expect(IMAGE_OUTPUT_DIRECTORY_PARAMETER_SCHEMA.safeParse(undefined).success).toBe(true);
    expect(IMAGE_OUTPUT_DIRECTORY_PARAMETER_SCHEMA.safeParse("src/assets/img").success).toBe(true);
    expect(IMAGE_OUTPUT_DIRECTORY_PARAMETER_SCHEMA.safeParse(123).success).toBe(false);

    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "imagegen-contract-test", version: "1.0.0" });
    const originalFetch = globalThis.fetch;
    const originalTaskCwd = process.env.SOMIC_TASK_CWD;
    const outsideDir = join(TEST_RESOLVER_DIR, "..", "outside-video-frame-resolver");
    rmSync(TEST_RESOLVER_DIR, { recursive: true, force: true });
    rmSync(outsideDir, { recursive: true, force: true });
    mkdirSync(join(TEST_RESOLVER_DIR, "images"), { recursive: true });
    mkdirSync(outsideDir, { recursive: true });
    writeFileSync(join(TEST_RESOLVER_DIR, "images", "vector.svg"), "<svg><rect /></svg>");
    writeFileSync(join(outsideDir, "outside.png"), PNG_BYTES);
    symlinkSync(join(outsideDir, "outside.png"), join(TEST_RESOLVER_DIR, "images", "escape.png"));
    const oversizedPath = join(TEST_RESOLVER_DIR, "images", "oversized.png");
    writeFileSync(oversizedPath, PNG_BYTES);
    truncateSync(oversizedPath, MAX_LOCAL_IMAGE_REFERENCE_BYTES + 1);
    process.env.SOMIC_TASK_CWD = TEST_RESOLVER_DIR;
    let providerCalls = 0;
    globalThis.fetch = (async () => {
      providerCalls++;
      return new Response("unexpected provider call", { status: 500 });
    }) as unknown as typeof fetch;

    try {
      await imagegenServer.connect(serverTransport);
      await client.connect(clientTransport);

      const tools = await client.listTools();
      for (const toolName of ["generate_image", "edit_image", "generate_video"]) {
        const tool = tools.tools.find((candidate) => candidate.name === toolName);
        expect(tool?.inputSchema.properties).toHaveProperty("output_dir");
      }
      const generateImageTool = tools.tools.find((candidate) => candidate.name === "generate_image");
      expect(generateImageTool?.inputSchema.properties).toHaveProperty("basename");
      // The advertised schema admits the null slots the parser drops, so the model is never told otherwise.
      expect(generateImageTool?.inputSchema.properties?.reference_images).toMatchObject({
        type: "array",
        items: { type: ["string", "null"] },
      });
      expect(generateImageTool?.description).toContain("server-configured allowed model ids");
      expect(generateImageTool?.description).not.toContain("CURSOR_IMAGE_MODEL_NOT_ALLOWED");
      expect(
        tools.tools.find((candidate) => candidate.name === "edit_image")?.inputSchema.properties,
      ).not.toHaveProperty("basename");
      const generateVideoTool = tools.tools.find((candidate) => candidate.name === "generate_video");
      expect(generateVideoTool?.inputSchema.properties).toHaveProperty("first_frame");

      const calls = [
        client.callTool({
          name: "generate_image",
          arguments: { prompt: "hero", output_dir: "../outside/images" },
        }),
        client.callTool({
          name: "edit_image",
          arguments: {
            image_url: "https://cdn.example.com/source.png",
            instruction: "brighten",
            output_dir: "../outside/images",
          },
        }),
        client.callTool({
          name: "generate_video",
          arguments: { prompt: "hero motion", output_dir: "../outside/videos" },
        }),
      ];
      for (const result of await Promise.all(calls)) {
        expect(result.isError).toBe(true);
        const text = Array.isArray(result.content)
          ? result.content.find((part): part is { type: "text"; text: string } =>
              Boolean(
                part &&
                  typeof part === "object" &&
                  "type" in part &&
                  part.type === "text" &&
                  "text" in part &&
                  typeof part.text === "string",
              ),
            )
          : undefined;
        expect(text ? JSON.parse(text.text) : null).toMatchObject({
          error_kind: "invalid_image_output_directory",
          reason: "invalid_path",
        });
      }

      const invalidFirstFrames = [
        ["../outside.png", "path_traversal"],
        ["images/missing.png", "missing_file"],
        ["images/escape.png", "outside_workspace"],
        ["images/vector.svg", "unsupported_image_type"],
        ["images/oversized.png", "file_too_large"],
      ] as const;
      for (const [firstFrame, reason] of invalidFirstFrames) {
        const result = await client.callTool({
          name: "generate_video",
          arguments: {
            prompt: "Animate the workspace image",
            model: "bytedance/seedance-2.0-fast",
            first_frame: firstFrame,
          },
        });
        expect(result.isError).toBe(true);
        const text = Array.isArray(result.content)
          ? result.content.find((part): part is { type: "text"; text: string } =>
              Boolean(
                part &&
                  typeof part === "object" &&
                  "type" in part &&
                  part.type === "text" &&
                  "text" in part &&
                  typeof part.text === "string",
              ),
            )
          : undefined;
        expect(text ? JSON.parse(text.text) : null).toMatchObject({
          error_kind: "invalid_image_reference",
          field: "first_frame",
          reason,
        });
        // The agent never sees the worker's environment, so a hint names the workspace root, never SOMIC_TASK_CWD.
        expect(text?.text).not.toContain("SOMIC_TASK_CWD");
        if (reason === "missing_file") {
          // Two chats (06–07.11) got a bare missing_file with up to three references sent.
          expect(text ? JSON.parse(text.text).hint : null).toBe(
            '"images/missing.png" is not a file in the workspace. Use an HTTPS URL, an image data URI, or an image path relative to the workspace root, such as the `workspace_path` an earlier image tool returned.',
          );
        }
      }
      expect(providerCalls).toBe(0);
    } finally {
      globalThis.fetch = originalFetch;
      if (originalTaskCwd === undefined) delete process.env.SOMIC_TASK_CWD;
      else process.env.SOMIC_TASK_CWD = originalTaskCwd;
      await client.close();
      await imagegenServer.close();
      rmSync(TEST_RESOLVER_DIR, { recursive: true, force: true });
      rmSync(outsideDir, { recursive: true, force: true });
    }
  });

  test("image, edit, and variant results preserve custom-directory URLs", () => {
    const first = {
      url: "src/assets/img/img-first.png",
      image_id: "img-first",
      path: "/tmp/workspace/src/assets/img/img-first.png",
      size_bytes: 11,
      model: "google/gemini-3.1-flash-image",
      cost_usd: 0.01,
      created_at: "2026-07-27T00:00:00.000Z",
    };
    const second = {
      ...first,
      url: "src/assets/img/img-second.png",
      image_id: "img-second",
      path: "/tmp/workspace/src/assets/img/img-second.png",
    };

    expect(buildGeneratedImagePayload(first)).toMatchObject({
      path: first.path,
      url: first.url,
      workspace_path: first.url,
    });
    expect(buildGeneratedImageVariantsPayload([first, second], 2, [])).toMatchObject({
      variants: [
        { path: first.path, url: first.url, workspace_path: first.url },
        { path: second.path, url: second.url, workspace_path: second.url },
      ],
      requested_n: 2,
      returned_n: 2,
    });

    expect(
      buildEditedImagePayload(
        {
          id: "img-edited",
          url: "src/assets/img/img-edited.png",
          path: "/tmp/workspace/src/assets/img/img-edited.png",
          extension: "png",
          mime_type: "image/png",
          size_bytes: 12,
          created_at: "2026-07-27T00:00:00.000Z",
        },
        {
          model: "google/gemini-3.1-flash-image",
          costUsd: 0.02,
          sourceImage: "<local-image-reference>",
          instruction: "brighten",
        },
      ),
    ).toMatchObject({
      path: "/tmp/workspace/src/assets/img/img-edited.png",
      url: "src/assets/img/img-edited.png",
      workspace_path: "src/assets/img/img-edited.png",
    });
  });

  test("completed video URLs use the canonical custom directory and preserve the videos default", async () => {
    const workspace = mkdtempSync(join(tmpdir(), "imagegen-video-output-"));
    try {
      const customConfig = await prepareVideoOutputStorage("public/media", workspace);
      const defaultConfig = await prepareVideoOutputStorage(undefined, workspace);
      const customVideo = await saveVideoData(MP4_BYTES, "https://openrouter.ai/video.mp4", customConfig);
      const defaultVideo = await saveVideoData(MP4_BYTES, "https://openrouter.ai/video.mp4", defaultConfig);

      expect(customVideo.url).toMatch(/^public\/media\/vid-.*\.mp4$/);
      expect(defaultVideo.url).toMatch(/^videos\/vid-.*\.mp4$/);
      expect(
        buildGeneratedVideoPayload(
          customVideo,
          {
            video_data: new Uint8Array([1, 2, 3, 4]).buffer,
            source_url: customVideo.source_url,
            job_id: "job-test",
            generation_id: "generation-test",
            model: "google/veo-3.1-lite",
            cost_usd: 0.2,
            latency_ms: 1_000,
            duration_seconds: 4,
            submit_count: 1,
            poll_count: 2,
          },
          0.2,
        ),
      ).toMatchObject({ url: customVideo.url });
    } finally {
      rmSync(workspace, { recursive: true, force: true });
    }
  });
});

describe("video-storage", () => {
  beforeEach(() => {
    mkdirSync(TEST_VIDEOS_DIR, { recursive: true });
  });

  afterEach(() => {
    try {
      rmSync(TEST_VIDEOS_DIR, { recursive: true, force: true });
    } catch {
      // Ignore cleanup errors
    }
  });

  test("saves downloaded video bytes and returns metadata", async () => {
    const result = await saveVideoData(MP4_BYTES, "https://openrouter.ai/video.mp4", testVideoStorageConfig);

    expect(result.id).toMatch(/^vid-/);
    expect(result.url).toContain("http://localhost:3000/videos/");
    expect(result.path).toEndWith(".mp4");
    expect(result.size_bytes).toBe(MP4_BYTES.byteLength);
    expect(result.source_url).toBe("https://openrouter.ai/video.mp4");
    expect(await Bun.file(result.path).exists()).toBe(true);
  });

  test("throws on empty downloaded video bytes", async () => {
    await expect(
      saveVideoData(new Uint8Array(), "https://openrouter.ai/video.mp4", testVideoStorageConfig),
    ).rejects.toThrow("Video data cannot be empty");
  });

  test("creates video files exclusively without following an existing final symlink", async () => {
    const nowSpy = spyOn(Date, "now").mockReturnValue(0);
    const randomSpy = spyOn(Math, "random").mockReturnValue(0);
    const outsideFile = join(TEST_VIDEOS_DIR, "outside.mp4");
    const targetFile = join(TEST_VIDEOS_DIR, "vid-0-.mp4");
    try {
      writeFileSync(outsideFile, "existing");
      symlinkSync(outsideFile, targetFile);

      await expect(
        saveVideoData(MP4_BYTES, "https://openrouter.ai/video.mp4", testVideoStorageConfig),
      ).rejects.toMatchObject({
        code: "EEXIST",
      });
      expect(await Bun.file(outsideFile).text()).toBe("existing");
    } finally {
      nowSpy.mockRestore();
      randomSpy.mockRestore();
    }
  });

  test("revalidates the prepared video directory after an intermediate symlink swap", async () => {
    const workspace = mkdtempSync(join(tmpdir(), "imagegen-video-race-workspace-"));
    const outsideDir = mkdtempSync(join(tmpdir(), "imagegen-video-race-outside-"));
    const nowSpy = spyOn(Date, "now").mockReturnValue(0);
    const randomSpy = spyOn(Math, "random").mockReturnValue(0);
    try {
      const config = await prepareVideoOutputStorage("public/media", workspace);
      rmSync(join(workspace, "public"), { recursive: true });
      mkdirSync(join(outsideDir, "media"), { recursive: true });
      symlinkSync(outsideDir, join(workspace, "public"));

      await expect(saveVideoData(MP4_BYTES, "https://openrouter.ai/video.mp4", config)).rejects.toMatchObject({
        kind: "invalid_image_output_directory",
        reason: "symlink_component",
      });
      expect(await Bun.file(join(outsideDir, "media", "vid-0-.mp4")).exists()).toBe(false);
    } finally {
      nowSpy.mockRestore();
      randomSpy.mockRestore();
      rmSync(workspace, { recursive: true, force: true });
      rmSync(outsideDir, { recursive: true, force: true });
    }
  });

  test("keeps video writes in the anchored directory after its pathname is replaced", async () => {
    const workspace = mkdtempSync(join(tmpdir(), "imagegen-video-anchor-workspace-"));
    const outsideDir = mkdtempSync(join(tmpdir(), "imagegen-video-anchor-outside-"));
    const nowSpy = spyOn(Date, "now").mockReturnValue(0);
    const randomSpy = spyOn(Math, "random").mockReturnValue(0);
    try {
      const config = await prepareVideoOutputStorage("public/media", workspace);
      const outputParent = join(workspace, "public");
      const retainedParent = join(workspace, "public-original");
      mkdirSync(join(outsideDir, "media"), { recursive: true });

      await expect(
        saveVideoData(MP4_BYTES, "https://openrouter.ai/video.mp4", config, {
          afterDirectoryAnchored: () => {
            renameSync(outputParent, retainedParent);
            symlinkSync(outsideDir, outputParent);
          },
        }),
      ).resolves.toBeDefined();

      expect(await Bun.file(join(outsideDir, "media", "vid-0-.mp4")).exists()).toBe(false);
      expect(await Bun.file(join(retainedParent, "media", "vid-0-.mp4")).arrayBuffer()).toEqual(MP4_BYTES.buffer);
    } finally {
      nowSpy.mockRestore();
      randomSpy.mockRestore();
      rmSync(workspace, { recursive: true, force: true });
      rmSync(outsideDir, { recursive: true, force: true });
    }
  });
});

describe("generate_video MCP payload", () => {
  test("resolves storage cwd from SOMIC_TASK_CWD when the SDK spawns MCP outside the workspace", () => {
    expect(resolveTaskWorkspaceCwd({ SOMIC_TASK_CWD: "/tmp/somic-task" }, "/worker-engine")).toBe("/tmp/somic-task");
    expect(resolveTaskWorkspaceCwd({}, "/worker-engine")).toBe("/worker-engine");
  });

  test("returns the OpenRouter job metadata agents need to reference the saved video", () => {
    const payload = buildGeneratedVideoPayload(
      {
        id: "vid-test",
        url: "videos/vid-test.mp4",
        path: "/tmp/videos/vid-test.mp4",
        size_bytes: 1234,
        source_url: "https://openrouter.ai/api/v1/videos/job-test/content?index=0",
        created_at: "2026-05-05T00:00:00.000Z",
      },
      {
        video_data: new Uint8Array([1, 2, 3]).buffer,
        source_url: "https://openrouter.ai/api/v1/videos/job-test/content?index=0",
        job_id: "job-test",
        generation_id: "gen-test",
        model: "google/veo-3.1-lite",
        cost_usd: 0.2,
        latency_ms: 30_000,
        duration_seconds: 4,
        submit_count: 1,
        poll_count: 2,
      },
      0.2,
    );

    expect(payload).toEqual({
      url: "videos/vid-test.mp4",
      video_id: "vid-test",
      path: "/tmp/videos/vid-test.mp4",
      size_bytes: 1234,
      model: "google/veo-3.1-lite",
      cost_usd: 0.2,
      duration_seconds: 4,
      openrouter_job_id: "job-test",
      openrouter_generation_id: "gen-test",
      submit_count: 1,
      poll_count: 2,
      created_at: "2026-05-05T00:00:00.000Z",
    });
  });

  test("returns only bounded video failure metadata", () => {
    const payload = buildVideoFailurePayload({
      stage: "persist_artifact",
      category: "invalid_content",
      httpStatus: 502,
      jobIdPresent: true,
      submitCount: 1,
      pollCount: 3,
    });

    expect(payload).toEqual({
      error: "Video generation failed",
      failure_stage: "persist_artifact",
      error_category: "invalid_content",
      http_status: 502,
      provider_job_id_present: true,
      submit_count: 1,
      poll_count: 3,
      billing_recorded: false,
    });
    expect(JSON.stringify(payload)).not.toContain("prompt");
    expect(JSON.stringify(payload)).not.toContain("path");
  });

  test("tells the agent who rejected a submit and why", () => {
    const payload = buildVideoFailurePayload({
      stage: "submit",
      category: "client_error",
      httpStatus: 400,
      jobIdPresent: false,
      submitCount: 1,
      pollCount: 0,
      rejectedBy: "provider",
      reason: "InputImageSensitiveContentDetected.PrivacyInformation: may contain real person",
    });

    expect(payload).toMatchObject({
      error: "Video generation failed",
      failure_stage: "submit",
      http_status: 400,
      rejected_by: "provider",
      reason: "InputImageSensitiveContentDetected.PrivacyInformation: may contain real person",
      billing_recorded: false,
    });
  });

  test("hands back a job the provider still holds, with how to collect it instead of paying again", () => {
    const payload = buildVideoFailurePayload({
      stage: "poll",
      category: "timeout",
      jobIdPresent: true,
      jobId: "job-still-rendering",
      submitCount: 1,
      pollCount: 58,
    });

    expect(payload).toEqual({
      error: "Video generation failed",
      failure_stage: "poll",
      error_category: "timeout",
      provider_job_id_present: true,
      submit_count: 1,
      poll_count: 58,
      billing_recorded: false,
      provider_job_id: "job-still-rendering",
      next_step:
        'The provider may still be making this video. To keep waiting for it, call generate_video again with the same prompt and model and job_id "job-still-rendering": that collects this same video and does not start or charge another one. Calling without job_id starts and charges a new video.',
    });
  });

  test("offers a collect for every failure that leaves the job with the provider", () => {
    for (const category of ["timeout", "transport", "server_error", "rate_limit", "persistence"] as const) {
      const payload = buildVideoFailurePayload({
        stage: category === "persistence" ? "persist_artifact" : "poll",
        category,
        jobIdPresent: true,
        jobId: "job-1",
        submitCount: 1,
        pollCount: 3,
      });
      expect(payload).toMatchObject({ provider_job_id: "job-1" });
    }
  });

  test("says a finished video only needs fetching again when Studio failed to save it", () => {
    const payload = buildVideoFailurePayload({
      stage: "persist_artifact",
      category: "persistence",
      jobIdPresent: true,
      jobId: "job-done",
      submitCount: 1,
      pollCount: 4,
    });
    expect(payload.next_step).toBe(
      'The provider finished this video but Studio could not fetch or save it. To get it, call generate_video again with the same prompt and model and job_id "job-done": that collects this same video and does not start or charge another one. Calling without job_id starts and charges a new video.',
    );
  });

  test("offers no collect when no provider job exists, even for a collectable category", () => {
    const payload = buildVideoFailurePayload({
      stage: "submit",
      category: "timeout",
      jobIdPresent: false,
      submitCount: 1,
      pollCount: 0,
    });
    expect(payload).toEqual({
      error: "Video generation failed",
      failure_stage: "submit",
      error_category: "timeout",
      provider_job_id_present: false,
      submit_count: 1,
      poll_count: 0,
      billing_recorded: false,
    });
  });

  test("never offers a collect for a job the provider ended or answered unusably", () => {
    for (const category of ["terminal_status", "client_error", "malformed_response", "invalid_content"] as const) {
      const payload = buildVideoFailurePayload({
        stage: "poll",
        category,
        jobIdPresent: true,
        jobId: "job-1",
        submitCount: 1,
        pollCount: 3,
      });
      expect(payload).not.toHaveProperty("provider_job_id");
      expect(payload).not.toHaveProperty("next_step");
    }
  });
});

describe("imageToolErrorPayload", () => {
  test("hands the agent a sanitized, capped image error instead of the raw provider body", () => {
    const raw = `OpenRouter API error (400): {"error":{"message":"bad image data:image/png;base64,${"Q".repeat(3_000)} Bearer sk-or-v1-0123456789abcdef0123"}}`;
    const payload = imageToolErrorPayload(raw, []);
    const text = JSON.stringify(payload);

    expect(Object.keys(payload)).toEqual(["error"]);
    expect(payload.error.length).toBeLessThanOrEqual(300);
    expect(text).not.toContain("data:image");
    expect(text).not.toContain("QQQQ");
    expect(text).not.toContain("sk-or-v1");
    expect(payload.error).toContain("API error (400)");
  });

  test("drops the request's own prompt and image references when the provider echoes them", () => {
    const prompt = "a portrait of Jane Doe at her kitchen table";
    const reference = "https://cdn.example.com/brand/jane-doe.png";
    const raw = `OpenRouter API error (400): {"error":{"message":"refused \\"${prompt}\\" with ${reference}"}}`;
    const payload = imageToolErrorPayload(raw, [prompt, reference, undefined]);

    expect(payload.error).toContain("API error (400)");
    expect(payload.error).toContain("[request input]");
    expect(payload.error).not.toContain("Jane Doe");
    expect(payload.error).not.toContain("cdn.example.com");
  });
});

describe("modelRefusalToolPayload", () => {
  test("keeps the model's refusal words but drops the request's own prompt, image reference and inline image", () => {
    const prompt = "a portrait of Jane Doe at her kitchen table";
    const reference = "https://cdn.example.com/brand/jane-doe.png";
    const refusal = new ImageModelRefusalError(
      `I can't generate "${prompt}" from ${reference} or data:image/png;base64,${"Q".repeat(200)} because it shows a real person.`,
    );
    const payload = modelRefusalToolPayload(refusal, [prompt, reference]);
    const text = JSON.stringify(payload);

    expect(payload.error_kind).toBe("model_refusal");
    expect(payload.error).toContain("refused prompt");
    expect(payload.refusal_excerpt).toContain("because it shows a real person");
    expect(payload.refusal_excerpt).toContain("[request input]");
    for (const leaked of ["Jane Doe", "cdn.example.com", "data:image", "QQQQ"]) expect(text).not.toContain(leaked);
  });

  test("redacts a long prompt the model quotes back in full", () => {
    const prompt = `Jane Doe of 42 Elm Street, ${"standing in warm afternoon light by the window, ".repeat(12)}`;
    const refusal = new ImageModelRefusalError(
      `I can't create that. You asked for: "${prompt}". It depicts a real person.`,
    );
    const text = JSON.stringify(modelRefusalToolPayload(refusal, [prompt]));

    expect(text).toContain("[request input]");
    for (const leaked of ["Jane Doe", "42 Elm Street", "afternoon light"]) expect(text).not.toContain(leaked);
  });
});

describe("isBrokeredBaseUrl", () => {
  test("detects the host sandbox broker base URL", () => {
    expect(isBrokeredBaseUrl("https://studio.example.test/proxy/openrouter/api/v1")).toBe(true);
    expect(isBrokeredBaseUrl("http://studio.localhost:3000/proxy/openrouter/api/v1")).toBe(true);
  });

  test("treats the direct OpenRouter base URL as not brokered", () => {
    expect(isBrokeredBaseUrl("https://openrouter.ai/api/v1")).toBe(false);
  });

  test("falls back to substring match for an unparseable base URL", () => {
    expect(isBrokeredBaseUrl("/proxy/openrouter/api/v1")).toBe(true);
    expect(isBrokeredBaseUrl("not a url")).toBe(false);
  });
});

describe("cost-tracker", () => {
  let tracker: CostTracker;

  beforeEach(() => {
    tracker = new CostTracker();
  });

  describe("record", () => {
    test("records the cost supplied by the provider", () => {
      const entry = tracker.record("google/gemini-3-pro-image", 0.042);

      expect(entry.id).toBeDefined();
      expect(entry.model).toBe("google/gemini-3-pro-image");
      expect(entry.cost_usd).toBe(0.042);
      expect(entry.timestamp).toBeDefined();
    });

    test("rounds cost to 6 decimal places", () => {
      const entry = tracker.record("test-model", 0.123456789);
      expect(entry.cost_usd).toBe(0.123457);
    });

    test("records zero cost when provider did not return one", () => {
      const entry = tracker.record("bytedance/seedance-1.5-pro", 0);
      expect(entry.cost_usd).toBe(0);
    });
  });

  describe("getStats", () => {
    test("returns empty stats initially", () => {
      const stats = tracker.getStats();
      expect(stats.total_calls).toBe(0);
      expect(stats.total_cost_usd).toBe(0);
      expect(stats.entries).toEqual([]);
    });

    test("aggregates multiple entries", () => {
      tracker.record("google/gemini-3-pro-image", 0.04);
      tracker.record("google/gemini-3-pro-image", 0.06);

      const stats = tracker.getStats();
      expect(stats.total_calls).toBe(2);
      expect(stats.total_cost_usd).toBe(0.1);
      expect(stats.entries.length).toBe(2);
    });
  });

  describe("getRecent", () => {
    test("returns last N entries", () => {
      for (let i = 0; i < 5; i++) {
        tracker.record("google/gemini-3-pro-image", i * 0.01);
      }

      const recent = tracker.getRecent(2);
      expect(recent.length).toBe(2);
      expect(recent[0]?.cost_usd).toBe(0.03);
      expect(recent[1]?.cost_usd).toBe(0.04);
    });
  });

  describe("reset", () => {
    test("clears all entries", () => {
      tracker.record("google/gemini-3-pro-image", 0.05);

      tracker.reset();
      const stats = tracker.getStats();
      expect(stats.total_calls).toBe(0);
      expect(stats.entries.length).toBe(0);
    });
  });
});
