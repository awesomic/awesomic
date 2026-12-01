/**
 * MCP figma server — gives agents content-level access to Figma files.
 *
 * Three tools, each targeting EITHER an attached project reference
 * (`file_id` = project_files.id, kind='link' + metadata.source='figma')
 * OR any figma.com file/design/proto/board link (`url`) — the latter is
 * how chat-pasted Figma links work before anything is attached:
 *   - figma_list_frames(file_id|url) — top-level frames per page
 *   - figma_get_file(file_id|url)    — metadata + frame summaries
 *   - figma_export_frame(...)        — render a frame to PNG/SVG/JPG and
 *                                      return the (signed, expiring) CDN URL
 *
 * Scope is locked at spawn time via env vars (mirror project_files MCP):
 *   FIGMA_PROJECT_ID     — UUID of the project whose figma files are visible
 *   FIGMA_TEAM_ID        — UUID of the caller's team (cache keys, audit)
 *   FIGMA_ACTOR_USER_ID  — actor for audit
 *
 * The only credential is `FIGMA_OAUTH_TOKEN`, injected at spawn by
 * figma-runtime.ts from the project's Figma connection in Apps (or the
 * actor's own OAuth grant). If it is absent, the server still boots — every
 * tool returns `{ error: 'figma_pat_missing' }` (the historical wire code the
 * UI maps) so the agent can surface a useful message instead of crashing.
 *
 * Run: bun run src/tools/mcp-figma.ts
 */

import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import Redis from "ioredis";
import { z } from "zod/v4";
import { createStudioMcpServer } from "@/agent/capabilities/tool-argument-guide.ts";
import { createPool, MCP_SUBPROCESS_POOL_MAX } from "@/db/pool.ts";
import { type FigmaFrameSummary, fetchFigmaFile } from "@/integrations/figma-client.ts";
import { authorizeProjectForActor } from "@/projects/collaboration.ts";
import { loadConfigSafe } from "@/shared/config.ts";
import { exportFigmaImagesThroughStore } from "./mcp-figma-export-cache.ts";
import {
  type FigmaToolErrorResult,
  figmaApiErrorPayload,
  figmaErrorPayload,
  figmaNotFoundPayload,
  figmaPatMissingPayload,
} from "./mcp-figma-payloads.ts";
import { resolveExportNodeIds, resolveFigmaTarget } from "./mcp-figma-target.ts";

function requireEnv(name: string): string {
  const v = process.env[name];
  if (!v || !/^[a-f0-9-]{36}$/.test(v)) {
    throw new Error(`${name} missing or not a UUID — spawn error`);
  }
  return v;
}

const PROJECT_ID = requireEnv("FIGMA_PROJECT_ID");
const TEAM_ID = requireEnv("FIGMA_TEAM_ID");
const ACTOR_USER_ID = requireEnv("FIGMA_ACTOR_USER_ID");

const cfg = loadConfigSafe();
// Explicit small max: this pool belongs to a single stdio subprocess spawned
// per agent turn with a Figma binding, so createPool's shared-pool
// DEFAULT_POOL_MAX floor of 20 would let it claim up to 20 connections per
// turn — see issue #2206.
const pool = createPool(cfg.databaseUrl ?? "postgresql://worker:worker_dev@localhost:5432/worker_engine", {
  max: MCP_SUBPROCESS_POOL_MAX,
});

// Boot-time authorization — mirrors mcp-project-files.ts. Without this, an
// orchestrator bug (or compromised caller) could spawn the MCP with a
// (PROJECT_ID, TEAM_ID) pair the actor doesn't actually own and the SQL
// joins alone (`AND p.team_id = $3`) wouldn't catch it. Gated on
// "invoked as main script" so unit tests can import the module without a
// live DB.
const invokedAsMain =
  typeof process !== "undefined" && Array.isArray(process.argv) && process.argv[1]?.endsWith("mcp-figma.ts");
