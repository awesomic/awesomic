import { safeSkillFilePath } from "@/agent/workspace.ts";

export const MANUAL_SKILL_FILE_LIMIT = 32;
export const MANUAL_SKILL_FILE_DEPTH_LIMIT = 16;
export const MANUAL_SKILL_PATH_BYTES_LIMIT = 512;
export const MANUAL_SKILL_FILE_BYTES_LIMIT = 200_000;
export const MANUAL_SKILL_TOTAL_BYTES_LIMIT = 2_000_000;

export type ManualSkillManifestFile = {
  readonly path: string;
  readonly content: string;
};

export type ParsedManualSkillManifestFiles = {
  readonly files: readonly ManualSkillManifestFile[];
  readonly handbook: ManualSkillManifestFile | null;
  readonly valid: boolean;
  readonly failure?: "invalid" | "too_large" | "too_many_files";
};

function isObjectRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function parseManualSkillManifestObject(raw: unknown): Record<string, unknown> | null {
  if (typeof raw === "string") {
    try {
      const parsed: unknown = JSON.parse(raw);
      return isObjectRecord(parsed) ? parsed : null;
    } catch (error) {
      if (error instanceof SyntaxError) return null;
      throw error;
    }
  }
  return isObjectRecord(raw) ? raw : null;
}

/**
 * Canonical saved-manual-skill manifest parser. Every persisted-manifest
 * consumer uses this boundary so previews, MCP reads, workspace seeding, and
 * runtime materialization agree on the exact files they will accept.
 */
export function parseManualSkillManifestFiles(raw: unknown): ParsedManualSkillManifestFiles {
  const manifest = parseManualSkillManifestObject(raw);
  if (manifest?.entrypoint !== "SKILL.md") {
    return { files: [], handbook: null, valid: false, failure: "invalid" };
  }
  const files = manifest.files;
  if (!Array.isArray(files)) return { files: [], handbook: null, valid: false, failure: "invalid" };
  if (files.length > MANUAL_SKILL_FILE_LIMIT) {
    return { files: [], handbook: null, valid: false, failure: "too_many_files" };
  }

  const parsed: ManualSkillManifestFile[] = [];
  const seen = new Set<string>();
  let totalBytes = 0;
  for (const file of files) {
    if (!isObjectRecord(file)) return { files: [], handbook: null, valid: false, failure: "invalid" };
    const path = file.path;
    const content = file.content;
    if (typeof path !== "string" || typeof content !== "string") {
      return { files: [], handbook: null, valid: false, failure: "invalid" };
    }
    const confinedPath = safeSkillFilePath(path);
    if (
      !confinedPath ||
      Buffer.byteLength(confinedPath) > MANUAL_SKILL_PATH_BYTES_LIMIT ||
      confinedPath.split("/").length > MANUAL_SKILL_FILE_DEPTH_LIMIT
    ) {
      return { files: [], handbook: null, valid: false, failure: "invalid" };
    }
    const collisionKey = confinedPath.toLowerCase();
    if (seen.has(collisionKey)) return { files: [], handbook: null, valid: false, failure: "invalid" };
    const fileBytes = Buffer.byteLength(content);
    totalBytes += fileBytes;
    if (fileBytes > MANUAL_SKILL_FILE_BYTES_LIMIT || totalBytes > MANUAL_SKILL_TOTAL_BYTES_LIMIT) {
      return { files: [], handbook: null, valid: false, failure: "too_large" };
    }
    seen.add(collisionKey);
    parsed.push({ path: confinedPath, content });
  }

  const sortedPaths = [...seen].sort();
  if (sortedPaths.some((path, index) => sortedPaths[index + 1]?.startsWith(`${path}/`))) {
    return { files: [], handbook: null, valid: false, failure: "invalid" };
  }
  const handbook = parsed.find((file) => file.path === "SKILL.md" && file.content.trim().length > 0) ?? null;
  return { files: parsed, handbook, valid: true };
}
