import { AMBIGUOUS_SITE_ASSETS_ERROR_CODE, MISSING_SITE_ASSETS_ERROR_CODE } from "@/api/lib/site-auto-publish.ts";
import type { Logger } from "@/shared/logger.ts";

export const SITE_PUBLISH_ASSET_FAILURE_EVENT = "site_publish_asset_unresolved";
export const SITE_PUBLISH_ASSET_FAILURE_OMITTED_EVENT = "site_publish_asset_unresolved_omitted";
export const SITE_PUBLISH_ASSET_FAILURE_EVENT_LIMIT = 100;

export const SITE_PUBLISH_ASSET_FAILURE_REASONS = {
  missing: "missing_generated_asset",
  ambiguous: "ambiguous_generated_asset",
} as const;

interface SitePublishAssetFailureInput {
  taskId: string;
  sessionId?: string | null;
  missingAssets?: readonly string[];
  ambiguousAssets?: readonly string[];
}

type AssetFailureGroup = {
  assets: readonly string[] | undefined;
  errorCode: typeof MISSING_SITE_ASSETS_ERROR_CODE | typeof AMBIGUOUS_SITE_ASSETS_ERROR_CODE;
  reason: (typeof SITE_PUBLISH_ASSET_FAILURE_REASONS)[keyof typeof SITE_PUBLISH_ASSET_FAILURE_REASONS];
};

type AssetKind = "image" | "video" | "stylesheet" | "script" | "font" | "other";

function classifyAssetKind(assetPath: string): AssetKind {
  const pathWithoutSuffix = assetPath.split(/[?#]/, 1)[0]?.toLowerCase() ?? "";
  if (/\.(?:avif|gif|heic|jpe?g|png|svg|webp)$/.test(pathWithoutSuffix)) return "image";
  if (/\.(?:m4v|mov|mp4|webm)$/.test(pathWithoutSuffix)) return "video";
  if (/\.css$/.test(pathWithoutSuffix)) return "stylesheet";
  if (/\.(?:cjs|js|mjs)$/.test(pathWithoutSuffix)) return "script";
  if (/\.(?:eot|otf|ttf|woff2?)$/.test(pathWithoutSuffix)) return "font";
  return "other";
}

/**
 * Emit a countable event for each asset that blocked a generated-site publish.
 *
 * Raw paths stay out of WARN/Sentry Logs because filenames can contain private
 * customer data. Closed shape fields preserve the Production breakdown that
 * operators need, while a per-publish cap prevents one generated page from
 * amplifying into an unbounded telemetry storm.
 */
export function emitSitePublishAssetFailureEvents(
  logger: Pick<Logger, "warn">,
  input: SitePublishAssetFailureInput,
): void {
  const groups: AssetFailureGroup[] = [
    {
      assets: input.missingAssets,
      errorCode: MISSING_SITE_ASSETS_ERROR_CODE,
      reason: SITE_PUBLISH_ASSET_FAILURE_REASONS.missing,
    },
    {
      assets: input.ambiguousAssets,
      errorCode: AMBIGUOUS_SITE_ASSETS_ERROR_CODE,
      reason: SITE_PUBLISH_ASSET_FAILURE_REASONS.ambiguous,
    },
  ];

  let emittedAssetCount = 0;
  const totalAssetCount = groups.reduce((count, group) => count + (group.assets?.length ?? 0), 0);

  for (const group of groups) {
    for (const [assetIndex, assetPath] of (group.assets ?? []).entries()) {
      if (emittedAssetCount >= SITE_PUBLISH_ASSET_FAILURE_EVENT_LIMIT) break;
      logger.warn("site publish asset unresolved", {
        event: SITE_PUBLISH_ASSET_FAILURE_EVENT,
        task_id: input.taskId,
        session_id: input.sessionId ?? null,
        asset_index: assetIndex,
        asset_kind: classifyAssetKind(assetPath),
        asset_has_spaces: /\s|%20/i.test(assetPath),
        asset_has_parentheses: /[()]|%2[89]/i.test(assetPath),
        asset_has_ellipsis: assetPath.includes("...") || assetPath.includes("…"),
        error_code: group.errorCode,
        reason: group.reason,
      });
      emittedAssetCount += 1;
    }
  }

  const omittedAssetCount = totalAssetCount - emittedAssetCount;
  if (omittedAssetCount > 0) {
    logger.warn("site publish unresolved asset events omitted", {
      event: SITE_PUBLISH_ASSET_FAILURE_OMITTED_EVENT,
      task_id: input.taskId,
      session_id: input.sessionId ?? null,
      omitted_asset_count: omittedAssetCount,
    });
  }
}
