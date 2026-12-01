/**
 * Idempotent local demo seed.
 *
 * This script is intentionally local-only: it refuses non-local DATABASE_URLs
 * unless ALLOW_NON_LOCAL_SEED=true is set. It runs migrations first, then
 * upserts a broad demo dataset for Conductor workspaces.
 */

import { createHash } from "node:crypto";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import pg from "pg";
import { galleryUploadStorageKey } from "../src/api/routes/gallery-upload.ts";
import { hashPassword } from "../src/auth/helpers.ts";
import { runMigrations } from "../src/db/migrate.ts";
import { manualSkillDigest, manualSkillManifest } from "../src/skills/manual-skills.ts";
import { skillCoverPath, skillCoverStorageKey } from "../src/skills/skill-cover.ts";
import { getStorageDriver } from "../src/storage/index.ts";
import { assertLocalDatabase, databaseUrl, LOCAL_PASSWORD, loadDotEnv, waitForDatabase } from "./seed-local-db.ts";
import { seedUsageActivity } from "./seed-local-usage-activity.ts";

// pg Pool required: runMigrations currently accepts pg.Pool, not Bun.sql.
const { Pool } = pg;

type PoolClient = InstanceType<typeof Pool>;

const REAL_ARTIFACT_ARCHIVE_PATH = resolve(process.cwd(), ".cache", "seed-fixtures", "real-artifacts.tgz");
const REAL_ARTIFACT_FIXTURE_HELP =
  "Set LOCAL_REAL_ARTIFACTS_ARCHIVE_URL or place the archive at worker-engine/.cache/seed-fixtures/real-artifacts.tgz.";

type ArtifactFixtureSource = "real" | "fallback";

const ids = {
  team: {
    main: "11111111-1111-4111-8111-111111111111",
    client: "11111111-1111-4111-8111-111111111112",
  },
  user: {
    admin: "22222222-2222-4222-8222-222222222221",
    owner: "22222222-2222-4222-8222-222222222222",
    designer: "22222222-2222-4222-8222-222222222223",
    marketer: "22222222-2222-4222-8222-222222222224",
    viewer: "22222222-2222-4222-8222-222222222225",
    client: "22222222-2222-4222-8222-222222222226",
    claimed: "22222222-2222-4222-8222-222222222227",
  },
  project: {
    mainInbox: "33333333-3333-4333-8333-333333333330",
    atlas: "33333333-3333-4333-8333-333333333331",
    northstar: "33333333-3333-4333-8333-333333333332",
    deck: "33333333-3333-4333-8333-333333333333",
    library: "33333333-3333-4333-8333-333333333334",
    archived: "33333333-3333-4333-8333-333333333335",
    client: "33333333-3333-4333-8333-333333333336",
    clientInbox: "33333333-3333-4333-8333-333333333337",
    launch: "33333333-3333-4333-8333-333333333339",
  },
  folder: {
    atlasResearch: "44444444-4444-4444-8444-444444444441",
    atlasCompetitors: "44444444-4444-4444-8444-444444444442",
    atlasBrand: "44444444-4444-4444-8444-444444444443",
    atlasWeb: "44444444-4444-4444-8444-444444444444",
    deckSlides: "44444444-4444-4444-8444-444444444445",
    libraryExports: "44444444-4444-4444-8444-444444444446",
    northstarBrand: "44444444-4444-4444-8444-444444444447",
  },
  file: {
    atlasDesign: "55555555-5555-4555-8555-555555555551",
    atlasBrief: "55555555-5555-4555-8555-555555555552",
    atlasCompetitors: "55555555-5555-4555-8555-555555555553",
    atlasReference: "55555555-5555-4555-8555-555555555554",
    atlasArtifact: "55555555-5555-4555-8555-555555555555",
    deckArtifact: "55555555-5555-4555-8555-555555555556",
    libraryTokens: "55555555-5555-4555-8555-555555555557",
    northstarArtifact: "55555555-5555-4555-8555-555555555558",
  },
  version: {
    atlasDesign: "66666666-6666-4666-8666-666666666661",
    atlasBrief: "66666666-6666-4666-8666-666666666662",
    atlasCompetitors: "66666666-6666-4666-8666-666666666663",
    libraryTokens: "66666666-6666-4666-8666-666666666664",
  },
  task: {
    atlasLp: "77777777-7777-4777-8777-777777777771",
    pulseDirection: "77777777-7777-4777-8777-777777777772",
    northstarSite: "77777777-7777-4777-8777-777777777773",
    q3Deck: "77777777-7777-4777-8777-777777777774",
    edgepayFailed: "77777777-7777-4777-8777-777777777775",
    draft: "77777777-7777-4777-8777-777777777776",
  },
  run: {
    atlasLp: "88888888-8888-4888-8888-888888888881",
    pulseDirection: "88888888-8888-4888-8888-888888888882",
    northstarSite: "88888888-8888-4888-8888-888888888883",
    q3Deck: "88888888-8888-4888-8888-888888888884",
    edgepayFailed: "88888888-8888-4888-8888-888888888885",
    atlasRevision: "88888888-8888-4888-8888-888888888886",
  },
  explore: {
    gallery: seq("91919191", 7),
    skill: seq("92929292", 5),
    skillVersion: seq("93939393", 5),
    mcpServer: seq("94949494", 3),
    mcpVersion: seq("95959595", 3),
    mcpInstallation: seq("96969696", 3),
    mcpBinding: seq("97979797", 3),
    appConnection: ["98989898-0000-4000-8000-000000000001", "98989898-0000-4000-8000-000000000002"],
    appScope: "99999999-0000-4000-8000-000000000001",
    task: ["a1a1a1a1-0000-4000-8000-000000000001", "a1a1a1a1-0000-4000-8000-000000000002"],
    session: ["a2a2a2a2-0000-4000-8000-000000000001", "a2a2a2a2-0000-4000-8000-000000000002"],
    message: "a3a3a3a3-0000-4000-8000-000000000001",
    skillCoverMedia: seq("a4a4a4a4", 3),
  },
};

const EXPLORE_SEED = {
  gallery: { published: 6, motion: 3 },
  appActivity: { total: 6, ok: 4 },
  featuredAgent: "claude-fable-5-2",
  /** Both featured: a skill with a still cover, a prompt with a clip and its poster. */
  skillCovers: { image: "brand-guidelines", video: "hero-headline" },
} as const;


const users = [
  {
    id: ids.user.admin,
    email: "admin@somic.local",
    name: "Local Admin",
    role: "admin",
    teamId: ids.team.main,
    teamRole: "owner",
  },
  {
    id: ids.user.owner,
    email: "owner@somic.local",
    name: "Olivia Owner",
    role: "user",
    teamId: ids.team.main,
    teamRole: "owner",
  },
  {
    id: ids.user.designer,
    email: "designer@somic.local",
    name: "Daria Designer",
    role: "user",
    teamId: ids.team.main,
    teamRole: "admin",
  },
  {
    id: ids.user.marketer,
    email: "marketer@somic.local",
    name: "Maya Marketer",
    role: "user",
    teamId: ids.team.main,
    teamRole: "member",
  },
  {
    id: ids.user.viewer,
    email: "viewer@somic.local",
    name: "Vera Viewer",
    role: "user",
    teamId: ids.team.main,
    teamRole: "member",
  },
  {
    id: ids.user.client,
    email: "client@client.local",
    name: "Clara Client",
    role: "user",
    teamId: ids.team.client,
    teamRole: "owner",
  },
] as const;

const now = new Date("2026-04-24T17:00:00.000Z");

const EXPLORE_SEED_SKILLS = [
  {
    slug: "brand-guidelines",
    name: "Brand guidelines",
    description: "Apply the project's brand voice and visual rules.",
    content: "# Brand guidelines\n\nUse the project's approved voice, tokens, and visual references.",
    kind: "skill",
    visibility: "public",
    createdBy: ids.user.admin,
  },
  {
    slug: "team-tone",
    name: "Team tone",
    description: "Keep launch copy aligned with the team's writing style.",
    content: "# Team tone\n\nWrite clearly, directly, and with calm confidence.",
    kind: "skill",
    visibility: "team",
    createdBy: ids.user.designer,
  },
  {
    slug: "community-landing-copy",
    name: "Community landing copy",
    description: "A community-authored structure for concise landing pages.",
    content: "# Community landing copy\n\nLead with the outcome, then proof, then one clear action.",
    kind: "skill",
    visibility: "public",
    createdBy: ids.user.marketer,
  },
  {
    slug: "launch-email",
    name: "Launch email",
    description: "A reusable team prompt for a product launch email.",
    content: "Write a concise launch email with one benefit-led subject and one call to action.",
    kind: "prompt",
    visibility: "team",
    createdBy: ids.user.designer,
  },
  {
    slug: "hero-headline",
    name: "Hero headline",
    description: "A public prompt for a clear landing-page hero.",
    content: "Write five specific hero headlines that promise the customer's outcome without hype.",
    kind: "prompt",
    visibility: "public",
    createdBy: ids.user.marketer,
  },
] as const;

function daysAgo(days: number): Date {
  return new Date(now.getTime() - days * 24 * 60 * 60 * 1000);
}

function json(value: unknown): string {
  return JSON.stringify(value);
}

function sha256(content: string): string {
  return createHash("sha256").update(content).digest("hex");
}

/** One tiny 64x36 PNG, the clip's own frame size, for every seeded thumbnail, still cover, and poster. */
function seedImage(): Promise<Uint8Array> {
  return Bun.file(new URL("./__fixtures__/seed-image.png", import.meta.url)).bytes();
}

function seq(prefix: string, count: number): string[] {
  return Array.from({ length: count }, (_, index) => `${prefix}-0000-4000-8000-${String(index + 1).padStart(12, "0")}`);
}

/** `col = EXCLUDED.col` for each column of an upsert. */
function excludedSet(...columns: string[]): string {
  return columns.map((column) => `${column} = EXCLUDED.${column}`).join(", ");
}

async function writeTextFile(relativePath: string, content: string): Promise<{ size: number; checksum: string }> {
  const abs = resolve(process.cwd(), relativePath);
  await mkdir(dirname(abs), { recursive: true });
  await writeFile(abs, content, "utf8");
  return { size: Buffer.byteLength(content), checksum: sha256(content) };
}

