import type { AuthContext } from "@/api/middleware/auth.ts";
import type { PgPool } from "@/db/pool.ts";
import type { createAgentCwdHandler } from "./agent-cwd.ts";
import { type OgRouteDeps, ogScreenshotArtifactPath } from "./og.ts";
import { ogScreenshotExists, scheduleOgScreenshot } from "./og-screenshot.ts";

type AgentCwd = ReturnType<typeof createAgentCwdHandler>;

const OG_ANON_CONTEXT: AuthContext = {
  userId: "",
  email: "",
  name: "",
  userRole: "guest",
  sessionToken: "",
  teamId: null,
  teamName: null,
  teamRole: null,
};

export function createOgDeps(pool: PgPool, agentCwd: AgentCwd | null): OgRouteDeps {
  return {
    getGalleryItem: async (itemId) => {
      const result = await pool.query<{ thumbnail_url: string | null }>(
        `SELECT thumbnail_url
           FROM gallery_items
          WHERE id = $1 AND is_published = TRUE AND status = 'approved'`,
        [itemId],
      );
      const row = result.rows[0];
      return row ? { thumbnailUrl: row.thumbnail_url } : null;
    },
    isPreviewPublic: async (sessionId, file) => {
      if (!agentCwd || !file) return false;
      try {
        const { visibility } = await agentCwd.assertReadableFile(sessionId, file, OG_ANON_CONTEXT);
        return visibility === "public";
      } catch {
        return false;
      }
    },
    previewScreenshotUrl: async (sessionId, file) => {
      if (ogScreenshotExists(sessionId, file)) return ogScreenshotArtifactPath(sessionId, file);
      scheduleOgScreenshot(sessionId, file);
      return null;
    },
  };
}
