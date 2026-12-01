/**
 * Canned Awesomic Production answers for tests in both editions (exported core test fixture).
 * Every value is typed by `../awesomic-cloud-wire.ts`, so the fixture cannot drift from the contract.
 * Production tests (EE) assert they serve these shapes; instance tests (core) run their client
 * against `awesomicCloudStubFetch`.
 */
import {
  AWESOMIC_CLOUD_ERROR_STATUS,
  AWESOMIC_HEARTBEAT_PATH,
  AWESOMIC_INSTANCE_HEADER,
  AWESOMIC_REGISTER_PATH,
  type AwesomicCloudErrorBody,
  type AwesomicCloudErrorCode,
  type AwesomicContentKind,
  type AwesomicContentPage,
  type AwesomicHeartbeatResponse,
  type AwesomicRegisterResponse,
  type AwesomicTrendFiles,
  awesomicContentPath,
  awesomicTrendFilesPath,
  parseAwesomicContentKind,
  parseAwesomicInstanceHeader,
} from "../awesomic-cloud-wire.ts";

export const STUB_INSTANCE_ID = "6f1c2a7e-3b9d-4c51-8e2f-0a4b7d9c1e35";
export const STUB_TEAM_ID = "2d8e4f60-91ab-4c3d-b7e5-5f0a1c2d3e4f";
export const STUB_TREND_ID = "9a0b1c2d-3e4f-4a5b-8c6d-7e8f9a0b1c2d";
/** The connecting admin's Awesomic user token the stub accepts. */
export const STUB_USER_TOKEN = "stub-awesomic-user-token";

export const stubRegisterResponse: AwesomicRegisterResponse = {
  instance_id: STUB_INSTANCE_ID,
  team_id: STUB_TEAM_ID,
  registered_at: "2026-10-15T08:00:00.000Z",
};

export const stubHeartbeatResponse: AwesomicHeartbeatResponse = {
  instance_id: STUB_INSTANCE_ID,
  last_seen_at: "2026-10-16T08:00:00.000Z",
};

export function stubCloudError(code: AwesomicCloudErrorCode): { status: number; body: AwesomicCloudErrorBody } {
  return { status: AWESOMIC_CLOUD_ERROR_STATUS[code], body: { error: { code, message: `stub ${code}` } } };
}

export const stubContentPages: { readonly [K in AwesomicContentKind]: AwesomicContentPage<K> } = {
  skills: {
    kind: "skills",
    cursor: "skills-2026-10-15T08:00:00Z",
    ids: ["landing-page-craft", "humanizer"],
    items: [
      {
        slug: "landing-page-craft",
        name: "Landing Page Craft",
        description: "Grid, type and hero rules for landing pages.",
        long_description: null,
        category: "Design",
        tags: ["landing", "design"],
        license: null,
        version_label: "2026.10.15",
        content_digest: "sha256:stub-landing-page-craft",
        files: [
          { path: "SKILL.md", content: "---\nname: landing-page-craft\n---\n# Landing Page Craft\n" },
          { path: "references/grid.md", content: "# Grid\n" },
        ],
      },
    ],
  },
  apps: {
    kind: "apps",
    cursor: "apps-2026-10-15T08:00:00Z",
    ids: ["figma"],
    items: [
      {
        slug: "figma",
        display_name: "Figma",
        description: "Read Figma files and frames.",
        category: "Design",
        tags: ["design"],
        source_url: "https://www.figma.com",
        visibility: "public",
        source_kind: "verified_remote",
        version: {
          version_label: "1.0.0",
          protocol_version: "2025-06-18",
          transport_kind: "streamable_http",
          endpoint_url: "https://mcp.figma.example/mcp",
          launch_config: {},
          settings_schema: {},
          secret_schema: {},
          tool_manifest: [{ name: "get_file" }],
          registry_metadata: { auth_mode: "provider_oauth", allow_manifest_superset: true },
          content_digest: "sha256:stub-figma",
          risk_level: "medium",
        },
      },
    ],
  },
  trends: {
    kind: "trends",
    cursor: "trends-2026-10-15T08:00:00Z",
    ids: [STUB_TREND_ID],
    items: [
      {
        id: STUB_TREND_ID,
        title: "Calm fintech landing",
        category: "landing-page",
        access_type: "free",
        sort_order: 10,
        prompt: "A calm landing page for a savings app",
        tags: ["fintech"],
        models: ["claude-opus-5-5"],
        metadata: null,
        like_count: 3,
        copy_count: 1,
        author: null,
        cover_poster_path: ".covers/poster.webp",
        cover_video_path: null,
        asset: null,
        motion_path: null,
        created_at: "2026-10-01T08:00:00.000Z",
        updated_at: "2026-10-14T08:00:00.000Z",
      },
    ],
  },
};

export const stubTrendFiles: AwesomicTrendFiles = {
  files: [{ path: "index.html", size: 1_024 }],
  truncated: false,
};

function json(status: number, body: unknown): Response {
  return Response.json(body, { status });
}

/**
 * A fetch stand-in for Production: answers register, heartbeat, the three content kinds and the
 * stub trend's file list; `TOKEN_INVALID` without the stub token or a valid instance header,
 * `NOT_FOUND` for anything else.
 */
export async function awesomicCloudStubFetch(input: string | URL | Request, init?: RequestInit): Promise<Response> {
  const request = new Request(input, init);
  const { pathname } = new URL(request.url);
  const authorized =
    request.headers.get("Authorization") === `Bearer ${STUB_USER_TOKEN}` &&
    parseAwesomicInstanceHeader(request.headers.get(AWESOMIC_INSTANCE_HEADER)) !== null;
  if (!authorized) {
    const { status, body } = stubCloudError("TOKEN_INVALID");
    return json(status, body);
  }
  if (request.method === "POST" && pathname === AWESOMIC_REGISTER_PATH) return json(200, stubRegisterResponse);
  if (request.method === "POST" && pathname === AWESOMIC_HEARTBEAT_PATH) return json(200, stubHeartbeatResponse);
  if (request.method === "GET" && pathname === awesomicTrendFilesPath(STUB_TREND_ID)) return json(200, stubTrendFiles);
  const kind = parseAwesomicContentKind(pathname.split("/").at(-1));
  if (request.method === "GET" && kind && pathname === awesomicContentPath(kind))
    return json(200, stubContentPages[kind]);
  const { status, body } = stubCloudError("NOT_FOUND");
  return json(status, body);
}