function storageKey(teamId: string, projectId: string, fileId: string, ext: string): string {
  return `teams/${teamId}/projects/${projectId}/files/${fileId}/v1${ext}`;
}

async function seedTeams(pool: PoolClient): Promise<void> {
  await pool.query(
    `INSERT INTO teams (id, name, slug, domain_allowlist, join_code, feature_flags, design_md)
     VALUES
       ($1, 'Awesomic Studio Local', 'somic-local', ARRAY['somic.local'], '11111111-aaaa-4aaa-8aaa-111111111111',
        $2::jsonb,
        '# Awesomic Studio Local\n\nUse crisp B2B SaaS visual language, high-contrast product screenshots, and concrete conversion copy.'),
       ($3, 'Client Demo Team', 'client-demo', ARRAY['client.local'], '11111111-bbbb-4bbb-8bbb-111111111112',
        $4::jsonb,
        '# Client Demo Team\n\nA separate team used to verify local tenant isolation.')
     ON CONFLICT (slug) DO UPDATE SET
       name = EXCLUDED.name,
       domain_allowlist = EXCLUDED.domain_allowlist,
       join_code = EXCLUDED.join_code,
       feature_flags = EXCLUDED.feature_flags,
       design_md = EXCLUDED.design_md`,
    [ids.team.main, json({ projects: true }), ids.team.client, json({ projects: true })],
  );
}

async function seedUsers(pool: PoolClient): Promise<void> {
  const passwordHash = await hashPassword(LOCAL_PASSWORD);
  for (const user of users) {
    await pool.query(
      `INSERT INTO users (id, email, password_hash, name, role, team_id, email_verified, verification_token, disabled)
       VALUES ($1, $2, $3, $4, $5, $6, true, NULL, false)
       ON CONFLICT (email) DO UPDATE SET
         password_hash = EXCLUDED.password_hash,
         name = EXCLUDED.name,
         role = EXCLUDED.role,
         team_id = EXCLUDED.team_id,
         email_verified = true,
         verification_token = NULL,
         disabled = false`,
      [user.id, user.email, passwordHash, user.name, user.role, user.teamId],
    );
    await pool.query(
      `INSERT INTO memberships (user_id, team_id, role, invited_by)
       VALUES ($1, $2, $3, $4)
       ON CONFLICT (user_id, team_id) DO UPDATE SET role = EXCLUDED.role, invited_by = EXCLUDED.invited_by`,
      [user.id, user.teamId, user.teamRole, ids.user.admin],
    );
  }
}



async function upsertProject(
  pool: PoolClient,
  project: {
    id: string;
    teamId: string;
    name: string;
    slug: string;
    description: string;
    visibility: "private" | "team";
    defaultAccess: "view" | "edit";
    kind?: "standard" | "inbox";
    status?: "active" | "archived";
    createdBy: string;
  },
): Promise<void> {
  const kind = project.kind ?? "standard";

  if (kind === "inbox") {
    await pool.query(
      `INSERT INTO projects
         (id, team_id, name, slug, description, visibility, default_access, kind, status, created_by, archived_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, 'inbox', $8, $9, CASE WHEN $8 = 'archived' THEN NOW() - interval '14 days' ELSE NULL END)
       ON CONFLICT (team_id) WHERE kind = 'inbox' DO UPDATE SET
         name = EXCLUDED.name,
         slug = EXCLUDED.slug,
         description = EXCLUDED.description,
         visibility = EXCLUDED.visibility,
         default_access = EXCLUDED.default_access,
         status = EXCLUDED.status,
         created_by = EXCLUDED.created_by,
         archived_at = EXCLUDED.archived_at`,
      [
        project.id,
        project.teamId,
        project.name,
        project.slug,
        project.description,
        project.visibility,
        project.defaultAccess,
        project.status ?? "active",
        project.createdBy,
      ],
    );
    return;
  }

  await pool.query(
    `INSERT INTO projects
       (id, team_id, name, slug, description, visibility, default_access, kind, status, created_by, archived_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, CASE WHEN $9 = 'archived' THEN NOW() - interval '14 days' ELSE NULL END)
     ON CONFLICT (id) DO UPDATE SET
       team_id = EXCLUDED.team_id,
       name = EXCLUDED.name,
       slug = EXCLUDED.slug,
       description = EXCLUDED.description,
       visibility = EXCLUDED.visibility,
       default_access = EXCLUDED.default_access,
       kind = EXCLUDED.kind,
       status = EXCLUDED.status,
       created_by = EXCLUDED.created_by,
       archived_at = EXCLUDED.archived_at`,
    [
      project.id,
      project.teamId,
      project.name,
      project.slug,
      project.description,
      project.visibility,
      project.defaultAccess,
      kind,
      project.status ?? "active",
      project.createdBy,
    ],
  );
}

async function seedProjects(pool: PoolClient): Promise<void> {
  await upsertProject(pool, {
    id: ids.project.mainInbox,
    teamId: ids.team.main,
    name: "Inbox",
    slug: "inbox",
    description: "Default landing place for local demo generations.",
    visibility: "team",
    defaultAccess: "edit",
    kind: "inbox",
    createdBy: ids.user.admin,
  });
  await upsertProject(pool, {
    id: ids.project.atlas,
    teamId: ids.team.main,
    name: "Dream AI App Landing Page",
    slug: "dream-ai-app-landing-page",
    description: "Real production landing-page generation imported for local previews.",
    visibility: "team",
    defaultAccess: "edit",
    createdBy: ids.user.owner,
  });
  await upsertProject(pool, {
    id: ids.project.northstar,
    teamId: ids.team.main,
    name: "Brewmont Coffee Site",
    slug: "brewmont-coffee-site",
    description: "Real production multi-page marketing site imported for local previews.",
    visibility: "private",
    defaultAccess: "view",
    createdBy: ids.user.owner,
  });
  await upsertProject(pool, {
    id: ids.project.deck,
    teamId: ids.team.main,
    name: "Coachella Festival Guide Deck",
    slug: "coachella-festival-guide-deck",
    description: "Real production presentation deck imported for local previews.",
    visibility: "team",
    defaultAccess: "edit",
    createdBy: ids.user.marketer,
  });
  await upsertProject(pool, {
    id: ids.project.library,
    teamId: ids.team.main,
    name: "Visual System Library",
    slug: "visual-system-library",
    description: "Shared brand assets, tokens, and reusable references.",
    visibility: "team",
    defaultAccess: "view",
    createdBy: ids.user.designer,
  });
  await upsertProject(pool, {
    id: ids.project.archived,
    teamId: ids.team.main,
    name: "Archived Spring Campaign",
    slug: "archived-spring-campaign",
    description: "Archived project for admin/status filters.",
    visibility: "team",
    defaultAccess: "view",
    status: "archived",
    createdBy: ids.user.admin,
  });
  await upsertProject(pool, {
    id: ids.project.launch,
    teamId: ids.team.main,
    name: "Launch",
    slug: "launch",
    description: "Explore catalog fixture for shared app, skill, and remix flows.",
    visibility: "team",
    defaultAccess: "view",
    createdBy: ids.user.designer,
  });
  await upsertProject(pool, {
    id: ids.project.clientInbox,
    teamId: ids.team.client,
    name: "Inbox",
    slug: "inbox",
    description: "Default landing place for client-team demo generations.",
    visibility: "team",
    defaultAccess: "edit",
    kind: "inbox",
    createdBy: ids.user.client,
  });
  await upsertProject(pool, {
    id: ids.project.client,
    teamId: ids.team.client,
    name: "Client Team Sandbox",
    slug: "client-team-sandbox",
    description: "Separate tenant used to verify scoping.",
    visibility: "team",
    defaultAccess: "edit",
    createdBy: ids.user.client,
  });

  const collaborators = [
    [ids.project.northstar, ids.user.designer, "editor"],
    [ids.project.northstar, ids.user.viewer, "viewer"],
    [ids.project.library, ids.user.viewer, "viewer"],
    [ids.project.launch, ids.user.viewer, "editor"],
    [ids.project.launch, ids.user.marketer, "viewer"],
  ];
  for (const row of collaborators) {
    await pool.query(
      `INSERT INTO project_collaborators (project_id, user_id, role, added_by)
       VALUES ($1, $2, $3, $4)
       ON CONFLICT (project_id, user_id) DO UPDATE SET role = EXCLUDED.role, added_by = EXCLUDED.added_by`,
      [row[0], row[1], row[2], ids.user.owner],
    );
  }

  await pool.query(
    `INSERT INTO projects (team_id, name, slug, description, kind, visibility, status)
     SELECT id, 'Inbox', 'inbox',
            'Default landing place for local demo generations.',
            'inbox', 'team', 'active'
       FROM teams t
      WHERE NOT EXISTS (
        SELECT 1 FROM projects p WHERE p.team_id = t.id AND p.kind = 'inbox'
      )
     ON CONFLICT (team_id, slug) DO NOTHING`,
  );
}

