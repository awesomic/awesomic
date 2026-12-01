import { afterEach, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  REMOTION_VIDEO_APP_SLUG,
  REMOTION_VIDEO_APP_URL,
  REMOTION_VIDEO_WORKSPACE_APPS_FILE,
} from "../capabilities/skills/remotion-video/render-video.ts";
import {
  VIDEO_STUDIO_APP_SLUG,
  VIDEO_STUDIO_APP_URL,
  WORKSPACE_APPS_FILE,
  writeWorkspaceAppsGate,
} from "../workspace-apps.ts";

const roots: string[] = [];

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

async function tempRoot() {
  const root = await mkdtemp(join(tmpdir(), "workspace-apps-"));
  roots.push(root);
  return root;
}

describe("workspace app gate", () => {
  test("writes the canonical gate file shape and overwrites disabled scopes", async () => {
    const root = await tempRoot();

    await writeWorkspaceAppsGate(
      root,
      [VIDEO_STUDIO_APP_SLUG, VIDEO_STUDIO_APP_SLUG, "other"],
      new Date("2026-07-02T12:00:00.000Z"),
    );
    expect(JSON.parse(await readFile(join(root, WORKSPACE_APPS_FILE), "utf-8"))).toEqual({
      generated_at: "2026-07-02T12:00:00.000Z",
      apps: ["other", VIDEO_STUDIO_APP_SLUG],
    });

    await writeWorkspaceAppsGate(root, [], new Date("2026-07-02T12:01:00.000Z"));
    expect(JSON.parse(await readFile(join(root, WORKSPACE_APPS_FILE), "utf-8"))).toEqual({
      generated_at: "2026-07-02T12:01:00.000Z",
      apps: [],
    });
  });

  test("pins the writer constants to the Remotion video wrapper constants", () => {
    expect(REMOTION_VIDEO_WORKSPACE_APPS_FILE).toBe(WORKSPACE_APPS_FILE);
    expect(REMOTION_VIDEO_APP_SLUG).toBe(VIDEO_STUDIO_APP_SLUG);
    expect(REMOTION_VIDEO_APP_URL).toBe(VIDEO_STUDIO_APP_URL);
  });

  test("keeps the gate project-scoped and generates every provider contract from one source", async () => {
    const root = await tempRoot();
    const firstChatContext = join(root, ".context", "first-chat");
    const secondChatContext = join(root, ".context", "second-chat");

    await writeWorkspaceAppsGate(root, [VIDEO_STUDIO_APP_SLUG]);
    expect(await Bun.file(join(root, WORKSPACE_APPS_FILE)).exists()).toBe(true);
    expect(await Bun.file(join(firstChatContext, WORKSPACE_APPS_FILE)).exists()).toBe(false);
    expect(await Bun.file(join(secondChatContext, WORKSPACE_APPS_FILE)).exists()).toBe(false);

    const workerRoot = join(import.meta.dir, "..", "..", "..");
    const contractPaths = [
      "src/agent/capabilities/skills/remotion-video/workspace-apps-contract.ts",
      ".claude/skills/remotion-video/workspace-apps-contract.ts",
      ".codex/skills/remotion-video/workspace-apps-contract.ts",
      ".opencode/skills/remotion-video/workspace-apps-contract.ts",
    ];
    const renderPaths = contractPaths.map((path) => path.replace("workspace-apps-contract.ts", "render-video.ts"));
    const contracts = contractPaths.map((path) => readFileSync(join(workerRoot, path), "utf-8"));

    expect(new Set(contracts).size).toBe(1);
    expect(contracts.every((source) => source.includes(WORKSPACE_APPS_FILE))).toBe(true);
    expect(
      renderPaths.every((path) => !readFileSync(join(workerRoot, path), "utf-8").includes(WORKSPACE_APPS_FILE)),
    ).toBe(true);
  });

  test("stores the gate in the external chat context when one is active", async () => {
    const artifacts = await tempRoot();
    const projectId = "11111111-1111-4111-8111-111111111111";
    const root = join(artifacts, "projects", projectId);
    const context = join(artifacts, ".somic-chat-contexts", projectId, "chat-a");
    await mkdir(root, { recursive: true });
    await writeWorkspaceAppsGate(root, [VIDEO_STUDIO_APP_SLUG], new Date(), context);
    expect(await Bun.file(join(context, WORKSPACE_APPS_FILE)).exists()).toBe(true);
    expect(await Bun.file(join(root, WORKSPACE_APPS_FILE)).exists()).toBe(false);
  });
});
