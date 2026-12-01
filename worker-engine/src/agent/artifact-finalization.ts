import { open } from "node:fs/promises";
import { basename, isAbsolute, relative, resolve } from "node:path";
import { createLogger } from "@/shared/logger.ts";
import {
  type ArtifactDiscoveryResult,
  buildArtifactDownloadUrl,
  discoverArtifactsFromFiles,
  discoverArtifactsWithContext,
  withArtifactDownloadUrls,
} from "./artifact-discovery.ts";
import { listWorkspaceFiles, type WorkspaceFile } from "./workspace.ts";

const log = createLogger("artifact-finalization");

export interface ArtifactFinalizationOptions {
  sessionId?: string;
  /** Flag-enabled current-chat metadata root. */
  chatContextRoot?: string | null;
}

export type ArtifactFinalizationResult = ArtifactDiscoveryResult;

export type ArtifactFinalizationOutcome = { status: "completed" | "needs_work" };

/**
 * Finalize generic artifact integrity only. Format-specific build/review loops
 * belong to the selected skill; merely finding deck or page files in a shared
 * workspace must never authorize a server-written repair turn.
 *
 * Never throws for a bad preview pointer: the turn already finished, so a
 * missing, empty, unreadable or escaping target only drops the pointer (with a
 * warning) and the UI falls back to the discovered artifacts.
 */
export async function finalizeArtifacts(
  cwdPath: string,
  options: ArtifactFinalizationOptions = {},
): Promise<ArtifactFinalizationResult> {
  const discoveryContext = await discoverArtifactsWithContext(cwdPath, {
    chatContextRoot: options.chatContextRoot,
  });
  // Once per turn, at the boundary that owns the turn that wrote them. The
  // manifest is authored by the agent from prose instructions in the skills, so
  // a rejection means the model and this validator disagree about the contract
  // — and until the rule is named, nobody can tell which half to fix.
  if (discoveryContext.invalidManifests.length > 0) {
    log.warn("artifact bundle manifest failed validation; using bundle-scoped fallback", {
      session_id: options.sessionId ?? null,
      manifest_count: discoveryContext.invalidManifests.length,
      // Reasons, never paths: a bundle directory is named by the agent on the
      // user's behalf and is user data. `session_id` is enough to find the
      // workspace when someone needs the file itself.
      manifest_reasons: [...new Set(discoveryContext.invalidManifests.map((invalid) => invalid.reason))]
        .sort()
        .join(","),
    });
  }
  let discovery = options.sessionId
    ? withArtifactDownloadUrls(discoveryContext.result, options.sessionId)
    : discoveryContext.result;
  const files = await listWorkspaceFiles(cwdPath);
  const byPath = new Map(files.map((file) => [file.path, file]));
  const manifestPreferredPath = discovery.manifestPreferredPath;

  // Chat-scoped manifests are private metadata. Reconcile only their stale
  // preferred pointer against the canonical project tree; a legacy/project
  // manifest's missing target is dropped below with a warning.
  if (
    discoveryContext.chatScopedManifestPreferredPath === manifestPreferredPath &&
    manifestPreferredPath &&
    !byPath.has(manifestPreferredPath)
  ) {
    const moved = discoverArtifactsFromFiles(files).items.filter(
      (item) => basename(item.path) === basename(manifestPreferredPath),
    );
    const preferredItem = moved.length === 1 ? (moved[0] ?? null) : null;
    discovery = {
      ...discovery,
      manifestPreferredPath: null,
      preferredItem,
      preferredPath: preferredItem?.type === "preview" ? preferredItem.path : null,
      preferredDownloadPath: preferredItem?.type === "download" ? preferredItem.path : null,
    };
  }

  const pointerProblem = await findPreferredPointerProblem(cwdPath, discovery, byPath, options.sessionId);
  if (pointerProblem) {
    // Reasons, never paths: artifact paths are named by the agent on the
    // user's behalf and are user data.
    log.warn("preferred artifact pointer is invalid; dropping it", {
      session_id: options.sessionId ?? null,
      reason: pointerProblem,
    });
    discovery = {
      ...discovery,
      manifestPreferredPath: null,
      preferredItem: null,
      preferredPath: null,
      preferredDownloadPath: null,
    };
  }

  return discovery;
}

export function resolveArtifactFinalizationOutcome(_result: ArtifactFinalizationResult): ArtifactFinalizationOutcome {
  return { status: "completed" };
}

type PreferredPointerProblem =
  | "manifest_target_missing"
  | "manifest_target_not_previewable"
  | "target_missing"
  | "target_empty"
  | "download_route_invalid"
  | "path_escapes_cwd"
  | "target_unreadable";

async function findPreferredPointerProblem(
  cwdPath: string,
  discovery: ArtifactDiscoveryResult,
  byPath: ReadonlyMap<string, WorkspaceFile>,
  sessionId: string | undefined,
): Promise<PreferredPointerProblem | null> {
  if (discovery.manifestPreferredPath) {
    const preferred = byPath.get(discovery.manifestPreferredPath);
    if (!preferred) return "manifest_target_missing";
    if (preferred.size <= 0) return "target_empty";
    if (discovery.preferredItem?.path !== discovery.manifestPreferredPath) return "manifest_target_not_previewable";
  }
  const current = discovery.preferredItem;
  if (!current) return null;
  const file = byPath.get(current.path);
  if (!file) return "target_missing";
  if (file.size <= 0) return "target_empty";
  if (current.type === "preview") return checkReadable(cwdPath, current.path);
  const expected = sessionId ? buildArtifactDownloadUrl(sessionId, current.path) : null;
  return expected && current.downloadUrl === expected ? null : "download_route_invalid";
}

async function checkReadable(cwdPath: string, relPath: string): Promise<PreferredPointerProblem | null> {
  const root = resolve(cwdPath);
  const abs = resolve(root, relPath);
  const rel = relative(root, abs);
  // Checked before opening: an escaping path is never opened.
  if (!rel || rel.startsWith("..") || isAbsolute(rel)) return "path_escapes_cwd";
  try {
    const handle = await open(abs, "r");
    await handle.close();
    return null;
  } catch {
    return "target_unreadable";
  }
}
