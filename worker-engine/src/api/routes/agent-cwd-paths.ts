import { realpath } from "node:fs/promises";
import { isAbsolute, normalize, relative, resolve, sep } from "node:path";
import { ValidationError } from "@/shared/index.ts";

/**
 * Canonical lexical guard for paths supplied relative to an agent-session cwd.
 *
 * This is deliberately shared by the cwd HTTP route and private browser preview
 * capture. Keep the error contract stable: callers surface these as validation
 * failures rather than treating malformed artifact references as missing files.
 */
export function sanitizeRel(cwdPath: string, relPath: string): string {
  if (!relPath || isAbsolute(relPath)) {
    throw new ValidationError("path must be a non-empty relative path", { path: "must be relative" });
  }
  const cleaned = normalize(relPath);
  if (cleaned.startsWith("..") || cleaned.includes(`..${sep}`)) {
    throw new ValidationError("path must not escape cwd", { path: "must not contain ..\\.. segments" });
  }
  const abs = resolve(cwdPath, cleaned);
  const rel = relative(cwdPath, abs);
  if (rel.startsWith("..") || isAbsolute(rel)) {
    throw new ValidationError("path must not escape cwd", { path: "must stay inside the session cwd" });
  }
  return rel;
}

/** Resolves symlinks and rejects a target that leaves the canonical session cwd. */
export async function realPathInside(cwdPath: string, absPath: string): Promise<string> {
  const root = await realpath(cwdPath);
  const target = await realpath(absPath);
  const rel = relative(root, target);
  if (rel.startsWith("..") || isAbsolute(rel)) {
    throw new ValidationError("path must not escape cwd", { path: "symlink target must stay inside the session cwd" });
  }
  return target;
}