async function seedExploreGallery(pool: PoolClient): Promise<void> {
  const rows = [
    ["Coffee launch", "landing-page", ids.user.designer, "free", true],
    ["Finance dashboard", "apps", ids.user.marketer, "free", true],
    ["Festival guide", "presentations", ids.user.client, "free", true],
    ["Ceramics identity", "branding", ids.user.designer, "free", false],
    ["Product launch email", "emails", ids.user.marketer, "free", false],
    ["Travel campaign", "social-media", ids.user.viewer, "premium", false],
    ["Pending portfolio", "landing-page", ids.user.viewer, "free", false],
  ] as const;
  await pool.query(`UPDATE users SET profile_public = FALSE WHERE id = $1`, [ids.user.client]);
  const storage = getStorageDriver();
  const media = await seedImage();
  const mediaIds = seq("aaaaaaaa", rows.length);
  for (const [index, row] of rows.entries()) {
    const published = index < EXPLORE_SEED.gallery.published;
    const itemId = ids.explore.gallery[index]!;
    const mediaId = String(mediaIds[index]);
    const thumbnailUrl = `/trends/${itemId}/uploads/${mediaId}.png`;
    await storage.put(
      galleryUploadStorageKey({ itemId, mediaId, ext: "png" }),
      new Blob([Buffer.from(media)]).stream(),
      {
        contentType: "image/png",
        sizeBytes: media.byteLength,
        idempotencyKey: `seed-explore-gallery-${itemId}`,
      },
    );
    await pool.query(`UPDATE users SET avatar_url = $1 WHERE id = $2`, [thumbnailUrl, row[2]]);
    await pool.query(
      `INSERT INTO gallery_items
         (id, title, category, thumbnail_url, submitted_url, motion_url, access_type, sort_order,
          is_published, status, submitted_by, added_by, prompt, tags, metadata, models)
       VALUES ($1, $2, $3, $4, $4, $5, $6, $7, $8, $9, $10, $11, $12,
               $13::jsonb, $14::jsonb, $15::jsonb)
       ON CONFLICT (id) DO UPDATE SET ${excludedSet("title", "category", "thumbnail_url", "submitted_url", "motion_url", "access_type", "sort_order", "is_published", "status", "submitted_by", "added_by", "prompt", "tags", "metadata", "models")}`,
      [
        ids.explore.gallery[index],
        row[0],
        row[1],
        thumbnailUrl,
        index < EXPLORE_SEED.gallery.motion ? `/seed/explore/motion-${index + 1}.mp4` : null,
        row[3],
        index,
        published,
        published ? "approved" : "pending",
        row[2],
        ids.user.admin,
        `Original private maker prompt ${index + 1}`,
        json(["explore", row[1]]),
        json({ description: `${row[0]} made with Awesomic for local Explore QA.` }),
        json(index % 2 === 0 ? ["claude-fable-5"] : ["gpt-5.6-sol"]),
      ],
    );
  }
}

async function seedExploreSkills(pool: PoolClient): Promise<void> {
  for (const [index, fixture] of EXPLORE_SEED_SKILLS.entries()) {
    const manifest = manualSkillManifest(fixture.content);
    await pool.query(
      `INSERT INTO skills
         (id, slug, name, description, owner_team_id, created_by, visibility, category, tags,
          source_kind, source_path, status, kind)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::text[], $10, 'SKILL.md', 'active', $11)
       ON CONFLICT (id) DO UPDATE SET ${excludedSet("slug", "name", "description", "owner_team_id", "created_by", "visibility", "category", "tags", "source_kind", "source_path", "status", "kind")}`,
      [
        ids.explore.skill[index],
        fixture.slug,
        fixture.name,
        fixture.description,
        ids.team.main,
        fixture.createdBy,
        fixture.visibility,
        fixture.kind === "prompt" ? "Prompts" : "Brand Kit",
        fixture.kind === "prompt" ? ["prompt", "launch"] : ["brand", "writing"],
        "manual",
        fixture.kind,
      ],
    );
    await pool.query(
      `INSERT INTO skill_versions
         (id, skill_id, version_label, content_digest, manifest, file_count, size_bytes,
          validation_status, risk_level, created_by)
       VALUES ($1, $2, 'v1', $3, $4::jsonb, 1, $5, 'passed', 'low', $6)
       ON CONFLICT (id) DO UPDATE SET ${excludedSet("content_digest", "manifest", "size_bytes", "validation_status")}`,
      [
        ids.explore.skillVersion[index],
        ids.explore.skill[index],
        manualSkillDigest(manifest),
        json(manifest),
        Buffer.byteLength(fixture.content),
        fixture.createdBy,
      ],
    );
    await pool.query(`UPDATE skills SET latest_version_id = $1 WHERE id = $2`, [
      ids.explore.skillVersion[index],
      ids.explore.skill[index],
    ]);
  }
}

/** Covers are stored as finished files, so local Explore shows both kinds without ffmpeg or the media worker. */
async function seedExploreSkillCovers(pool: PoolClient): Promise<void> {
  const storage = getStorageDriver();
  const skillIdBySlug = (slug: string) =>
    String(ids.explore.skill[EXPLORE_SEED_SKILLS.findIndex((fixture) => fixture.slug === slug)]);
  const imageSkillId = skillIdBySlug(EXPLORE_SEED.skillCovers.image);
  const videoSkillId = skillIdBySlug(EXPLORE_SEED.skillCovers.video);
  const [imageMedia, videoMedia, posterMedia] = ids.explore.skillCoverMedia.map(String);
  const clip = await Bun.file(new URL("./__fixtures__/seed-cover.mp4", import.meta.url)).bytes();
  const still = await seedImage();
  const image = { skillId: imageSkillId, mediaId: String(imageMedia), ext: "png", bytes: still };
  const video = { skillId: videoSkillId, mediaId: String(videoMedia), ext: "mp4", bytes: clip };
  // The poster has the clip's exact 64x36 frame, so it never letterboxes around the playing video.
  const poster = { skillId: videoSkillId, mediaId: String(posterMedia), ext: "png", bytes: still };
  for (const file of [image, video, poster]) {
    await storage.put(skillCoverStorageKey(file), new Blob([Buffer.from(file.bytes)]).stream(), {
      contentType: file.ext === "mp4" ? "video/mp4" : "image/png",
      sizeBytes: file.bytes.byteLength,
      idempotencyKey: `seed-explore-skill-cover-${file.mediaId}`,
    });
  }
  await pool.query(`UPDATE skills SET cover_url = $2, cover_poster_url = NULL WHERE id = $1`, [
    imageSkillId,
    skillCoverPath(image),
  ]);
  await pool.query(`UPDATE skills SET cover_url = $2, cover_poster_url = $3 WHERE id = $1`, [
    videoSkillId,
    skillCoverPath(video),
    skillCoverPath(poster),
  ]);
}

async function seedExploreMcp(pool: PoolClient): Promise<void> {
  const fixtures = [
    {
      slug: "figma",
      name: "Figma",
      description: "Read design files and inspect frames.",
      sourceKind: "verified_remote",
      visibility: "public",
      scopeType: "team",
      scopeId: null,
      transport: "somic_gateway",
    },
    {
      slug: "slack",
      name: "Slack",
      description: "Read channels and send team messages.",
      sourceKind: "verified_remote",
      visibility: "public",
      scopeType: "team",
      scopeId: null,
      transport: "somic_gateway",
    },
    {
      slug: "local-copywriter",
      name: "Local copywriter",
      description: "A custom local app available only to the seeded designer.",
      sourceKind: "team_private",
      visibility: "team",
      scopeType: "user",
      scopeId: ids.user.designer,
      transport: "streamable_http",
    },
  ] as const;
  for (const [index, fixture] of fixtures.entries()) {
    // Verified catalog servers (Figma, Slack) already ship via migrations; reuse their rows instead of a second slug.
    const catalogRow = (
      await pool.query<{ id: string; latest_version_id: string | null }>(
        `SELECT id, latest_version_id FROM mcp_servers WHERE slug = $1 AND id <> $2`,
        [fixture.slug, ids.explore.mcpServer[index]],
      )
    ).rows[0];
    const serverId = catalogRow?.id ?? ids.explore.mcpServer[index];
    const versionId = catalogRow?.latest_version_id ?? ids.explore.mcpVersion[index];
    if (!catalogRow) {
      await pool.query(
        `INSERT INTO mcp_servers
         (id, slug, display_name, description, category, tags, visibility, source_kind,
          owner_team_id, created_by, status)
       VALUES ($1, $2, $3, $4, 'Productivity', $5::text[], $6, $7, $8, $9, 'active')
       ON CONFLICT (id) DO UPDATE SET ${excludedSet("slug", "display_name", "description", "visibility", "source_kind", "owner_team_id", "created_by", "status")}`,
        [
          ids.explore.mcpServer[index],
          fixture.slug,
          fixture.name,
          fixture.description,
          ["explore", "productivity"],
          fixture.visibility,
          fixture.sourceKind,
          fixture.sourceKind === "team_private" ? ids.team.main : null,
          fixture.sourceKind === "team_private" ? ids.user.designer : ids.user.admin,
        ],
      );
      await pool.query(
        `INSERT INTO mcp_server_versions
         (id, server_id, version_label, protocol_version, transport_kind, endpoint_url,
          tool_manifest, content_digest, risk_level, validation_status)
       VALUES ($1, $2, 'v1', '2025-03-26', $3, $4, $5::jsonb, $6, 'low', 'passed')
       ON CONFLICT (id) DO UPDATE SET ${excludedSet("transport_kind", "endpoint_url", "tool_manifest", "content_digest", "validation_status")}`,
        [
          ids.explore.mcpVersion[index],
          ids.explore.mcpServer[index],
          fixture.transport,
          fixture.transport === "streamable_http" ? "http://127.0.0.1:5599/mcp" : null,
          json([
            {
              name: `${fixture.slug}_read`,
              label: `Read ${fixture.name}`,
              capabilityClass: "read",
              defaultPolicy: "always_allow",
              description: fixture.description,
              externalSystem: fixture.slug,
              dataSensitivity: "low",
              idempotent: true,
            },
          ]),
          sha256(`${fixture.slug}:v1`),
        ],
      );
      await pool.query(`UPDATE mcp_servers SET latest_version_id = $1 WHERE id = $2`, [
        ids.explore.mcpVersion[index],
        ids.explore.mcpServer[index],
      ]);
    }
    await pool.query(
      `INSERT INTO mcp_installations
         (id, team_id, server_id, version_id, installed_by, status, health_status, last_checked_at)
       VALUES ($1, $2, $3, $4, $5, 'configured', 'healthy', NOW())
       ON CONFLICT (id) DO UPDATE SET ${excludedSet("version_id", "status", "health_status", "last_checked_at")}`,
      [ids.explore.mcpInstallation[index], ids.team.main, serverId, versionId, ids.user.designer],
    );
    await pool.query(
      `INSERT INTO mcp_bindings
         (id, team_id, installation_id, server_id, version_id, scope_type, scope_id,
          enabled, priority, activation_mode, created_by)
       VALUES ($1, $2, $3, $4, $5, $6, $7, TRUE, 100, 'available', $8)
       ON CONFLICT (id) DO UPDATE SET ${excludedSet("version_id", "scope_type", "scope_id", "enabled")}`,
      [
        ids.explore.mcpBinding[index],
        ids.team.main,
        ids.explore.mcpInstallation[index],
        serverId,
        versionId,
        fixture.scopeType,
        fixture.scopeId,
        ids.user.designer,
      ],
    );
  }
}

