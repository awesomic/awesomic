import { afterEach, describe, expect, it, mock } from "bun:test";
import * as v from "valibot";
import { installStoragePolyfills } from "../../test-utils/storage-polyfill";

installStoragePolyfills();

const {
  bindSkillToProject,
  bindSkill,
  buildSkillsPath,
  createSkill,
  getSkill,
  getSkillFiles,
  likeSkill,
  listSkills,
  removeSkillCover,
  skillCoverUploadErrorMessage,
  skillCoverValidationError,
  SkillSchema,
  splitSkillTags,
  unlikeSkill,
  updateSkill,
  uploadSkillCover,
} = await import("../skills");
const { ApiError } = await import("../client");
const { snakeToCamel } = await import("../case");

interface CapturedRequest {
  url: string;
  method: string | undefined;
  body: Record<string, unknown> | null;
}

function rawSkill(overrides: Record<string, unknown> = {}) {
  return {
    id: "33333333-3333-4333-8333-333333333333",
    slug: "artifact-planning",
    name: "Artifact Planning",
    description: "Choose artifact shape.",
    kind: "skill",
    long_description: null,
    owner_team_id: null,
    created_by: null,
    visibility: "public",
    category: "Project Ops",
    tags: ["artifacts"],
    source_kind: "system",
    source_url: null,
    source_repo: null,
    source_path: "worker-engine/src/agent/capabilities/skills/artifact-planning",
    license: "Awesomic system",
    status: "active",
    latest_version_id: null,
    latest_version_label: null,
    validation_status: "system",
    risk_level: "low",
    file_count: 1,
    size_bytes: 64,
    source_commit_sha: null,
    likes_count: 3,
    installs_count: 1,
    runs_count: 7,
    active_users_30d: 2,
    last_used_at: null,
    liked_by_me: false,
    installed: false,
    created_at: "2026-05-26T10:00:00Z",
    updated_at: "2026-05-26T10:00:00Z",
    cover_url: null,
    cover_poster_url: null,
    ...overrides,
  };
}

function publicSkill(overrides: Record<string, unknown> = {}) {
  return {
    id: "44444444-4444-4444-8444-444444444444",
    slug: "public-launch-review",
    name: "Public launch review",
    description: "Review a launch before it ships.",
    long_description: "A community checklist for launch readiness.",
    kind: "skill",
    category: "Project Ops",
    tags: ["launch", "qa"],
    source_kind: "manual",
    visibility: "community",
    verified: false,
    version: "v3",
    author: {
      id: "22222222-2222-4222-8222-222222222222",
      display_name: "Sam Builder",
      avatar_url: null,
      profile_url: "/u/22222222-2222-4222-8222-222222222222",
    },
    author_private: false,
    cover_url: null,
    cover_poster_url: null,
    ...overrides,
  };
}

function mockFetch(
  responseBody: unknown,
  status = 200,
): {
  capture: CapturedRequest | null;
  fetchMock: typeof fetch;
} {
  const capture: { value: CapturedRequest | null } = { value: null };
  const fn = mock((url: string, init?: RequestInit) => {
    capture.value = {
      url,
      method: init?.method,
      body: init?.body ? (JSON.parse(init.body as string) as Record<string, unknown>) : null,
    };
    return Promise.resolve({
      ok: status >= 200 && status < 300,
      status,
      json: () => Promise.resolve(responseBody),
    } as unknown as Response);
  }) as unknown as typeof fetch;

  return {
    get capture() {
      return capture.value;
    },
    fetchMock: fn,
  };
}

describe("buildSkillsPath", () => {
  it("encodes scoped filters with snake_case query keys at the API boundary", () => {
    const path = buildSkillsPath({
      q: "brand kit",
      kind: "prompt",
      category: "Brand Kit",
      sort: "most_used",
      sourceKind: "github",
      installed: true,
      createdByMe: true,
      projectId: "66666666-6666-4666-8666-666666666666",
    });

    expect(path).toContain("q=brand+kit");
    expect(path).toContain("kind=prompt");
    expect(path).toContain("source_kind=github");
    expect(path).toContain("created_by_me=true");
    expect(path).toContain("scope_type=project");
    expect(path).toContain("scope_id=66666666-6666-4666-8666-666666666666");
    expect(path).not.toContain("sourceKind=");
    expect(path).not.toContain("createdByMe=");
  });

  it("omits default all filters", () => {
    expect(buildSkillsPath({ category: "all", sourceKind: "all" })).toBe("/skills");
  });
});