if (invokedAsMain) {
  const rolesRes = await pool.query<{ user_role: string; team_role: string | null }>(
    `SELECT u.role AS user_role, tm.role AS team_role
       FROM users u
       LEFT JOIN memberships tm ON tm.user_id = u.id AND tm.team_id = $2
      WHERE u.id = $1`,
    [ACTOR_USER_ID, TEAM_ID],
  );
  const actorRoles = rolesRes.rows[0];
  if (!actorRoles) {
    console.error(`[mcp-figma] actor ${ACTOR_USER_ID} does not exist — refusing spawn`);
    process.exit(1);
  }
  const role = await authorizeProjectForActor(pool, PROJECT_ID, {
    userId: ACTOR_USER_ID,
    userRole: actorRoles.user_role,
    teamId: TEAM_ID,
    teamRole: actorRoles.team_role,
  });
  if (role === "none") {
    console.error(`[mcp-figma] actor ${ACTOR_USER_ID} has no access to project ${PROJECT_ID} — refusing spawn`);
    process.exit(1);
  }
}

// ── Redis cache (best-effort) ───────────────────────────────────────
//
// Figma's REST API is rate-limited aggressively: 4-5 calls to the same
// file_key in quick succession (researcher list+get + ui_designer
// list+export) reliably trips a 429. Per-run caching at the MCP boundary
// flattens this — first call hits the API, every subsequent caller (same
// team + file_key, same op) reads from Redis.
//
// Lazy connect: a Redis outage must not break the figma MCP. Falling
// through to a direct API call keeps the agent productive; the retry
// layer in figma-client.ts absorbs the 429 if/when it appears.
//
// Figma file-structure reads (`/v1/files`) consume the file owner's
// monthly read quota (Free tier ≈ 6 reads/month). Once exhausted, the
// owner is locked out for up to ~95h. The frame list rarely changes
// between generations, so we cache 7 days. Users editing the file
// mid-run can clear the cache via the Files panel "refresh" affordance.
// Image exports (`/v1/images`) are NOT the same quota bucket and need
// shorter TTL since signed URLs expire ~30d, but the file lookup is
// the load-bearing cost.
const FIGMA_CACHE_TTL_SECONDS = 7 * 24 * 60 * 60;
const cacheLog = console; // mcp servers log to stderr via console.error/info

let cachedRedis: Redis | null = null;
function getRedis(): Redis | null {
  if (cachedRedis) return cachedRedis;
  const url = process.env.REDIS_URL;
  if (!url) {
    cacheLog.error?.("[mcp-figma] getRedis: REDIS_URL missing in subprocess env");
    return null;
  }
  try {
    // Defaults (enableOfflineQueue=true, lazyConnect=false) so the first
    // GET/SET issued by a freshly-spawned MCP server waits for the connect
    // handshake instead of throwing "Stream isn't writeable". The MCP
    // process lives for one agent step — a connect cost of ~5ms here is
    // amortised across every figma_* call in that step, and the cache hit
    // path saves real round-trips to Figma which otherwise trip 429.
    // maxRetriesPerRequest=2 keeps a flaky Redis from blocking the agent
    // for too long; on failure the cache helper logs + returns null and
    // the caller falls through to a direct API call (retry+backoff covers
    // the inevitable 429).
    cachedRedis = new Redis(url, { maxRetriesPerRequest: 2 });
    cachedRedis.on("error", (err) => {
      cacheLog.error?.(`[mcp-figma] redis error: ${(err as Error).message}`);
    });
    cachedRedis.on("connect", () => {
      cacheLog.error?.("[mcp-figma] redis connected");
    });
    cacheLog.error?.(`[mcp-figma] getRedis: created client url=${url}`);
    return cachedRedis;
  } catch (err) {
    cacheLog.error?.(`[mcp-figma] redis create failed: ${(err as Error).message}`);
    return null;
  }
}