async function seedExploreChat(pool: PoolClient): Promise<void> {
  const remixText = `Remixed from "Coffee launch" /showcase/${ids.explore.gallery[0]}`;
  await pool.query(
    `INSERT INTO tasks (id, title, status, team_id, created_by, project_id, agent_provider)
     VALUES ($1, 'Launch remix with brand skill', 'completed', $2, $3, $4, 'claude')
     ON CONFLICT (id) DO UPDATE SET ${excludedSet("title", "status", "team_id", "created_by", "project_id")}`,
    [ids.explore.task[0], ids.team.main, ids.user.designer, ids.project.launch],
  );
  await pool.query(
    `INSERT INTO chat_scopes (task_id, scope_kind, project_id)
     VALUES ($1, 'project', $2)
     ON CONFLICT (task_id) WHERE scope_kind = 'project' DO UPDATE SET project_id = EXCLUDED.project_id`,
    [ids.explore.task[0], ids.project.launch],
  );
  await pool.query(
    `INSERT INTO agent_sessions (id, task_id, provider, cwd_path, status, last_message_at)
     VALUES ($1, $2, 'claude', '/tmp/somic-seed-launch', 'idle', NOW())
     ON CONFLICT (id) DO UPDATE SET task_id = EXCLUDED.task_id, status = EXCLUDED.status, last_message_at = EXCLUDED.last_message_at`,
    [ids.explore.session[0], ids.explore.task[0]],
  );
  await pool.query(
    `INSERT INTO agent_messages (id, session_id, seq, role, message_type, content)
     VALUES ($1, $2, 1, 'user', 'message', $3::jsonb)
     ON CONFLICT (id) DO UPDATE SET content = EXCLUDED.content`,
    [
      ids.explore.message,
      ids.explore.session[0],
      json({
        type: "message",
        role: "user",
        text: remixText,
        skills: [
          {
            id: ids.explore.skill[0],
            slug: "brand-guidelines",
            name: "Brand guidelines",
            insertAt: remixText.length,
          },
        ],
      }),
    ],
  );
  await pool.query(
    `INSERT INTO task_messages (id, task_id, role, content, message_type)
     VALUES ($1, $2, 'user', $3, 'text')
     ON CONFLICT (id) DO UPDATE SET content = EXCLUDED.content`,
    [ids.explore.message, ids.explore.task[0], remixText],
  );
  await pool.query(
    `INSERT INTO tasks (id, title, status, team_id, created_by, project_id, agent_provider)
     VALUES ($1, 'Atlas app activity', 'completed', $2, $3, $4, 'claude')
     ON CONFLICT (id) DO UPDATE SET ${excludedSet("title", "status", "team_id", "created_by", "project_id")}`,
    [ids.explore.task[1], ids.team.main, ids.user.designer, ids.project.atlas],
  );
  await pool.query(
    `INSERT INTO agent_sessions (id, task_id, provider, cwd_path, status, last_message_at)
     VALUES ($1, $2, 'claude', '/tmp/somic-seed-atlas-activity', 'idle', NOW())
     ON CONFLICT (id) DO UPDATE SET task_id = EXCLUDED.task_id, status = EXCLUDED.status, last_message_at = EXCLUDED.last_message_at`,
    [ids.explore.session[1], ids.explore.task[1]],
  );
}

async function seedExploreApps(pool: PoolClient): Promise<void> {
  const catalog = [
    ["notion", "Notion", "https://cdn.example.test/notion.svg", "oauth"],
    ["gmail", "Gmail", "https://cdn.example.test/gmail.svg", "oauth"],
    ["googlecalendar", "Google Calendar", "https://cdn.example.test/google-calendar.svg", "oauth"],
  ] as const;
  for (const row of catalog) {
    await pool.query(
      `INSERT INTO app_catalog (toolkit, name, logo_url, connect_kind, auth_config_id)
       VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT (toolkit) DO UPDATE SET ${excludedSet("name", "logo_url", "connect_kind", "auth_config_id")}, updated_at = NOW()`,
      [row[0], row[1], row[2], row[3], `fake_${row[0]}_auth`],
    );
  }
  const connections = [
    [ids.explore.appConnection[0], "notion", "fake_notion_designer", "Designer workspace", "active"],
    [ids.explore.appConnection[1], "gmail", "fake_gmail_designer", "designer@fake.local", "expired"],
  ] as const;
  let notionConnectionId = ids.explore.appConnection[0];
  for (const row of connections) {
    const result = await pool.query<{ id: string }>(
      `INSERT INTO user_app_connections
         (id, user_id, toolkit, external_account_id, account_label, status, enabled, last_used_at)
       VALUES ($1, $2, $3, $4, $5, $6, TRUE, NOW() - interval '1 hour')
       ON CONFLICT (user_id, toolkit) WHERE status IN ('active', 'expired') DO UPDATE SET ${excludedSet("external_account_id", "account_label", "status", "enabled", "last_used_at")}, updated_at = NOW()
       RETURNING id::text`,
      [row[0], ids.user.designer, row[1], row[2], row[3], row[4]],
    );
    if (row[1] === "notion") notionConnectionId = result.rows[0]?.id ?? notionConnectionId;
  }
  await pool.query(
    `INSERT INTO user_app_scopes (id, connection_id, user_id, toolkit, scope_type, scope_id)
     VALUES ($1, $2, $3, 'notion', 'project', $4)
     ON CONFLICT (connection_id) DO UPDATE SET ${excludedSet("user_id", "toolkit", "scope_type", "scope_id")}, updated_at = NOW()`,
    [ids.explore.appScope, notionConnectionId, ids.user.designer, ids.project.launch],
  );
  const callIds = seq("a4a4a4a4", EXPLORE_SEED.appActivity.total);
  for (let index = 0; index < EXPLORE_SEED.appActivity.total; index += 1) {
    const failed = index >= EXPLORE_SEED.appActivity.ok;
    await pool.query(
      `INSERT INTO app_call_log
         (id, connection_id, user_id, toolkit, tool_slug, status, error_code,
          duration_ms, session_id, project_id, created_at)
       VALUES ($1, $2, $3, 'notion', $4, $5, $6, $7, $8, $9, NOW() - $10 * interval '1 hour')
       ON CONFLICT (id) DO UPDATE SET ${excludedSet("tool_slug", "status", "error_code", "duration_ms", "session_id", "project_id", "created_at")}`,
      [
        callIds[index],
        notionConnectionId,
        ids.user.designer,
        index % 2 === 0 ? "notion_search" : "notion_create_page",
        failed ? "failed" : "ok",
        failed ? (index === 4 ? "timeout" : "provider_error") : null,
        failed ? null : 120 + index * 15,
        index < 3 ? ids.explore.session[0] : ids.explore.session[1],
        index < 3 ? ids.project.launch : ids.project.atlas,
        index + 1,
      ],
    );
  }
}

async function seedExploreFeatured(pool: PoolClient): Promise<void> {
  const rows = [
    ["gallery_item", ids.explore.gallery[0]],
    ["gallery_item", ids.explore.gallery[1]],
    ["gallery_item", ids.explore.gallery[2]],
    ["skill", ids.explore.skill[0]],
    ["skill", ids.explore.skill[4]],
    ["app_toolkit", "googlecalendar"],
    ["agent", EXPLORE_SEED.featuredAgent],
  ] as const;
  for (const [position, row] of rows.entries()) {
    await pool.query(
      `INSERT INTO explore_featured (item_type, item_ref, position)
       VALUES ($1, $2, $3)
       ON CONFLICT (item_type, item_ref) DO UPDATE SET
         position = EXCLUDED.position`,
      [row[0], row[1], position],
    );
  }
}

async function seedFolders(pool: PoolClient): Promise<void> {
  const folders = [
    [
      ids.folder.atlasResearch,
      ids.project.atlas,
      null,
      "Research",
      "Competitive notes and market inputs",
      10,
      ids.user.marketer,
    ],
    [
      ids.folder.atlasCompetitors,
      ids.project.atlas,
      ids.folder.atlasResearch,
      "Competitors",
      "Comparative pages and claims",
      11,
      ids.user.marketer,
    ],
    [
      ids.folder.atlasBrand,
      ids.project.atlas,
      null,
      "Brand",
      "Design direction and source assets",
      20,
      ids.user.designer,
    ],
    [ids.folder.atlasWeb, ids.project.atlas, null, "Web", "Generated landing page work", 30, ids.user.owner],
    [ids.folder.deckSlides, ids.project.deck, null, "Slides", "Investor deck slide outputs", 10, ids.user.marketer],
    [
      ids.folder.libraryExports,
      ids.project.library,
      null,
      "Exports",
      "Reusable design-system exports",
      10,
      ids.user.designer,
    ],
    [
      ids.folder.northstarBrand,
      ids.project.northstar,
      null,
      "Coffee Assets",
      "Imported site reference assets",
      10,
      ids.user.designer,
    ],
  ];
  for (const row of folders) {
    await pool.query(
      `INSERT INTO project_folders (id, project_id, parent_folder_id, name, description, sort_order, created_by)
       VALUES ($1, $2, $3, $4, $5, $6, $7)
       ON CONFLICT (id) DO UPDATE SET
         parent_folder_id = EXCLUDED.parent_folder_id,
         name = EXCLUDED.name,
         description = EXCLUDED.description,
         sort_order = EXCLUDED.sort_order,
         created_by = EXCLUDED.created_by,
         deleted_at = NULL`,
      row,
    );
  }
}