describe("SkillSchema", () => {
  it("accepts a system skill row after API case conversion", () => {
    expect(v.safeParse(SkillSchema, snakeToCamel(rawSkill())).success).toBe(true);
  });

  it("rejects unknown risk levels instead of silently accepting drift", async () => {
    const h = mockFetch({ skills: [rawSkill({ risk_level: "critical" })] });
    globalThis.fetch = h.fetchMock;

    await expect(listSkills()).rejects.toBeInstanceOf(ApiError);
  });
});

describe("splitSkillTags", () => {
  it("trims comma-separated tags and drops blanks", () => {
    expect(splitSkillTags(" qa, launch review, ,copy ")).toEqual(["qa", "launch review", "copy"]);
  });
});

describe("skills API", () => {
  const originalFetch = globalThis.fetch;

  afterEach(() => {
    globalThis.fetch = originalFetch;
    globalThis.localStorage.clear();
  });

  it("adapts list responses into the Mira skill view model", async () => {
    const h = mockFetch({ skills: [rawSkill()] });
    globalThis.fetch = h.fetchMock;

    const result = await listSkills();

    expect(result.skills[0]).toMatchObject({
      slug: "artifact-planning",
      kind: "skill",
      longDescription: "Choose artifact shape.",
      scopeLabel: "Public",
      verified: true,
      activeUsersCount: 2,
      files: [],
    });
    expect(h.capture?.url).toBe("/api/skills");
  });

  it("parses anonymous public list and detail payloads while retaining the signed-in schema path", async () => {
    const list = mockFetch({ skills: [publicSkill()] });
    globalThis.fetch = list.fetchMock;

    const listed = await listSkills();
    expect(listed.skills[0]).toMatchObject({
      slug: "public-launch-review",
      kind: "skill",
      visibility: "community",
      createdBy: "22222222-2222-4222-8222-222222222222",
      installed: false,
      files: [],
      latestVersionLabel: "v3",
    });

    const detail = mockFetch({ skill: publicSkill({ kind: "prompt", author: null, author_private: true }) });
    globalThis.fetch = detail.fetchMock;
    const publicDetail = await getSkill("public-launch-review");
    expect(publicDetail).toMatchObject({ kind: "prompt", createdBy: null, installed: false });

    const signedIn = mockFetch({ skills: [rawSkill({ installed: true, likes_count: 4 })] });
    globalThis.fetch = signedIn.fetchMock;
    const privateFields = await listSkills();
    expect(privateFields.skills[0]).toMatchObject({ installed: true, likesCount: 4 });
  });

  it("maps latestVersionLabel through adaptSkill", async () => {
    const versionId = "77777777-7777-4777-8777-777777777777";
    const h = mockFetch({ skills: [rawSkill({ latest_version_id: versionId, latest_version_label: "v2" })] });
    globalThis.fetch = h.fetchMock;

    const result = await listSkills();

    expect(result.skills[0]?.latestVersionLabel).toBe("v2");
    expect(result.skills[0]?.latestVersionId).toBe(versionId);
  });

  it("preserves a null latestVersionLabel instead of inventing v1", async () => {
    const h = mockFetch({ skills: [rawSkill({ latest_version_label: null })] });
    globalThis.fetch = h.fetchMock;

    const result = await listSkills();

    expect(result.skills[0]?.latestVersionLabel).toBeNull();
  });

  it("reads a single skill from the backend { skill } envelope", async () => {
    const h = mockFetch({ skill: rawSkill({ liked_by_me: true }) });
    globalThis.fetch = h.fetchMock;

    const skill = await getSkill("artifact-planning");

    expect(skill?.likedByMe).toBe(true);
    expect(h.capture?.url).toBe("/api/skills/artifact-planning");
  });

  it("returns null for a missing skill", async () => {
    const h = mockFetch({ error: "not found" }, 404);
    globalThis.fetch = h.fetchMock;

    await expect(getSkill("missing-skill")).resolves.toBeNull();
  });

  it("loads inline SKILL.md file content", async () => {
    const h = mockFetch({
      skill_id: "33333333-3333-4333-8333-333333333333",
      slug: "artifact-planning",
      entrypoint: "SKILL.md",
      files: [{ path: "SKILL.md", size_bytes: 32, content: "# Skill" }],
    });
    globalThis.fetch = h.fetchMock;

    const result = await getSkillFiles("artifact-planning");

    expect(result.files[0]).toEqual({ path: "SKILL.md", size: 32, content: "# Skill" });
  });

  it("requests the exact selected manual-skill version for preview", async () => {
    const versionId = "77777777-7777-4777-8777-777777777777";
    const h = mockFetch({
      skill_id: "33333333-3333-4333-8333-333333333333",
      slug: "artifact-planning",
      entrypoint: "SKILL.md",
      files: [{ path: "SKILL.md", size_bytes: 8, content: "# Frozen" }],
    });
    globalThis.fetch = h.fetchMock;

    await getSkillFiles("artifact-planning", versionId);

    expect(h.capture?.url).toBe(`/api/skills/artifact-planning/files?version_id=${versionId}`);
  });

  it("uses real like and unlike endpoints", async () => {
    const like = mockFetch({ skill: rawSkill({ liked_by_me: true, likes_count: 4 }) });
    globalThis.fetch = like.fetchMock;
    const liked = await likeSkill("artifact-planning");

    expect(liked.skill.likedByMe).toBe(true);
    expect(like.capture?.method).toBe("POST");
    expect(like.capture?.url).toBe("/api/skills/artifact-planning/like");

    const unlike = mockFetch({ skill: rawSkill({ liked_by_me: false, likes_count: 3 }) });
    globalThis.fetch = unlike.fetchMock;
    const unliked = await unlikeSkill("artifact-planning");

    expect(unliked.skill.likedByMe).toBe(false);
    expect(unlike.capture?.method).toBe("DELETE");
  });

  it("binds project skills through scope_type and scope_id", async () => {
    const h = mockFetch({
      binding: {
        id: "55555555-5555-4555-8555-555555555555",
        skill_id: "33333333-3333-4333-8333-333333333333",
        version_id: null,
        team_id: "11111111-1111-4111-8111-111111111111",
        scope_type: "project",
        scope_id: "66666666-6666-4666-8666-666666666666",
        enabled: true,
        priority: 0,
        created_at: "2026-05-26T10:05:00Z",
      },
      skill: rawSkill({ installed: true }),
    });
    globalThis.fetch = h.fetchMock;

    const result = await bindSkillToProject("artifact-planning", "66666666-6666-4666-8666-666666666666");

    expect(result.skill.installed).toBe(true);
    expect(h.capture?.body).toMatchObject({
      scope_type: "project",
      scope_id: "66666666-6666-4666-8666-666666666666",
    });
  });

  it("creates manual skills with camelCase input converted at the API boundary", async () => {
    const h = mockFetch({
      skill: rawSkill({
        slug: "launch-qa-12345678",
        name: "Launch QA",
        source_kind: "manual",
        visibility: "team",
        validation_status: "pending",
        created_by: "22222222-2222-4222-8222-222222222222",
      }),
    });
    globalThis.fetch = h.fetchMock;

    const result = await createSkill({
      name: "Launch QA",
      description: "Reusable launch review rules.",
      content: "# Launch QA",
      kind: "prompt",
      visibility: "team",
      category: "Project Ops",
      tags: ["qa"],
      projectId: "66666666-6666-4666-8666-666666666666",
    });

    expect(result.skill.sourceKind).toBe("manual");
    expect(result.skill.validationStatus).toBe("pending");
    expect(h.capture?.url).toBe("/api/skills");
    expect(h.capture?.method).toBe("POST");
    expect(h.capture?.body).toMatchObject({
      name: "Launch QA",
      kind: "prompt",
      visibility: "team",
      project_id: "66666666-6666-4666-8666-666666666666",
    });
  });

  it("binds a skill to the current user without a caller-selected scope id", async () => {
    const h = mockFetch({
      binding: {
        id: "55555555-5555-4555-8555-555555555555",
        skill_id: "33333333-3333-4333-8333-333333333333",
        version_id: null,
        team_id: "11111111-1111-4111-8111-111111111111",
        scope_type: "user",
        scope_id: "22222222-2222-4222-8222-222222222222",
        enabled: true,
        priority: 0,
        created_at: "2026-05-26T10:05:00Z",
      },
      skill: rawSkill({ installed: true }),
    });
    globalThis.fetch = h.fetchMock;

    await bindSkill("artifact-planning", "user", null);

    expect(h.capture?.body).toEqual({ scope_type: "user" });
  });

  it("updates manual skills through PATCH with camelCase input converted at the API boundary", async () => {
    const h = mockFetch({
      skill: rawSkill({
        slug: "launch-qa-12345678",
        name: "Launch QA updated",
        source_kind: "manual",
        visibility: "private",
        validation_status: "pending",
        created_by: "22222222-2222-4222-8222-222222222222",
      }),
    });
    globalThis.fetch = h.fetchMock;

    const result = await updateSkill("launch-qa-12345678", {
      name: "Launch QA updated",
      description: "Reusable updated launch rules.",
      longDescription: "Use this before launch.",
      content: "# Launch QA\n\nUpdated.",
      visibility: "private",
      category: "Project Ops",
      tags: ["qa"],
    });

    expect(result.skill.name).toBe("Launch QA updated");
    expect(h.capture?.url).toBe("/api/skills/launch-qa-12345678");
    expect(h.capture?.method).toBe("PATCH");
    expect(h.capture?.body).toMatchObject({
      name: "Launch QA updated",
      long_description: "Use this before launch.",
      visibility: "private",
    });
  });

  it("uploads a cover as the raw file body to the skill's cover route", async () => {
    const coverUrl = "/skills/33333333-3333-4333-8333-333333333333/cover/77777777-7777-4777-8777-777777777777.webp";
    const calls: Array<{ url: string; init: RequestInit | undefined }> = [];
    globalThis.fetch = mock((url: string, init?: RequestInit) => {
      calls.push({ url, init });
      return Promise.resolve({
        ok: true,
        status: 200,
        json: () => Promise.resolve({ skill: rawSkill({ cover_url: coverUrl }) }),
      } as unknown as Response);
    }) as unknown as typeof fetch;
    const file = new File([new Uint8Array([1, 2, 3])], "cover.png", { type: "image/png" });

    const result = await uploadSkillCover("33333333-3333-4333-8333-333333333333", file);

    expect(result.skill.coverUrl).toBe(coverUrl);
    expect(result.skill.coverPosterUrl).toBeNull();
    expect(calls[0]?.url).toBe("/api/skills/33333333-3333-4333-8333-333333333333/cover");
    expect(calls[0]?.init?.method).toBe("PUT");
    expect(calls[0]?.init?.body).toBe(file);
    expect(new Headers(calls[0]?.init?.headers).get("Content-Type")).toBe("image/png");
  });

  it("refuses a cover type the upload route does not accept before sending it", async () => {
    const fetchMock = mock(() => Promise.reject(new Error("must not send")));
    globalThis.fetch = fetchMock as unknown as typeof fetch;
    const svg = new File(["<svg/>"], "cover.svg", { type: "image/svg+xml" });

    await expect(uploadSkillCover("33333333-3333-4333-8333-333333333333", svg)).rejects.toThrow(
      "Choose a JPG, PNG, GIF, WebP, MP4, WebM, or MOV file.",
    );
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("removes a cover through DELETE and reads both cover fields back empty", async () => {
    const h = mockFetch({ skill: rawSkill() });
    globalThis.fetch = h.fetchMock;

    const result = await removeSkillCover("33333333-3333-4333-8333-333333333333");

    expect(h.capture?.url).toBe("/api/skills/33333333-3333-4333-8333-333333333333/cover");
    expect(h.capture?.method).toBe("DELETE");
    expect(result.skill.coverUrl).toBeNull();
    expect(result.skill.coverPosterUrl).toBeNull();
  });

  it("carries a public skill's video cover and poster through to camelCase", async () => {
    const h = mockFetch({
      skill: publicSkill({
        cover_url: "/skills/44444444-4444-4444-8444-444444444444/cover/88888888-8888-4888-8888-888888888888.mp4",
        cover_poster_url:
          "/skills/44444444-4444-4444-8444-444444444444/cover/99999999-9999-4999-8999-999999999999.webp",
      }),
    });
    globalThis.fetch = h.fetchMock;

    const skill = await getSkill("public-launch-review");

    expect(skill?.coverUrl).toEndWith(".mp4");
    expect(skill?.coverPosterUrl).toEndWith(".webp");
  });
});

describe("skill cover file checks", () => {
  it("accepts only allowlisted covers, checking both MIME type and file name", () => {
    expect(skillCoverValidationError(new File([new Uint8Array([1])], "a.png", { type: "image/png" }))).toBeNull();
    expect(skillCoverValidationError(new File([new Uint8Array([1])], "a.MOV", { type: "video/quicktime" }))).toBeNull();
    const refused = "Choose a JPG, PNG, GIF, WebP, MP4, WebM, or MOV file.";
    expect(skillCoverValidationError(new File(["<svg/>"], "a.svg", { type: "image/svg+xml" }))).toBe(refused);
    expect(skillCoverValidationError(new File(["<svg/>"], "a.svg", { type: "image/png" }))).toBe(refused);
    expect(skillCoverValidationError(new File(["x"], "a.png", { type: "text/html" }))).toBe(refused);
  });

  it("maps the cover route's refusal codes to plain copy and passes anything else through", () => {
    const notMedia = "This file isn't a real image or video. Try a JPG, PNG, GIF, WebP, MP4, WebM, or MOV.";
    const tooLarge = "This file is too large. Images can be up to 10 MB and videos up to 100 MB.";
    const refused = (fields: Record<string, string>, message = "Server words") =>
      new ApiError({
        status: 400,
        body: { error: "ValidationError", code: "VALIDATION_ERROR", message, statusCode: 400, fields },
      });

    expect(skillCoverUploadErrorMessage(refused({ content_type: "unsupported" }))).toBe(notMedia);
    expect(skillCoverUploadErrorMessage(refused({ content_type: "signature_mismatch" }))).toBe(notMedia);
    expect(skillCoverUploadErrorMessage(refused({ size: "empty" }))).toBe(notMedia);
    expect(
      skillCoverUploadErrorMessage(new ApiError({ status: 413, body: { error: "payload_too_large", max_bytes: 1 } })),
    ).toBe(tooLarge);

    // Other codes, unknown values and a body without `fields` keep the server's message.
    expect(skillCoverUploadErrorMessage(refused({ content_length: "mismatch" }, "Length mismatch"))).toBe(
      "Length mismatch",
    );
    expect(skillCoverUploadErrorMessage(refused({ source_kind: "not_manual" }, "Not editable"))).toBe("Not editable");
    expect(skillCoverUploadErrorMessage(refused({ content_type: "something_new" }, "New reason"))).toBe("New reason");
    const bare = new ApiError({ status: 400, body: { error: "ValidationError", message: "No fields" } });
    expect(skillCoverUploadErrorMessage(bare)).toBe("No fields");
    const forbidden = new ApiError({ status: 403, body: { error: "ForbiddenError", message: "Not allowed" } });
    expect(skillCoverUploadErrorMessage(forbidden)).toBe("Not allowed");
  });
});
