import { toast } from "sonner";
import type { ExploreCard } from "@/api/explore";
import type { McpServer } from "@/api/mcp";
import {
  type ComposerAttachmentQueueResult,
  type ComposerExploreAttachment,
  useComposerAttachmentStore,
} from "@/stores/composer-attachment-store";

function attachmentKind(type: ExploreCard["type"]): ComposerExploreAttachment["kind"] | null {
  if (type === "made") return "project";
  if (type === "skill" || type === "prompt" || type === "app") return type;
  return null;
}

export function exploreCardAttachment(
  card: ExploreCard,
  { connected }: { connected?: boolean } = {},
): ComposerExploreAttachment | null {
  const kind = attachmentKind(card.type);
  if (!kind) return null;
  return {
    kind,
    ref: card.ref,
    title: card.title,
    preview: card.preview,
    meta: {
      href: card.href,
      description: card.subtitle,
      ...(kind === "app" ? { connected: connected ?? false } : {}),
    },
  };
}

/** P5 owns the store's typed Explore entry; this is P4's single queue seam. */
export function queueExploreAttachment(attachment: ComposerExploreAttachment): ComposerAttachmentQueueResult {
  const result = useComposerAttachmentStore.getState().queue(attachment);
  if (result === "added") toast(`Added ${attachment.title} to your message`);
  else if (result === "duplicate") toast("Already in your message");
  else toast("You can add up to 10 capabilities to a message");
  return result;
}

export function queueExploreCard(card: ExploreCard, options: { connected?: boolean } = {}): boolean {
  const attachment = exploreCardAttachment(card, options);
  if (!attachment) return false;
  queueExploreAttachment(attachment);
  return true;
}

/**
 * Whether an MCP app can go into a message now: an Awesomic system app (Browser, Image
 * Generation, Templates) is in every chat and is never added per team; any other once added
 * and connected, and an app that signs in with OAuth only once this person has signed in too.
 */
export function mcpAppReady(
  app: Pick<McpServer, "sourceKind" | "installed" | "connected" | "installationId" | "userOauth">,
): boolean {
  if (app.sourceKind === "system") return true;
  const signedIn = !app.userOauth || app.userOauth.state === "signed_in";
  return app.installed && app.connected && signedIn && Boolean(app.installationId);
}

/**
 * An MCP app chip's key: its slug (unique across MCP apps), so the same app queued from any
 * surface, signed out or in, is one chip; namespaced so a team app named like a partner app
 * (`slack`) never collides with that app's chip.
 */
export function mcpChipRef(slug: string): string {
  return `mcp:${slug}`;
}

/** An MCP app's chip; null until the app is ready. A system app's chip has no installation and needs none. */
export function mcpAppAttachment(app: McpServer): ComposerExploreAttachment | null {
  if (!mcpAppReady(app)) return null;
  return {
    kind: "app",
    ref: mcpChipRef(app.slug),
    title: app.displayName,
    preview: { kind: "none", url: null, poster: null },
    meta: { connected: true, appKind: "mcp", installationId: app.installationId },
  };
}