async function upsertStoredFile(
  pool: PoolClient,
  file: {
    id: string;
    versionId: string;
    projectId: string;
    folderId: string | null;
    kind: "file" | "video" | "design_md";
    name: string;
    mimeType: string;
    storagePath: string;
    content: string;
    purpose: string;
    uploadedBy: string;
    labels: string[];
  },
): Promise<void> {
  const written = await writeTextFile(join("artifacts", "projects", file.storagePath), file.content);
  await pool.query(
    `INSERT INTO project_files
       (id, project_id, parent_folder_id, kind, name, mime_type, size_bytes, storage_backend, storage_path,
        purpose, agent_context, labels, metadata, upload_status, uploaded_by)
     VALUES ($1, $2, $3, $4, $5, $6, $7, 'local', $8, $9, $10, $11::jsonb, $12::jsonb, 'active', $13)
     ON CONFLICT (id) DO UPDATE SET
       parent_folder_id = EXCLUDED.parent_folder_id,
       kind = EXCLUDED.kind,
       name = EXCLUDED.name,
       mime_type = EXCLUDED.mime_type,
       size_bytes = EXCLUDED.size_bytes,
       storage_path = EXCLUDED.storage_path,
       purpose = EXCLUDED.purpose,
       agent_context = EXCLUDED.agent_context,
       labels = EXCLUDED.labels,
       metadata = EXCLUDED.metadata,
       upload_status = 'active',
       uploaded_by = EXCLUDED.uploaded_by,
       deleted_at = NULL`,
    [
      file.id,
      file.projectId,
      file.folderId,
      file.kind,
      file.name,
      file.mimeType,
      written.size,
      file.storagePath,
      file.purpose,
      `Seeded local demo ${file.kind}.`,
      json(file.labels),
      json({ seeded: true }),
      file.uploadedBy,
    ],
  );
  await pool.query(
    `INSERT INTO project_file_versions (id, file_id, version_number, storage_path, size_bytes, checksum_sha256, change_note, created_by)
     VALUES ($1, $2, 1, $3, $4, $5, 'Local seed version', $6)
     ON CONFLICT (file_id, version_number) DO UPDATE SET
       storage_path = EXCLUDED.storage_path,
       size_bytes = EXCLUDED.size_bytes,
       checksum_sha256 = EXCLUDED.checksum_sha256,
       change_note = EXCLUDED.change_note,
       created_by = EXCLUDED.created_by`,
    [file.versionId, file.id, file.storagePath, written.size, written.checksum, file.uploadedBy],
  );
  await pool.query(`UPDATE project_files SET current_version_id = $1 WHERE id = $2`, [file.versionId, file.id]);
}

async function seedFiles(pool: PoolClient): Promise<void> {
  await upsertStoredFile(pool, {
    id: ids.file.atlasDesign,
    versionId: ids.version.atlasDesign,
    projectId: ids.project.atlas,
    folderId: ids.folder.atlasBrand,
    kind: "design_md",
    name: "DESIGN.md",
    mimeType: "text/markdown",
    storagePath: storageKey(ids.team.main, ids.project.atlas, ids.file.atlasDesign, ".md"),
    content:
      "# Dream AI App Design\n\n- Primary audience: AI product teams\n- Visual tone: confident, modern, conversion-focused\n- Use the imported production artifact as the visual baseline\n",
    purpose: "Project design direction used by downstream agents.",
    uploadedBy: ids.user.designer,
    labels: ["design", "brand", "seed"],
  });
  await upsertStoredFile(pool, {
    id: ids.file.atlasBrief,
    versionId: ids.version.atlasBrief,
    projectId: ids.project.atlas,
    folderId: ids.folder.atlasResearch,
    kind: "file",
    name: "Launch Brief.md",
    mimeType: "text/markdown",
    storagePath: storageKey(ids.team.main, ids.project.atlas, ids.file.atlasBrief, ".md"),
    content:
      "# Dream AI App Brief\n\nImported production landing-page generation for a polished AI app launch.\n\nUse this project to inspect real generated HTML, comments, and revision flows locally.\n",
    purpose: "Source brief for landing-page generation.",
    uploadedBy: ids.user.marketer,
    labels: ["brief", "launch", "seed"],
  });
  await upsertStoredFile(pool, {
    id: ids.file.atlasCompetitors,
    versionId: ids.version.atlasCompetitors,
    projectId: ids.project.atlas,
    folderId: ids.folder.atlasCompetitors,
    kind: "file",
    name: "Competitor Notes.csv",
    mimeType: "text/csv",
    storagePath: storageKey(ids.team.main, ids.project.atlas, ids.file.atlasCompetitors, ".csv"),
    content:
      "company,claim,gap\nNimbusAI,One-click GPU clusters,Lacks enterprise governance\nVectorGrid,Usage analytics,Weak deployment workflow\n",
    purpose: "Competitive research references for the researcher role.",
    uploadedBy: ids.user.marketer,
    labels: ["research", "competitors", "seed"],
  });
  await upsertStoredFile(pool, {
    id: ids.file.libraryTokens,
    versionId: ids.version.libraryTokens,
    projectId: ids.project.library,
    folderId: ids.folder.libraryExports,
    kind: "file",
    name: "Token Export.json",
    mimeType: "application/json",
    storagePath: storageKey(ids.team.main, ids.project.library, ids.file.libraryTokens, ".json"),
    content: json({ color: { accent: "#4F46E5", success: "#16A34A" }, radius: { card: 8, button: 8 } }),
    purpose: "Shared design-system token example.",
    uploadedBy: ids.user.designer,
    labels: ["tokens", "system", "seed"],
  });

  await pool.query(
    `INSERT INTO project_files
       (id, project_id, parent_folder_id, kind, name, external_url, purpose, agent_context, labels, metadata, upload_status, uploaded_by)
     VALUES ($1, $2, $3, 'link', 'Figma Reference', 'https://www.figma.com/community', $4, $5, $6::jsonb, $7::jsonb, 'active', $8)
     ON CONFLICT (id) DO UPDATE SET
       parent_folder_id = EXCLUDED.parent_folder_id,
       name = EXCLUDED.name,
       external_url = EXCLUDED.external_url,
       purpose = EXCLUDED.purpose,
       agent_context = EXCLUDED.agent_context,
       labels = EXCLUDED.labels,
       metadata = EXCLUDED.metadata,
       upload_status = 'active',
       uploaded_by = EXCLUDED.uploaded_by,
       deleted_at = NULL`,
    [
      ids.file.atlasReference,
      ids.project.atlas,
      ids.folder.atlasBrand,
      "External visual inspiration link.",
      "Seeded reference link for local demos.",
      json(["reference", "figma", "seed"]),
      json({ seeded: true, favicon: "figma" }),
      ids.user.designer,
    ],
  );
}

async function upsertRun(
  pool: PoolClient,
  run: {
    id: string;
    taskId: string;
    role: string;
    status: string;
    idempotencyKey: string;
    startedAt: Date;
    endedAt: Date | null;
    parentRunId?: string | null;
    revisionFeedback?: string | null;
    error?: string | null;
    payload?: unknown;
  },
): Promise<void> {
  await pool.query(
    `INSERT INTO runs
       (id, task_id, status, idempotency_key, session_id, role, error, started_at, ended_at, parent_run_id, revision_feedback, payload)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12::jsonb)
     ON CONFLICT (id) DO UPDATE SET
       task_id = EXCLUDED.task_id,
       status = EXCLUDED.status,
       idempotency_key = EXCLUDED.idempotency_key,
       session_id = EXCLUDED.session_id,
       role = EXCLUDED.role,
       error = EXCLUDED.error,
       started_at = EXCLUDED.started_at,
       ended_at = EXCLUDED.ended_at,
       parent_run_id = EXCLUDED.parent_run_id,
       revision_feedback = EXCLUDED.revision_feedback,
       payload = EXCLUDED.payload`,
    [
      run.id,
      run.taskId,
      run.status,
      run.idempotencyKey,
      crypto.randomUUID(),
      run.role,
      run.error ?? null,
      run.startedAt,
      run.endedAt,
      run.parentRunId ?? null,
      run.revisionFeedback ?? null,
      json(run.payload ?? {}),
    ],
  );
}

async function upsertTask(
  pool: PoolClient,
  task: {
    id: string;
    title: string | null;
    role: string;
    status: string;
    teamId: string;
    createdBy: string;
    projectId: string;
    prompt: string;
    createdAt: Date;
  },
): Promise<void> {
  await pool.query(
    `INSERT INTO tasks (id, title, status, team_id, created_by, project_id, created_at, updated_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $7)
     ON CONFLICT (id) DO UPDATE SET
       title = EXCLUDED.title,
       status = EXCLUDED.status,
       team_id = EXCLUDED.team_id,
       created_by = EXCLUDED.created_by,
       project_id = EXCLUDED.project_id,
       updated_at = EXCLUDED.updated_at`,
    [task.id, task.title, task.status, task.teamId, task.createdBy, task.projectId, task.createdAt],
  );
  await pool.query(
    `INSERT INTO task_messages (id, task_id, role, content, message_type, created_at)
     VALUES ($1, $2, 'user', $3, 'text', $4)
     ON CONFLICT (id) DO UPDATE SET content = EXCLUDED.content`,
    [`99999999-9999-4999-8999-${task.id.slice(-12)}`, task.id, task.prompt, task.createdAt],
  );
  await pool.query(
    `INSERT INTO chat_scopes (task_id, scope_kind, project_id)
     VALUES ($1, 'project', $2)
     ON CONFLICT (task_id) WHERE scope_kind = 'project'
       DO UPDATE SET project_id = EXCLUDED.project_id`,
    [task.id, task.projectId],
  );
  await pool.query(
    `INSERT INTO project_messages (id, project_id, author_id, body, task_id, metadata, created_at, updated_at)
     VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7, $7)
     ON CONFLICT (id) DO UPDATE SET
       body = EXCLUDED.body,
       task_id = EXCLUDED.task_id,
       metadata = EXCLUDED.metadata,
       deleted_at = NULL`,
    [
      `aaaaaaaa-9999-4999-8999-${task.id.slice(-12)}`,
      task.projectId,
      task.createdBy,
      task.prompt,
      task.id,
      json({ seeded: true, kind: "task_prompt" }),
      task.createdAt,
    ],
  );
}

async function upsertStep(
  pool: PoolClient,
  step: {
    id: string;
    runId: string;
    phase: string;
    role: string;
    status: "pending" | "running" | "completed" | "failed" | "skipped";
    output?: unknown;
    startedAt: Date;
    endedAt: Date | null;
  },
): Promise<void> {
  await pool.query(
    `INSERT INTO steps (id, run_id, phase, role, status, input, output, attempt, started_at, ended_at)
     VALUES ($1, $2, $3, $4, $5, '{}'::jsonb, $6::jsonb, 1, $7, $8)
     ON CONFLICT (run_id, phase) DO UPDATE SET
       role = EXCLUDED.role,
       status = EXCLUDED.status,
       output = EXCLUDED.output,
       attempt = EXCLUDED.attempt,
       started_at = EXCLUDED.started_at,
       ended_at = EXCLUDED.ended_at`,
    [step.id, step.runId, step.phase, step.role, step.status, json(step.output ?? {}), step.startedAt, step.endedAt],
  );
}