async function cacheGet<T>(key: string): Promise<T | null> {
  const r = getRedis();
  if (!r) return null;
  try {
    const raw = await r.get(key);
    if (!raw) return null;
    return JSON.parse(raw) as T;
  } catch (err) {
    cacheLog.error?.(`[mcp-figma] cache GET failed key=${key} err=${(err as Error).message}`);
    return null;
  }
}

async function cacheSet<T>(key: string, value: T, ttlSeconds: number): Promise<void> {
  const r = getRedis();
  if (!r) return;
  try {
    await r.set(key, JSON.stringify(value), "EX", ttlSeconds);
    cacheLog.error?.(`[mcp-figma] cache SET ok key=${key}`);
  } catch (err) {
    cacheLog.error?.(`[mcp-figma] cache SET failed key=${key} err=${(err as Error).message}`);
  }
}

function fileCacheKey(fileKey: string): string {
  return `figma:cache:${TEAM_ID}:${fileKey}:file`;
}

interface TokenSource {
  token: string;
  kind: "oauth";
}

let cachedToken: TokenSource | null | undefined;
/**
 * Resolve the Figma API token for this spawn: `FIGMA_OAUTH_TOKEN` env,
 * injected by figma-runtime.ts when the project or actor has an OAuth
 * grant. Sent as `Authorization: Bearer …`. There is no team-wide PAT.
 *
 * Returns null when the env is absent; tool handlers surface
 * `figma_pat_missing` so the agent can flag the gap instead of crashing.
 */
async function loadTeamToken(): Promise<TokenSource | null> {
  if (cachedToken !== undefined) return cachedToken;
  const oauth = process.env.FIGMA_OAUTH_TOKEN;
  cachedToken = oauth ? { token: oauth, kind: "oauth" } : null;
  return cachedToken;
}

interface FigmaFileRow {
  id: string;
  file_key: string;
  name: string;
  node_id: string | null;
  external_url: string | null;
}

/**
 * Resolve a project_files.id → Figma file_key, scoped to the spawn's
 * (project_id, team_id). Returns null when the row isn't a Figma link
 * or doesn't belong to the active project.
 */
async function loadFigmaFile(fileId: string): Promise<FigmaFileRow | null> {
  const r = await pool.query<{
    id: string;
    name: string;
    external_url: string | null;
    metadata: unknown;
  }>(
    `SELECT pf.id, pf.name, pf.external_url, pf.metadata
       FROM project_files pf
       JOIN projects p ON pf.project_id = p.id
      WHERE pf.id = $1 AND pf.project_id = $2 AND p.team_id = $3
        AND pf.kind = 'link' AND pf.deleted_at IS NULL AND pf.upload_status = 'active'`,
    [fileId, PROJECT_ID, TEAM_ID],
  );
  const row = r.rows[0];
  if (!row) return null;
  const meta = (typeof row.metadata === "string" ? JSON.parse(row.metadata) : row.metadata) as {
    source?: string;
    file_key?: string;
    node_id?: string | null;
  } | null;
  if (!meta || meta.source !== "figma" || typeof meta.file_key !== "string") return null;
  return {
    id: row.id,
    file_key: meta.file_key,
    name: row.name,
    node_id: meta.node_id ?? null,
    external_url: row.external_url,
  };
}

const server = createStudioMcpServer({
  name: "somic-figma",
  version: "1.0.0",
});

interface ResolvedToolSource {
  fileId: string | null;
  fileKey: string;
  externalUrl: string | null;
  /** Node-id the target itself carries (url deep-link or stored metadata.node_id). */
  targetNodeId: string | null;
}

type ToolSourceResult = { ok: true; source: ResolvedToolSource } | { ok: false; payload: FigmaToolErrorResult };

/**
 * Map a tool call's `file_id`/`url` input to a concrete Figma file key.
 * `file_id` keeps the project-scoped lookup; `url` targets run on the
 * connected credential without a project_files row, so they leave an
 * audit line (there is no uploaded_by record for these reads).
 */
