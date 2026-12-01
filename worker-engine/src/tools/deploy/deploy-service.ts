/**
 * Deploy service: writes HTML to local artifacts directory and returns preview URLs.
 * For hackathon MVP, "deploy" means saving HTML to disk.
 *
 * Multi-page: each deploy can target a specific page_slug. Default "index" keeps
 * backward compatibility with single-page flow.
 */

import { dirname, join } from "node:path";
import { ARTIFACT_PATHS, DEFAULT_PAGE_SLUG, normalizePageSlug } from "@/shared/index.ts";
import { copyReferencedAssets } from "./deploy-assets.ts";

/** Result of a deploy operation. */
export interface DeployResult {
  deploy_id: string;
  url: string;
  path: string;
  workspace_path: string | null;
  created_at: string;
  page_slug: string;
  /** Relative asset paths (images/, css, …) mirrored into the deploy dir. */
  assets_copied: string[];
}

/** Status information about a deploy. */
export interface DeployStatus {
  deploy_id: string;
  exists: boolean;
  url: string | null;
  path: string | null;
  created_at: string | null;
  page_slug: string;
}

/** Configuration for the deploy service. */
export interface DeployServiceConfig {
  /** Base directory for deploy artifacts. Defaults to ./artifacts/deploys */
  artifactsDir: string;
  /**
   * Workspace directory to mirror the latest page into. This makes MCP deploys
   * durable project files, so the post-turn workspace sync can publish them.
   */
  workspaceDir?: string | null;
  /** Base URL for preview links. Defaults to file:// protocol. */
  baseUrl: string;
}

export function defaultDeployServiceConfig(
  env: Record<string, string | undefined> = process.env,
  fallbackCwd = process.cwd(),
): DeployServiceConfig {
  const cwd = env.SOMIC_TASK_CWD?.trim() || fallbackCwd;
  return {
    artifactsDir: join(cwd, ARTIFACT_PATHS.ROOT_DIR, "deploys"),
    workspaceDir: cwd,
    baseUrl: "file://",
  };
}

function generateDeployId(): string {
  const timestamp = Date.now().toString(36);
  const random = Math.random().toString(36).substring(2, 8);
  return `deploy-${timestamp}-${random}`;
}

/**
 * Compute the filename for a given page slug.
 * "index" → "index.html" (backwards compatible)
 * others → "{slug}.html" (flat file layout within the phase dir)
 */
export function pageSlugToFilename(slug: string): string {
  const normalized = normalizePageSlug(slug);
  return `${normalized}.html`;
}

/**
 * Deploy HTML content to the local artifacts directory.
 * Creates artifacts/deploys/{deploy_id}/{page_slug}.html and returns a preview URL.
 */
export async function deployPreview(
  htmlCode: string,
  config: DeployServiceConfig = defaultDeployServiceConfig(),
  pageSlug: string = DEFAULT_PAGE_SLUG,
): Promise<DeployResult> {
  if (!htmlCode || htmlCode.trim().length === 0) {
    throw new Error("HTML code cannot be empty");
  }

  const slug = normalizePageSlug(pageSlug);
  const filename = pageSlugToFilename(slug);
  const deployId = generateDeployId();
  const deployDir = join(config.artifactsDir, deployId);
  const filePath = join(deployDir, filename);
  const workspacePath = config.workspaceDir ? join(config.workspaceDir, filename) : null;

  await Bun.write(filePath, htmlCode);
  if (workspacePath) {
    await Bun.write(workspacePath, htmlCode);
  }

  // Make the deploy dir self-contained: mirror the assets (images/, css, …) the
  // HTML references from the workspace into the deploy dir, preserving relative
  // paths. Without this the deploy has index.html but no images/ → broken boxes.
  const assetsCopied = await copyReferencedAssets(htmlCode, config.workspaceDir, dirname(filePath));

  const url = config.baseUrl === "file://" ? `file://${filePath}` : `${config.baseUrl}/${deployId}/${filename}`;

  return {
    deploy_id: deployId,
    url,
    path: filePath,
    workspace_path: workspacePath,
    created_at: new Date().toISOString(),
    page_slug: slug,
    assets_copied: assetsCopied,
  };
}

/**
 * Check if a deploy exists and return its status.
 */
export async function getDeployStatus(
  deployId: string,
  config: DeployServiceConfig = defaultDeployServiceConfig(),
  pageSlug: string = DEFAULT_PAGE_SLUG,
): Promise<DeployStatus> {
  if (!deployId || deployId.trim().length === 0) {
    throw new Error("Deploy ID cannot be empty");
  }

  const slug = normalizePageSlug(pageSlug);
  const filename = pageSlugToFilename(slug);
  const deployDir = join(config.artifactsDir, deployId);
  const filePath = join(deployDir, filename);

  const file = Bun.file(filePath);
  const exists = await file.exists();

  if (!exists) {
    return {
      deploy_id: deployId,
      exists: false,
      url: null,
      path: null,
      created_at: null,
      page_slug: slug,
    };
  }

  const url = config.baseUrl === "file://" ? `file://${filePath}` : `${config.baseUrl}/${deployId}/${filename}`;

  return {
    deploy_id: deployId,
    exists: true,
    url,
    path: filePath,
    created_at: new Date().toISOString(),
    page_slug: slug,
  };
}