async function seedRunSteps(pool: PoolClient): Promise<void> {
  await pool.query(`DELETE FROM steps WHERE run_id = ANY($1::uuid[])`, [
    [
      ids.run.atlasLp,
      ids.run.pulseDirection,
      ids.run.northstarSite,
      ids.run.q3Deck,
      ids.run.edgepayFailed,
      ids.run.atlasRevision,
    ],
  ]);

  const completedPhases = [
    ["research", "researcher"],
    ["design_direction", "design_director"],
    ["ux_design", "ux_designer"],
    ["content_strategy", "content_strategy"],
    ["style_planner", "graphic_designer"],
    ["ui_design", "ui_designer"],
    ["quality_review", "quality_checker"],
  ] as const;

  let seq = 1;
  for (const [phase, role] of completedPhases) {
    await upsertStep(pool, {
      id: `10000000-0000-4000-8000-${String(seq).padStart(12, "0")}`,
      runId: ids.run.atlasLp,
      phase,
      role,
      status: "completed",
      output:
        phase === "ui_design"
          ? { artifact_path: `${ids.run.atlasLp}/ui_design/index.html` }
          : { summary: `${phase} completed` },
      startedAt: daysAgo(5),
      endedAt: daysAgo(5),
    });
    seq++;
  }

  for (const [phase, role] of [
    ["research", "researcher"],
    ["design_direction", "design_director"],
  ] as const) {
    await upsertStep(pool, {
      id: `10000000-0000-4000-8000-${String(seq).padStart(12, "0")}`,
      runId: ids.run.pulseDirection,
      phase,
      role,
      status: "completed",
      output: { summary: `${phase} completed` },
      startedAt: daysAgo(2),
      endedAt: daysAgo(2),
    });
    seq++;
  }

  for (const phase of ["ui_design_p_index", "ui_design_p_coffees", "ui_design_p_about", "ui_design_p_visit"]) {
    await upsertStep(pool, {
      id: `10000000-0000-4000-8000-${String(seq).padStart(12, "0")}`,
      runId: ids.run.northstarSite,
      phase,
      role: "ui_designer",
      status: "completed",
      output: { artifact_path: `${ids.run.northstarSite}/${phase}/index.html` },
      startedAt: daysAgo(4),
      endedAt: daysAgo(4),
    });
    seq++;
  }

  for (let slide = 1; slide <= 10; slide++) {
    const phase = `ui_design_presentations_p_slide_${String(slide).padStart(2, "0")}`;
    await upsertStep(pool, {
      id: `10000000-0000-4000-8000-${String(seq).padStart(12, "0")}`,
      runId: ids.run.q3Deck,
      phase,
      role: "ui_designer_presentations",
      status: "completed",
      output: { artifact_path: `${ids.run.q3Deck}/${phase}/index.html`, slide },
      startedAt: daysAgo(3),
      endedAt: daysAgo(3),
    });
    seq++;
  }

  await upsertStep(pool, {
    id: `10000000-0000-4000-8000-${String(seq).padStart(12, "0")}`,
    runId: ids.run.edgepayFailed,
    phase: "ui_design",
    role: "ui_designer",
    status: "failed",
    output: {
      error: "HTML validation failed after retry",
      error_summary: "Missing primary CTA and broken layout grid.",
    },
    startedAt: daysAgo(1),
    endedAt: daysAgo(1),
  });
  seq++;

  await upsertStep(pool, {
    id: `10000000-0000-4000-8000-${String(seq).padStart(12, "0")}`,
    runId: ids.run.atlasRevision,
    phase: "revision_edit",
    role: "revision_editor",
    status: "completed",
    output: { artifact_path: `${ids.run.atlasRevision}/revision_edit/index.html` },
    startedAt: daysAgo(1),
    endedAt: daysAgo(1),
  });
}

async function seedTasksAndRuns(pool: PoolClient): Promise<void> {
  await upsertTask(pool, {
    id: ids.task.atlasLp,
    title: "Dream AI App Landing Page",
    role: "professional_lp",
    status: "completed",
    teamId: ids.team.main,
    createdBy: ids.user.marketer,
    projectId: ids.project.atlas,
    prompt: "Create a polished production landing page for Dream AI App.",
    createdAt: daysAgo(5),
  });
  await upsertRun(pool, {
    id: ids.run.atlasLp,
    taskId: ids.task.atlasLp,
    role: "professional_lp",
    status: "completed",
    idempotencyKey: "seed-atlas-lp",
    startedAt: daysAgo(5),
    endedAt: daysAgo(5),
    payload: { brief: "Dream AI App production landing page", variation_count: 2 },
  });

  await upsertTask(pool, {
    id: ids.task.pulseDirection,
    title: "Pulse CRM Direction Picker",
    role: "professional_lp",
    status: "awaiting_direction",
    teamId: ids.team.main,
    createdBy: ids.user.owner,
    projectId: ids.project.atlas,
    prompt: "Generate two design directions for Pulse CRM before moving into UI.",
    createdAt: daysAgo(2),
  });
  await upsertRun(pool, {
    id: ids.run.pulseDirection,
    taskId: ids.task.pulseDirection,
    role: "professional_lp",
    status: "awaiting_direction",
    idempotencyKey: "seed-pulse-direction",
    startedAt: daysAgo(2),
    endedAt: null,
    payload: { brief: "Pulse CRM design direction picker demo" },
  });

  await upsertTask(pool, {
    id: ids.task.northstarSite,
    title: "Brewmont Artisan Coffee Marketing Site",
    role: "professional_site",
    status: "completed",
    teamId: ids.team.main,
    createdBy: ids.user.owner,
    projectId: ids.project.northstar,
    prompt: "Build a multi-page artisan coffee marketing site for Brewmont with home, coffees, about, and visit pages.",
    createdAt: daysAgo(4),
  });
  await upsertRun(pool, {
    id: ids.run.northstarSite,
    taskId: ids.task.northstarSite,
    role: "professional_site",
    status: "completed",
    idempotencyKey: "seed-brewmont-site",
    startedAt: daysAgo(4),
    endedAt: daysAgo(4),
    payload: { site: { pages: ["index", "coffees", "about", "visit"] } },
  });

  await upsertTask(pool, {
    id: ids.task.q3Deck,
    title: "Coachella 2024 Music Festival Guide",
    role: "presentations",
    status: "completed",
    teamId: ids.team.main,
    createdBy: ids.user.marketer,
    projectId: ids.project.deck,
    prompt: "Create a ten-slide Coachella 2024 music festival guide deck.",
    createdAt: daysAgo(3),
  });
  await upsertRun(pool, {
    id: ids.run.q3Deck,
    taskId: ids.task.q3Deck,
    role: "presentations",
    status: "completed",
    idempotencyKey: "seed-coachella-deck",
    startedAt: daysAgo(3),
    endedAt: daysAgo(3),
    payload: { presentation: { slideCount: 10 } },
  });

  await upsertTask(pool, {
    id: ids.task.edgepayFailed,
    title: "EdgePay Redesign Attempt",
    role: "professional_lp",
    status: "failed",
    teamId: ids.team.main,
    createdBy: ids.user.designer,
    projectId: ids.project.library,
    prompt: "Redesign EdgePay homepage with a premium fintech tone.",
    createdAt: daysAgo(1),
  });
  await upsertRun(pool, {
    id: ids.run.edgepayFailed,
    taskId: ids.task.edgepayFailed,
    role: "professional_lp",
    status: "failed",
    idempotencyKey: "seed-edgepay-failed",
    startedAt: daysAgo(1),
    endedAt: daysAgo(1),
    error: "Quality gate failed: missing CTA, weak responsive layout.",
    payload: { brief: "Failed local run for admin/debug surfaces" },
  });

  await upsertTask(pool, {
    id: ids.task.draft,
    title: null,
    role: "professional_lp",
    status: "draft",
    teamId: ids.team.main,
    createdBy: ids.user.viewer,
    projectId: ids.project.library,
    prompt: "Draft a campaign microsite for a design-system release.",
    createdAt: daysAgo(0),
  });

  await upsertRun(pool, {
    id: ids.run.atlasRevision,
    taskId: ids.task.atlasLp,
    role: "professional_lp_editor",
    status: "completed",
    idempotencyKey: "seed-atlas-revision",
    startedAt: daysAgo(1),
    endedAt: daysAgo(1),
    parentRunId: ids.run.atlasLp,
    revisionFeedback: "Make the hero CTA more direct and tighten the proof section.",
    payload: { _revision: true },
  });

  await seedRunSteps(pool);
}

async function ensureRealArtifactFixturesArchive(): Promise<string | null> {
  const cached = Bun.file(REAL_ARTIFACT_ARCHIVE_PATH);
  if (await cached.exists()) return REAL_ARTIFACT_ARCHIVE_PATH;

  const sourceUrl = process.env.LOCAL_REAL_ARTIFACTS_ARCHIVE_URL?.trim();
  if (!sourceUrl) {
    return null;
  }

  const response = await fetch(sourceUrl);
  if (!response.ok) {
    throw new Error(`Failed to download real artifact fixtures: HTTP ${response.status} ${response.statusText}`);
  }
  const bytes = await response.arrayBuffer();
  await mkdir(dirname(REAL_ARTIFACT_ARCHIVE_PATH), { recursive: true });
  await writeFile(REAL_ARTIFACT_ARCHIVE_PATH, Buffer.from(bytes));
  return REAL_ARTIFACT_ARCHIVE_PATH;
}

async function extractRealArtifactFixtures(): Promise<boolean> {
  const archive = await ensureRealArtifactFixturesArchive();
  if (!archive) return false;

  const proc = Bun.spawn(["tar", "-xzf", archive, "-C", process.cwd()], {
    stdout: "pipe",
    stderr: "pipe",
  });
  const exitCode = await proc.exited;
  if (exitCode !== 0) {
    const stderr = await new Response(proc.stderr).text();
    throw new Error(`Failed to extract real artifact fixtures: ${stderr.trim()}`);
  }
  return true;
}