async function resolveToolSource(
  toolName: string,
  input: { file_id?: string | undefined; url?: string | undefined },
): Promise<ToolSourceResult> {
  const target = resolveFigmaTarget(input);
  if (target.kind === "error") return { ok: false, payload: figmaErrorPayload(target.error, target.message) };
  if (target.kind === "file_id") {
    const file = await loadFigmaFile(target.fileId);
    if (!file) return { ok: false, payload: figmaNotFoundPayload(target.fileId) };
    return {
      ok: true,
      source: { fileId: file.id, fileKey: file.file_key, externalUrl: file.external_url, targetNodeId: file.node_id },
    };
  }
  console.error(
    `[mcp-figma] url-target tool=${toolName} team=${TEAM_ID} actor=${ACTOR_USER_ID} file_key=${target.fileKey}`,
  );
  return {
    ok: true,
    source: { fileId: null, fileKey: target.fileKey, externalUrl: target.sourceUrl, targetNodeId: target.nodeId },
  };
}

// ── Tool 1: figma_list_frames ───────────────────────────────────────
server.registerTool(
  "figma_list_frames",
  {
    description:
      "List top-level frames + components of a Figma file (read-only). Target an attached project file by file_id, or any " +
      "figma.com file/design/proto/board link via url (file_id wins if both are set). Returns [{ id, name, path }] " +
      "where `path` is 'Page / Frame'. Use frame `id` with figma_export_frame. Results may be cached up to 7 days. " +
      "Keywords: Figma file, Figma link, frames, pages, artboards, screens, components, mockup, design import.",
    inputSchema: z.object({
      file_id: z
        .string()
        .uuid()
        .optional()
        .describe("UUID (project_files.id) of an attached Figma reference (kind='link', metadata.source='figma')"),
      url: z.string().optional().describe("A figma.com link — use this for Figma URLs pasted in chat"),
    }),
  },
  async ({ file_id, url }) => {
    const resolved = await resolveToolSource("figma_list_frames", { file_id, url });
    if (!resolved.ok) return resolved.payload;
    const { source } = resolved;
    const tok = await loadTeamToken();
    if (!tok) return figmaPatMissingPayload();
    try {
      const key = fileCacheKey(source.fileKey);
      let payload = await cacheGet<{ meta: unknown; frames: FigmaFrameSummary[] }>(key);
      if (!payload) {
        payload = await fetchFigmaFile({ fileKey: source.fileKey, pat: tok.token, authKind: tok.kind });
        await cacheSet(key, payload, FIGMA_CACHE_TTL_SECONDS);
      }
      return {
        content: [
          {
            type: "text",
            text: JSON.stringify({
              file_id: source.fileId,
              file_key: source.fileKey,
              frames: payload.frames satisfies FigmaFrameSummary[],
            }),
          },
        ],
      };
    } catch (err) {
      return figmaApiErrorPayload(err);
    }
  },
);

// ── Tool 2: figma_get_file ──────────────────────────────────────────
server.registerTool(
  "figma_get_file",
  {
    description:
      "Get Figma file metadata (name, thumbnail, last modified, frame summaries) by file_id or figma.com url (read-only). " +
      "Returns { meta, frames }. Prefer figma_list_frames if you only need ids/names. Results may be cached up to 7 days. " +
      "Keywords: Figma file info, file name, thumbnail, last edited, version, Figma link.",
    inputSchema: z.object({
      file_id: z.string().uuid().optional().describe("UUID (project_files.id) of an attached Figma reference"),
      url: z.string().optional().describe("A figma.com link — use this for Figma URLs pasted in chat"),
    }),
  },
  async ({ file_id, url }) => {
    const resolved = await resolveToolSource("figma_get_file", { file_id, url });
    if (!resolved.ok) return resolved.payload;
    const { source } = resolved;
    const tok = await loadTeamToken();
    if (!tok) return figmaPatMissingPayload();
    try {
      const key = fileCacheKey(source.fileKey);
      let payload = await cacheGet<{ meta: unknown; frames: FigmaFrameSummary[] }>(key);
      if (!payload) {
        payload = await fetchFigmaFile({ fileKey: source.fileKey, pat: tok.token, authKind: tok.kind });
        await cacheSet(key, payload, FIGMA_CACHE_TTL_SECONDS);
      }
      return {
        content: [
          {
            type: "text",
            text: JSON.stringify({
              file_id: source.fileId,
              external_url: source.externalUrl,
              meta: payload.meta,
              frames: payload.frames,
            }),
          },
        ],
      };
    } catch (err) {
      return figmaApiErrorPayload(err);
    }
  },
);

