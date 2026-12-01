import { mkdir, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { REMOTION_VIDEO_WORKSPACE_APPS_FILE } from "./capabilities/skills/remotion-video/workspace-apps-contract.ts";
import { resolveWorkspacePlatformFilePath } from "./workspace-platform-files.ts";

export const VIDEO_STUDIO_APP_SLUG = "video-studio";
export const VIDEO_STUDIO_APP_DISPLAY_NAME = "Video Studio";
export const VIDEO_STUDIO_APP_URL = "/apps/video-studio";
/** Chat-private app gate; the sandbox bridge mirrors it into the project cwd. */
export const WORKSPACE_APPS_FILE = REMOTION_VIDEO_WORKSPACE_APPS_FILE;

export interface WorkspaceAppsGate {
  generated_at: string;
  apps: string[];
}

export async function writeWorkspaceAppsGate(
  cwdPath: string,
  appSlugs: readonly string[],
  now: Date = new Date(),
  chatContextRoot?: string | null,
): Promise<WorkspaceAppsGate> {
  const gate: WorkspaceAppsGate = {
    generated_at: now.toISOString(),
    apps: [...new Set(appSlugs)].sort(),
  };
  const path = resolveWorkspacePlatformFilePath(cwdPath, WORKSPACE_APPS_FILE, chatContextRoot);
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, `${JSON.stringify(gate, null, 2)}\n`, "utf-8");
  return gate;
}