function localFallbackArtifactHtml({
  title,
  subtitle,
  accent,
}: {
  title: string;
  subtitle: string;
  accent: string;
}): string {
  return `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <title>${title}</title>
    <style>
      :root { color-scheme: light; font-family: Inter, ui-sans-serif, system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; }
      body { margin: 0; background: #f6f7f9; color: #111827; }
      main { min-height: 100vh; display: grid; place-items: center; padding: 56px 24px; box-sizing: border-box; }
      section { width: min(960px, 100%); border: 1px solid #d8dee8; border-radius: 16px; background: #ffffff; box-shadow: 0 24px 80px rgba(17, 24, 39, 0.10); overflow: hidden; }
      header { padding: 52px; background: linear-gradient(135deg, ${accent}, #111827); color: white; }
      p, h1 { margin: 0; }
      .eyebrow { font-size: 13px; letter-spacing: 0.08em; text-transform: uppercase; opacity: 0.78; }
      h1 { margin-top: 14px; font-size: clamp(40px, 7vw, 84px); line-height: 0.92; letter-spacing: -0.04em; max-width: 780px; }
      .body { padding: 40px 52px 52px; display: grid; gap: 24px; }
      .body p { font-size: 20px; line-height: 1.55; color: #374151; max-width: 720px; }
      .grid { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 14px; }
      .metric { border: 1px solid #e5e7eb; border-radius: 12px; padding: 18px; background: #fbfcfe; }
      .metric strong { display: block; font-size: 28px; color: #111827; }
      .metric span { display: block; margin-top: 6px; color: #6b7280; font-size: 14px; }
      @media (max-width: 720px) { header, .body { padding: 32px 24px; } .grid { grid-template-columns: 1fr; } }
    </style>
  </head>
  <body>
    <main>
      <section>
        <header>
          <p class="eyebrow">Local fallback artifact</p>
          <h1>${title}</h1>
        </header>
        <div class="body">
          <p>${subtitle}</p>
          <div class="grid" aria-label="seed artifact status">
            <div class="metric"><strong>Seeded</strong><span>Database rows are ready</span></div>
            <div class="metric"><strong>Local</strong><span>No fixture archive was found</span></div>
            <div class="metric"><strong>Replaceable</strong><span>${REAL_ARTIFACT_FIXTURE_HELP}</span></div>
          </div>
        </div>
      </section>
    </main>
  </body>
</html>
`;
}

async function writeLocalFallbackArtifacts(): Promise<void> {
  const fallbackArtifacts = [
    {
      runId: ids.run.atlasLp,
      phase: "ui_design",
      title: "Dream AI App Landing Page",
      subtitle: "Fallback HTML keeps the local demo clickable until the real production fixture archive is available.",
      accent: "#4f46e5",
    },
    {
      runId: ids.run.atlasRevision,
      phase: "revision_edit",
      title: "Dream AI App Revision",
      subtitle: "This local revision preview is generated by the seed script when real artifact fixtures are missing.",
      accent: "#0f766e",
    },
    ...["index", "coffees", "about", "visit"].map((slug) => ({
      runId: ids.run.northstarSite,
      phase: `ui_design_p_${slug}`,
      title: `Brewmont ${slug === "index" ? "Home" : `${slug.charAt(0).toUpperCase()}${slug.slice(1)}`} Page`,
      subtitle: "Fallback multi-page site artifact for fresh local workspaces without the real fixture archive.",
      accent: "#9a3412",
    })),
    ...Array.from({ length: 10 }, (_, index) => {
      const slide = index + 1;
      return {
        runId: ids.run.q3Deck,
        phase: `ui_design_presentations_p_slide_${String(slide).padStart(2, "0")}`,
        title: `Coachella Guide Slide ${slide}`,
        subtitle: "Fallback presentation slide artifact for local seed startup.",
        accent: "#be123c",
      };
    }),
  ];

  for (const artifact of fallbackArtifacts) {
    await writeTextFile(
      join("artifacts", artifact.runId, artifact.phase, "index.html"),
      localFallbackArtifactHtml(artifact),
    );
  }
}

async function seedArtifacts(pool: PoolClient): Promise<void> {
  for (const runId of [ids.run.atlasLp, ids.run.atlasRevision, ids.run.northstarSite, ids.run.q3Deck]) {
    await rm(resolve(process.cwd(), "artifacts", runId), { recursive: true, force: true });
  }

  const fixtureSource: ArtifactFixtureSource = (await extractRealArtifactFixtures()) ? "real" : "fallback";
  if (fixtureSource === "fallback") {
    console.warn(
      `[seed-local] real artifact fixtures unavailable; writing local fallback artifacts. ${REAL_ARTIFACT_FIXTURE_HELP}`,
    );
    await writeLocalFallbackArtifacts();
  }

  const generated = [
    [
      ids.file.atlasArtifact,
      ids.project.atlas,
      ids.run.atlasLp,
      "Dream AI App Generated Artifact",
      `${ids.run.atlasLp}/ui_design/index.html`,
      "ui_design",
    ],
    [
      ids.file.northstarArtifact,
      ids.project.northstar,
      ids.run.northstarSite,
      "Brewmont Coffee Site Generated Artifact",
      `${ids.run.northstarSite}/ui_design_p_index/index.html`,
      "ui_design_p_index",
    ],
    [
      ids.file.deckArtifact,
      ids.project.deck,
      ids.run.q3Deck,
      "Coachella Festival Guide Deck Artifact",
      `${ids.run.q3Deck}/ui_design_presentations_p_slide_01/index.html`,
      "ui_design_presentations_p_slide_01",
    ],
  ];
  for (const row of generated) {
    const isFallback = fixtureSource === "fallback";
    await pool.query(
      `INSERT INTO project_files
         (id, project_id, kind, name, storage_backend, storage_path, purpose, agent_context, labels, metadata,
          source_run_id, upload_status, uploaded_by)
       VALUES ($1, $2, 'generated_artifact', $4, 'local', $5, $10, $6, $7::jsonb,
               $8::jsonb, $3, 'active', $9)
       ON CONFLICT (id) DO UPDATE SET
         name = EXCLUDED.name,
         storage_path = EXCLUDED.storage_path,
         purpose = EXCLUDED.purpose,
         agent_context = EXCLUDED.agent_context,
         labels = EXCLUDED.labels,
         source_run_id = EXCLUDED.source_run_id,
         metadata = EXCLUDED.metadata,
         upload_status = 'active',
         deleted_at = NULL`,
      [
        row[0],
        row[1],
        row[2],
        row[3],
        row[4],
        isFallback
          ? `Previewable local fallback artifact for ${row[3]}. Replace with real fixtures when available.`
          : `Previewable imported production artifact for ${row[3]}.`,
        json(["generated", "artifact", "seed", fixtureSource]),
        json({ seeded: true, artifactPhase: row[5], fixtureSource }),
        ids.user.admin,
        isFallback
          ? "Local fallback generated because real seed artifact fixtures were unavailable"
          : "Imported production seed artifact",
      ],
    );
  }
}

async function seedDesignDirections(pool: PoolClient): Promise<void> {
  const variants = [
    {
      name: "Precision Console",
      summary: "Dense technical UI, dark command-center framing, strong product proof.",
      palette: ["#0f172a", "#67e8f9", "#f8fafc"],
    },
    {
      name: "Executive Clarity",
      summary: "Bright strategic narrative, large metrics, board-ready trust signals.",
      palette: ["#ffffff", "#4f46e5", "#111827"],
    },
  ];

  for (let slot = 0; slot < variants.length; slot++) {
    await pool.query(
      `INSERT INTO design_directions (run_id, slot_index, proposal, selected, edits)
       VALUES ($1, $2, $3::jsonb, false, '{}'::jsonb)
       ON CONFLICT (run_id, slot_index) DO UPDATE SET
         proposal = EXCLUDED.proposal,
         selected = false,
         approved_at = NULL,
         approved_by = NULL`,
      [
        ids.run.pulseDirection,
        slot,
        json({
          variant: variants[slot],
          constraints: ["Keep above-the-fold CTA visible", "Use real product proof", "Avoid generic stock imagery"],
        }),
      ],
    );
  }
}