// ── Tool 3: figma_export_frame ──────────────────────────────────────
server.registerTool(
  "figma_export_frame",
  {
    description:
      "Render Figma frame(s) to images by file_id or figma.com url (read-only; nothing changes in Figma). Returns { images: { node_id: url } }; a node missing from images did not render. Use PNG@2x by default for screenshots, SVG for logos. node_ids may be omitted when the target carries a node-id deep link. " +
      "Keywords: export from Figma, frame to PNG, SVG, logo, icon, design assets, render mockup, screenshot of a frame.",
    inputSchema: z.object({
      file_id: z.string().uuid().optional().describe("UUID (project_files.id) of an attached Figma reference"),
      url: z.string().optional().describe("A figma.com link — use this for Figma URLs pasted in chat"),
      node_ids: z
        .array(z.string().min(1))
        .min(1)
        .max(50)
        .optional()
        .describe(
          "1 to 50 frame ids from figma_list_frames; falls back to the target's node-id deep link when omitted",
        ),
      format: z
        .enum(["png", "jpg", "svg", "pdf"])
        .default("png")
        .describe("Image format: png (default), jpg, svg, or pdf"),
      scale: z
        .union([z.literal(1), z.literal(2), z.literal(3), z.literal(4)])
        .default(2)
        .describe("Render scale 1, 2, 3, or 4 (default 2)"),
    }),
  },
  async ({ file_id, url, node_ids, format, scale }) => {
    const resolved = await resolveToolSource("figma_export_frame", { file_id, url });
    if (!resolved.ok) return resolved.payload;
    const { source } = resolved;
    const nodeIds = resolveExportNodeIds(node_ids, source.targetNodeId);
    if (!nodeIds) {
      return figmaErrorPayload(
        "figma_node_ids_missing",
        "Provide node_ids, or target a Figma URL with a node-id deep link. Use figma_list_frames to discover frame ids.",
      );
    }
    const tok = await loadTeamToken();
    if (!tok) return figmaPatMissingPayload();
    try {
      // Do not Redis-cache export results. The returned URLs are synthetic
      // pointers to bytes in the local disk store; Redis can outlive that
      // store across worker restarts/deploys and would otherwise hand the
      // agent stale `somic-figma-store.local` URLs. The disk store itself is
      // the cache and is revalidated by exportFigmaImagesThroughStore.
      const result = await exportFigmaImagesThroughStore({
        fileKey: source.fileKey,
        nodeIds,
        format,
        scale,
        token: tok.token,
        authKind: tok.kind,
      });
      return {
        content: [
          {
            type: "text",
            text: JSON.stringify({
              file_id: source.fileId,
              file_key: source.fileKey,
              format,
              scale,
              images: result.images,
            }),
          },
        ],
      };
    } catch (err) {
      return figmaApiErrorPayload(err);
    }
  },
);

// ────────────────────────────────────────────────────────────────────
// Boot
// ────────────────────────────────────────────────────────────────────

if (import.meta.main) {
  const transport = new StdioServerTransport();
  server.connect(transport).catch((err) => {
    console.error("[mcp-figma] failed to connect:", err);
    process.exit(1);
  });
  console.error(
    `[mcp-figma] ready project=${PROJECT_ID} team=${TEAM_ID} redis_url=${process.env.REDIS_URL ? "set" : "MISSING"}`,
  );
}

export { PROJECT_ID, server as mcpFigmaServer, TEAM_ID };
