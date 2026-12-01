import { sanitizePromptText } from "@/agent/mcp-manifest.ts";
import { mcpServerKeyForSlug } from "@/agent/mcp-runtime-merge.ts";
import type { PromptAppPayload } from "@/shared/types/events.ts";

/**
 * One prompt line per app the user picked from the `/` menu on this turn.
 * Picking an app is an explicit request, so the line names the app's runtime
 * tool namespace rather than leaving the model to guess which connected tool
 * the mention meant. An app whose server this turn did not mount is left out:
 * the connected-tools section already says it is not loaded here. Display names
 * are sanitized again here so a stored name can never break out of its single
 * prompt line.
 */
export function formatMentionedAppsPrompt(
  apps: readonly PromptAppPayload[],
  mountedServerKeys: readonly string[],
): string {
  const mounted = new Set(mountedServerKeys);
  return apps
    .filter((app) => mounted.has(mcpServerKeyForSlug(app.slug)))
    .map(
      (app) =>
        `The user explicitly asked to use "${sanitizePromptText(app.displayName)}" on this turn: prefer its \`mcp__${mcpServerKeyForSlug(
          app.slug,
        )}__*\` tools.`,
    )
    .join("\n");
}