async function seedCommentsAndObservability(pool: PoolClient): Promise<void> {
  const comments = [
    [
      "cccccccc-0000-4000-8000-000000000001",
      ids.run.atlasLp,
      "hero-cta",
      42,
      31,
      "Make the primary CTA more specific.",
      "open",
      "Maya Marketer",
    ],
    [
      "cccccccc-0000-4000-8000-000000000002",
      ids.run.atlasLp,
      "proof-grid",
      63,
      58,
      "Add one compliance proof point here.",
      "in_progress",
      "Olivia Owner",
    ],
    [
      "cccccccc-0000-4000-8000-000000000003",
      ids.run.northstarSite,
      "pricing-card",
      54,
      44,
      "Resolved: pricing comparison is clearer now.",
      "resolved",
      "Daria Designer",
    ],
  ];
  for (const row of comments) {
    const phase = row[1] === ids.run.northstarSite ? "ui_design_p_index" : "ui_design";
    await pool.query(
      `INSERT INTO element_comments
         (id, run_id, step_id, artifact_version, node_id, x, y, text, status, author, page_slug, scope,
          target_artifact_run_id, target_artifact_phase, resolved_at)
       VALUES ($1, $2, $3, 1, $4, $5, $6, $7, $8, $9, 'index', 'page', $2, $10,
               CASE WHEN $8 = 'resolved' THEN NOW() - interval '1 day' ELSE NULL END)
       ON CONFLICT (id) DO UPDATE SET
         text = EXCLUDED.text,
         status = EXCLUDED.status,
         target_artifact_run_id = EXCLUDED.target_artifact_run_id,
         target_artifact_phase = EXCLUDED.target_artifact_phase,
         resolved_at = EXCLUDED.resolved_at`,
      [row[0], row[1], phase, row[2], row[3], row[4], row[5], row[6], row[7], phase],
    );
  }

  await pool.query(
    `INSERT INTO comment_tasks (id, comment_id, run_id, assigned_role, status, completed_at)
     VALUES ('cccccccc-1111-4000-8000-000000000001', 'cccccccc-0000-4000-8000-000000000001', $1, 'revision_editor', 'done', NOW() - interval '1 day')
     ON CONFLICT (id) DO UPDATE SET run_id = EXCLUDED.run_id, status = EXCLUDED.status, completed_at = EXCLUDED.completed_at`,
    [ids.run.atlasRevision],
  );

  const qualityRows = [
    ["dddddddd-0000-4000-8000-000000000001", ids.run.atlasLp, "quality_review", "landing_page", "PASSED", 92],
    ["dddddddd-0000-4000-8000-000000000002", ids.run.q3Deck, "quality_review", "deck", "PASSED", 88],
    ["dddddddd-0000-4000-8000-000000000003", ids.run.edgepayFailed, "ui_design", "landing_page", "FAILED", 54],
  ];
  for (const row of qualityRows) {
    const grade = Math.round(Number(row[5]) / 10);
    await pool.query(
      `INSERT INTO quality_outcomes (id, run_id, phase, scope, gate, overall_score, issues, grade)
       VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, $8)
       ON CONFLICT (id) DO UPDATE SET gate = EXCLUDED.gate, overall_score = EXCLUDED.overall_score, issues = EXCLUDED.issues`,
      [
        row[0],
        row[1],
        row[2],
        row[3],
        row[4],
        row[5],
        json(row[4] === "FAILED" ? ["CTA missing", "Weak mobile hierarchy"] : []),
        grade,
      ],
    );
  }

  const usageRows = [
    [
      "eeeeeeee-0000-4000-8000-000000000001",
      ids.run.atlasLp,
      ids.user.marketer,
      "token",
      "claude-opus-4-7",
      9200,
      4200,
      "1.420000",
      "ui_design",
      "ui_designer",
    ],
    [
      "eeeeeeee-0000-4000-8000-000000000002",
      ids.run.q3Deck,
      ids.user.marketer,
      "token",
      "claude-sonnet-4-6",
      7600,
      5100,
      "0.830000",
      "presentations",
      "ui_designer_presentations",
    ],
    [
      "eeeeeeee-0000-4000-8000-000000000003",
      ids.run.atlasLp,
      ids.user.designer,
      "image_gen",
      "google/gemini-3-pro-image-preview",
      0,
      0,
      "0.120000",
      "style_planner",
      "graphic_designer",
    ],
  ];
  for (const row of usageRows) {
    await pool.query(
      `INSERT INTO usage_records
         (id, run_id, user_id, team_id, type, model, input_tokens, output_tokens, cost_usd, phase, role, cost_usd_source, raw_usage_json)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, 'local_estimate', $12::jsonb)
       ON CONFLICT (id) DO UPDATE SET
         input_tokens = EXCLUDED.input_tokens,
         output_tokens = EXCLUDED.output_tokens,
         cost_usd = EXCLUDED.cost_usd,
         raw_usage_json = EXCLUDED.raw_usage_json`,
      [
        row[0],
        row[1],
        row[2],
        ids.team.main,
        row[3],
        row[4],
        row[5],
        row[6],
        row[7],
        row[8],
        row[9],
        json({ seeded: true }),
      ],
    );
  }

  for (const [runId, status] of [
    [ids.run.atlasLp, "completed"],
    [ids.run.pulseDirection, "awaiting_direction"],
    [ids.run.edgepayFailed, "failed"],
  ]) {
    await pool.query(
      `INSERT INTO run_events (run_id, seq, type, payload)
       VALUES ($1, 1, 'run.status', $2::jsonb), ($1, 2, 'run.seeded', $3::jsonb)
       ON CONFLICT (run_id, seq) DO UPDATE SET type = EXCLUDED.type, payload = EXCLUDED.payload`,
      [runId, json({ status }), json({ local_seed: true })],
    );
  }

  const waitlistRows = [
    ["fffffff1-0000-4000-8000-000000000001", "Priya Prospect", "priya@example.test"],
    ["fffffff1-0000-4000-8000-000000000002", "Nolan Founder", "nolan@example.test"],
  ];
  for (const row of waitlistRows) {
    await pool.query(
      `INSERT INTO waitlist (id, name, email, created_at)
       VALUES ($1, $2, $3, NOW() - interval '2 days')
       ON CONFLICT (email) DO UPDATE SET name = EXCLUDED.name`,
      row,
    );
  }
}

async function seedProjectMessagesAndActivity(pool: PoolClient): Promise<void> {
  const messages = [
    [
      "abababab-0000-4000-8000-000000000001",
      ids.project.atlas,
      ids.user.owner,
      "Use Dream AI App as the canonical local demo workspace.",
      null,
    ],
    [
      "abababab-0000-4000-8000-000000000002",
      ids.project.northstar,
      ids.user.designer,
      "Brewmont coffee site has real imported multi-page artifacts ready for review.",
      null,
    ],
    [
      "abababab-0000-4000-8000-000000000003",
      ids.project.deck,
      ids.user.marketer,
      "Coachella deck artifacts are seeded slide-by-slide from production previews.",
      null,
    ],
  ];
  for (const row of messages) {
    await pool.query(
      `INSERT INTO project_messages (id, project_id, author_id, body, task_id, metadata)
       VALUES ($1, $2, $3, $4, $5, $6::jsonb)
       ON CONFLICT (id) DO UPDATE SET body = EXCLUDED.body, metadata = EXCLUDED.metadata, deleted_at = NULL`,
      [row[0], row[1], row[2], row[3], row[4], json({ seeded: true, kind: "plain" })],
    );
  }

  const activity = [
    [ids.project.atlas, ids.user.owner, "project", ids.project.atlas, "created", "Created Dream AI App Landing Page"],
    [ids.project.atlas, ids.user.designer, "file", ids.file.atlasDesign, "uploaded", "Uploaded DESIGN.md"],
    [
      ids.project.northstar,
      ids.user.owner,
      "share",
      ids.project.northstar,
      "shared",
      "Shared Brewmont with designer and viewer",
    ],
    [ids.project.deck, ids.user.marketer, "file", ids.file.deckArtifact, "uploaded", "Imported Coachella guide deck"],
  ];
  for (const [index, row] of activity.entries()) {
    await pool.query(
      `INSERT INTO project_activity_events (id, project_id, actor_user_id, entity_kind, entity_id, action, summary, metadata)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb)
       ON CONFLICT (id) DO UPDATE SET summary = EXCLUDED.summary, metadata = EXCLUDED.metadata`,
      [
        `acacacac-0000-4000-8000-${String(index + 1).padStart(12, "0")}`,
        row[0],
        row[1],
        row[2],
        row[3],
        row[4],
        row[5],
        json({ seeded: true }),
      ],
    );
  }
}

async function seedCanvas(pool: PoolClient): Promise<void> {
  const items = [
    [ids.project.atlas, "folder", ids.folder.atlasResearch, -480, -120, 260, 190, 1],
    [ids.project.atlas, "folder", ids.folder.atlasBrand, -180, -120, 260, 190, 2],
    [ids.project.atlas, "file", ids.file.atlasBrief, 120, -120, 280, 190, 3],
    [ids.project.atlas, "task_artifact", ids.run.atlasLp, 460, -120, 360, 230, 4],
    [ids.project.northstar, "folder", ids.folder.northstarBrand, -240, 0, 260, 190, 1],
    [ids.project.northstar, "task_artifact", ids.run.northstarSite, 80, 0, 380, 230, 2],
    [ids.project.deck, "folder", ids.folder.deckSlides, -220, 0, 260, 190, 1],
    [ids.project.deck, "task_artifact", ids.run.q3Deck, 120, 0, 380, 230, 2],
    [ids.project.library, "folder", ids.folder.libraryExports, -180, 0, 260, 190, 1],
    [ids.project.library, "file", ids.file.libraryTokens, 140, 0, 280, 190, 2],
  ];
  for (const [index, row] of items.entries()) {
    await pool.query(
      `INSERT INTO project_canvas_items (id, project_id, item_kind, item_id, x, y, w, h, z)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
       ON CONFLICT (project_id, item_kind, item_id) DO UPDATE SET
         x = EXCLUDED.x,
         y = EXCLUDED.y,
         w = EXCLUDED.w,
         h = EXCLUDED.h,
         z = EXCLUDED.z`,
      [`adadadad-0000-4000-8000-${String(index + 1).padStart(12, "0")}`, ...row],
    );
  }
}

async function seedSessions(pool: PoolClient): Promise<void> {
  const sessionRows = [
    ["edededed-0000-4000-8000-000000000001", ids.user.admin, "seed_session_admin"],
    ["edededed-0000-4000-8000-000000000002", ids.user.designer, "seed_session_designer"],
  ];
  for (const row of sessionRows) {
    await pool.query(
      `INSERT INTO sessions (id, user_id, token, expires_at)
       VALUES ($1, $2, $3, NOW() + interval '30 days')
       ON CONFLICT (token) DO UPDATE SET user_id = EXCLUDED.user_id, expires_at = EXCLUDED.expires_at`,
      row,
    );
  }
}


async function seed(): Promise<void> {
  await loadDotEnv();
  const url = databaseUrl();
  assertLocalDatabase(url);

  const pool = new Pool({ connectionString: url });
  try {
    await waitForDatabase(pool);
    const applied = await runMigrations(pool);
    if (applied > 0) console.log(`[seed-local] applied ${applied} migration(s)`);

    await seedTeams(pool);
    await seedUsers(pool);
    await seedProjects(pool);
    await seedFolders(pool);
    await seedFiles(pool);
    await seedTasksAndRuns(pool);
    await seedExploreGallery(pool);
    await seedExploreSkills(pool);
    await seedExploreSkillCovers(pool);
    await seedExploreMcp(pool);
    await seedExploreChat(pool);
    await seedExploreApps(pool);
    await seedExploreFeatured(pool);
    await seedArtifacts(pool);
    await seedDesignDirections(pool);
    await seedCommentsAndObservability(pool);
    await seedProjectMessagesAndActivity(pool);
    await seedCanvas(pool);
    await seedSessions(pool);
    await seedUsageActivity(pool, {
      teamId: ids.team.main,
      agentProjectId: ids.project.atlas,
      userIds: [ids.user.owner, ids.user.designer, ids.user.marketer],
      runId: ids.run.atlasLp,
    });

    console.log("[seed-local] seeded demo data");
    console.log(`[seed-local] login: admin@somic.local / ${LOCAL_PASSWORD}`);
    console.log(`[seed-local] login: designer@somic.local / ${LOCAL_PASSWORD}`);
  } finally {
    await pool.end();
  }
}

if (import.meta.main) {
  seed().catch((err) => {
    console.error("[seed-local] failed:", err);
    process.exit(1);
  });
}
