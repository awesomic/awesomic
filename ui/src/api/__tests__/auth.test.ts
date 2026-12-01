/**
 * Tests for the user-profile + avatar wrappers in `auth.ts`. Mocks `fetch`
 * directly (same pattern as `import-uploads.test.ts`) so we exercise the
 * wrapper's URL/method/headers/body without coupling to `request()` internals.
 */

import { afterEach, describe, expect, it, mock } from "bun:test";

(globalThis as unknown as { localStorage: Storage }).localStorage = {
  getItem: () => null,
  setItem: () => {},
  removeItem: () => {},
  clear: () => {},
  key: () => null,
  length: 0,
} as Storage;

const realModuleUrl = `../auth.ts?fresh=${Date.now()}-${Math.random()}`;
const { ApiError } = await import("../client");
const {
  accountDeletionFailure,
  confirmAccountDeletionApi,
  emailConfirmFailure,
  createAccountDeletionPreviewApi,
  deleteAvatarApi,
  getAdmissionModeApi,
  getAccountDeletionStatusApi,
  getMeApi,
  INVITE_TOKEN_FIELD,
  loginApi,
  logoutApi,
  registerApi,
  updateMeApi,
  uploadAvatarApi,
  VERIFY_INVITE_PARAM,
  verifyEmailApi,
} = await import(realModuleUrl);

interface Captured {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: BodyInit | null;
}

function mockFetch(response: { ok: boolean; status?: number; json: unknown }): {
  captures: Captured[];
  fetchMock: typeof fetch;
} {
  const captures: Captured[] = [];
  const fn = mock((url: string, init?: RequestInit) => {
    captures.push({
      url,
      method: init?.method ?? "GET",
      headers: (init?.headers ?? {}) as Record<string, string>,
      body: (init?.body ?? null) as BodyInit | null,
    });
    return Promise.resolve({
      ok: response.ok,
      status: response.status ?? (response.ok ? 200 : 500),
      headers: { get: () => null } as unknown as Headers,
      json: () => Promise.resolve(response.json),
      text: () => Promise.resolve(JSON.stringify(response.json)),
    } as unknown as Response);
  }) as unknown as typeof fetch;
  return { captures, fetchMock: fn };
}

describe("getAdmissionModeApi", () => {
  const originalFetch = globalThis.fetch;
  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  it("maps the server's snake_case admission mode to the UI value", async () => {
    const h = mockFetch({ ok: true, json: { admission_mode: "invite-only" } });
    globalThis.fetch = h.fetchMock;

    expect(await getAdmissionModeApi()).toBe("invite-only");
    expect(h.captures[0]?.url).toMatch(/\/auth\/admission$/);
  });
});

// The worker reads these exact keys (`INVITE_TOKEN_FIELD` and `VERIFY_INVITE_PARAM` in
// worker-engine/src/api/routes/auth.ts); a renamed key silently drops the invite.
describe("invite wire keys", () => {
  const originalFetch = globalThis.fetch;
  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  it("names the invite `invite_token` on sign-up and sign-in, and `invite` on verify", async () => {
    expect(INVITE_TOKEN_FIELD).toBe("invite_token");
    expect(VERIFY_INVITE_PARAM).toBe("invite");

    const h = mockFetch({ ok: true, json: { token: "t", user: {} } });
    globalThis.fetch = h.fetchMock;
    await registerApi("Ann", "ann@example.com", "pw", { inviteToken: "inv-1" });
    await loginApi("ann@example.com", "pw", { inviteToken: "inv-1" });
    await verifyEmailApi("verify-1", "inv-1");

    const bodies = h.captures.map((c) => JSON.parse(String(c.body)));
    expect(bodies[0]).toMatchObject({ invite_token: "inv-1" });
    expect(bodies[1]).toMatchObject({ invite_token: "inv-1" });
    expect(bodies[2]).toEqual({ token: "verify-1", invite: "inv-1" });
  });
});

describe("uploadAvatarApi", () => {
  const originalFetch = globalThis.fetch;
  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  it("POSTs the blob to /auth/me/avatar with image/webp content-type", async () => {
    const h = mockFetch({ ok: true, json: { user: { id: "u1", email: "e@e.io", name: "E" } } });
    globalThis.fetch = h.fetchMock;

    const blob = new Blob([new Uint8Array([1, 2, 3])], { type: "image/webp" });
    await uploadAvatarApi(blob);

    expect(h.captures).toHaveLength(1);
    expect(h.captures[0].method).toBe("POST");
    expect(h.captures[0].url).toMatch(/\/auth\/me\/avatar$/);
    expect(h.captures[0].headers["Content-Type"]).toBe("image/webp");
    // Blob is forwarded as-is (not JSON-stringified).
    expect(h.captures[0].body).toBe(blob);
  });

  it("forces Content-Type: image/webp even when blob.type is different", async () => {
    // The server only accepts image/webp. The wrapper must pin the header
    // so a stray PNG/JPEG blob still hits the boundary with the correct
    // declared MIME (and gets rejected at the boundary, not silently
    // mis-served on read).
    const h = mockFetch({ ok: true, json: { user: {} } });
    globalThis.fetch = h.fetchMock;

    const blob = new Blob([new Uint8Array([1])], { type: "image/png" });
    await uploadAvatarApi(blob);
    expect(h.captures[0].headers["Content-Type"]).toBe("image/webp");
  });

  it("surfaces ApiError on 413 payload-too-large", async () => {
    const h = mockFetch({ ok: false, status: 413, json: { error: "payload_too_large", maxBytes: 1_000_000 } });
    globalThis.fetch = h.fetchMock;

    let caught: unknown = null;
    try {
      await uploadAvatarApi(new Blob([new Uint8Array([1])], { type: "image/webp" }));
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(ApiError);
    expect((caught as InstanceType<typeof ApiError>).status).toBe(413);
  });
});

describe("updateMeApi", () => {
  const originalFetch = globalThis.fetch;
  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  it("PATCHes /auth/me with the camelCase body (request() handles snake-case conversion)", async () => {
    const h = mockFetch({ ok: true, json: { user: { id: "u1", name: "Renamed" } } });
    globalThis.fetch = h.fetchMock;

    await updateMeApi({ name: "Renamed" });
    expect(h.captures[0].method).toBe("PATCH");
    expect(h.captures[0].url).toMatch(/\/auth\/me$/);
  });

  it("persists provider/model availability through the authenticated user boundary", async () => {
    const agentModelToggles = {
      providers: { claude: false, codex: true, opencode: true, cursor: true },
      models: { "gpt-5.5": false },
    };
    const h = mockFetch({ ok: true, json: { user: { id: "u1", agent_model_toggles: agentModelToggles } } });
    globalThis.fetch = h.fetchMock;

    await updateMeApi({ agentModelToggles });

    expect(JSON.parse(h.captures[0].body as string)).toEqual({
      agent_model_toggles: agentModelToggles,
    });
  });

  it("sends profile fields under the snake_case keys the worker reads", async () => {
    const h = mockFetch({ ok: true, json: { user: { id: "u1", profile_public: false } } });
    globalThis.fetch = h.fetchMock;

    await updateMeApi({ name: "Ada", jobTitle: null, profilePublic: false });

    expect(JSON.parse(h.captures[0].body as string)).toEqual({ name: "Ada", job_title: null, profile_public: false });
  });
});

describe("deleteAvatarApi", () => {
  const originalFetch = globalThis.fetch;
  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  it("DELETEs /auth/me/avatar", async () => {
    const h = mockFetch({ ok: true, json: { user: { id: "u1", avatarUrl: null } } });
    globalThis.fetch = h.fetchMock;

    await deleteAvatarApi();
    expect(h.captures[0].method).toBe("DELETE");
    expect(h.captures[0].url).toMatch(/\/auth\/me\/avatar$/);
  });
});

describe("account deletion API", () => {
  const originalFetch = globalThis.fetch;
  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  it("converts the server preview and never sends a project inventory", async () => {
    const h = mockFetch({
      ok: true,
      json: {
        preview_id: "00000000-0000-4000-8000-000000000001",
        expires_at: "2026-08-31T00:00:00.000Z",
        deleted_forever: {
          projects: [{ name: "Solo launch" }],
          private_chat_count: 1,
          file_count: 2,
          artifact_count: 1,
          video_count: 2,
          video_asset_count: 3,
          video_comment_count: 4,
          video_job_count: 5,
          published_copy_count: 0,
          comment_count: 3,
          showcase_count: 0,
        },
        stays_with_your_team: { projects: [{ name: "Team launch" }], explanation: "Shared work stays." },
      },
    });
    globalThis.fetch = h.fetchMock;
    const preview = await createAccountDeletionPreviewApi();
    expect(preview.deletedForever.projects).toEqual([{ name: "Solo launch" }]);
    expect(preview.deletedForever).toMatchObject({
      videoCount: 2,
      videoAssetCount: 3,
      videoCommentCount: 4,
      videoJobCount: 5,
    });
    expect(JSON.parse(h.captures[0].body as string)).toEqual({});
  });

  it("confirms with exactly preview_id and password", async () => {
    const h = mockFetch({ ok: true, status: 202, json: { status: "in_progress" } });
    globalThis.fetch = h.fetchMock;
    await confirmAccountDeletionApi("00000000-0000-4000-8000-000000000001", "current-password");
    expect(JSON.parse(h.captures[0].body as string)).toEqual({
      preview_id: "00000000-0000-4000-8000-000000000001",
      password: "current-password",
    });
  });

  it("checks status with an empty body and no receipt URL", async () => {
    const h = mockFetch({ ok: true, json: { status: "complete" } });
    globalThis.fetch = h.fetchMock;
    await getAccountDeletionStatusApi();
    expect(h.captures[0].url).toMatch(/\/auth\/account-deletion\/status$/);
    expect(JSON.parse(h.captures[0].body as string)).toEqual({});
  });

  it("parses a valid refreshed preview from an inventory conflict", () => {
    const failure = accountDeletionFailure(
      new ApiError({
        status: 409,
        body: {
          error: "inventory_changed",
          message: "Review the refreshed list.",
          fresh_preview: {
            preview_id: "00000000-0000-4000-8000-000000000002",
            expires_at: "2026-09-01T00:00:00.000Z",
            can_confirm: true,
            blocking_message: null,
            deleted_forever: {
              projects: [{ name: "Renamed personal launch" }],
              private_chat_count: 1,
              file_count: 2,
              artifact_count: 3,
              video_count: 4,
              video_asset_count: 5,
              video_comment_count: 6,
              video_job_count: 7,
              published_copy_count: 8,
              comment_count: 9,
              showcase_count: 10,
            },
            stays_with_your_team: {
              projects: [{ name: "Team launch" }],
              explanation: "Shared work stays.",
            },
          },
        },
      }),
    );

    expect(failure?.freshPreview?.previewId).toBe("00000000-0000-4000-8000-000000000002");
    expect(failure?.freshPreview?.deletedForever.videoAssetCount).toBe(5);
  });

  it("keeps the deletion error but drops a malformed refreshed preview", () => {
    const failure = accountDeletionFailure(
      new ApiError({
        status: 409,
        body: {
          error: "inventory_changed",
          message: "Review the refreshed list.",
          fresh_preview: { preview_id: 42 },
        },
      }),
    );

    expect(failure).toEqual({ code: "inventory_changed", message: "Review the refreshed list." });
  });
});

describe("getMeApi impersonation", () => {
  const originalFetch = globalThis.fetch;
  afterEach(() => {
    globalThis.fetch = originalFetch;
  });
  const user = { id: "client", email: "client@example.test", name: "Client", role: "user", avatar_url: null };

  it("reads the acting admin from an impersonated session", async () => {
    globalThis.fetch = mockFetch({
      ok: true,
      json: { user, impersonation: { by: { id: "admin", email: "admin@example.test", name: "Admin" } } },
    }).fetchMock;

    expect((await getMeApi()).impersonation).toEqual({ id: "admin", email: "admin@example.test", name: "Admin" });
  });

  it("reads null, a missing field, or a malformed one as not impersonating", async () => {
    for (const impersonation of [null, undefined, { by: { id: "admin" } }, "admin"]) {
      globalThis.fetch = mockFetch({ ok: true, json: { user, impersonation } }).fetchMock;
      expect((await getMeApi()).impersonation).toBeNull();
    }
  });
});

describe("logoutApi", () => {
  const originalFetch = globalThis.fetch;
  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  it("returns the Marketplace's own sign-out only when the server names a web address", async () => {
    globalThis.fetch = mockFetch({
      ok: true,
      json: { message: "Logged out", marketplace_sign_out_url: "https://app.awesomic.test/logout" },
    }).fetchMock;
    expect(await logoutApi("tok")).toBe("https://app.awesomic.test/logout");

    globalThis.fetch = mockFetch({ ok: true, json: { message: "Logged out" } }).fetchMock;
    expect(await logoutApi("tok")).toBeNull();

    // Never a navigation to anything but a web page.
    globalThis.fetch = mockFetch({
      ok: true,
      json: { message: "Logged out", marketplace_sign_out_url: "javascript:alert(1)" },
    }).fetchMock;
    expect(await logoutApi("tok")).toBeNull();
  });

  it("names the session in the bearer and ends it in one attempt, so a retry cannot land on another tab's cookie", async () => {
    const h = mockFetch({ ok: false, status: 503, json: { error: "unavailable" } });
    globalThis.fetch = h.fetchMock;

    await expect(logoutApi("client-token", { singleAttempt: true })).rejects.toThrow();

    expect(h.captures).toHaveLength(1);
    expect(h.captures[0]?.headers.Authorization).toBe("Bearer client-token");
  });

  it("keeps the ordinary sign-out on the transport's retry, so a transient failure cannot leave a live session", async () => {
    // The server falls back to the browser's session cookie for a bearer it no
    // longer knows. That is why the impersonation exit names its own session and
    // stops after one attempt — but the ordinary sign-out is the tab's own
    // session, and a transient failure there must not leave it alive behind a
    // signed-out screen.
    const captures: Captured[] = [];
    let attempts = 0;
    globalThis.fetch = mock((url: string, init?: RequestInit) => {
      captures.push({
        url,
        method: init?.method ?? "GET",
        headers: (init?.headers ?? {}) as Record<string, string>,
        body: (init?.body ?? null) as BodyInit | null,
      });
      attempts += 1;
      if (attempts === 1) return Promise.reject(new Error("network down"));
      return Promise.resolve({
        ok: true,
        status: 200,
        headers: { get: () => null } as unknown as Headers,
        json: () => Promise.resolve({ message: "Logged out" }),
        text: () => Promise.resolve(JSON.stringify({ message: "Logged out" })),
      } as unknown as Response);
    }) as unknown as typeof fetch;

    await logoutApi(null);

    expect(captures).toHaveLength(2);
  });

  it("sends no bearer when the tab holds no session of its own, so another tab's session survives", async () => {
    // The transport answers as the session shared storage carries. A tab that
    // holds no session of its own must not end that one: it ends the browser's
    // cookie session instead, and sends no bearer at all.
    const previousStorage = globalThis.localStorage;
    globalThis.localStorage = {
      getItem: () => "other-tab-token",
      setItem: () => {},
      removeItem: () => {},
      clear: () => {},
      key: () => null,
      length: 0,
    } as Storage;

    try {
      const h = mockFetch({ ok: true, json: { message: "Logged out" } });
      globalThis.fetch = h.fetchMock;

      await logoutApi(null);

      expect(h.captures).toHaveLength(1);
      expect(h.captures[0]?.headers.Authorization).toBeUndefined();
    } finally {
      globalThis.localStorage = previousStorage;
    }
  });
});

describe("emailConfirmFailure", () => {
  it("turns the confirm route's error envelope into the outcome the page renders", () => {
    const failure = (status: number, body: unknown) => emailConfirmFailure(new ApiError({ status, body }));
    expect(failure(409, { error: "other_browser" })).toEqual({ kind: "other_browser" });
    expect(failure(410, { error: "expired" })).toEqual({ kind: "expired" });
    expect(failure(400, { error: "invalid_request" })).toEqual({ kind: "expired" });
    expect(failure(409, { error: "verify_access" })).toEqual({ kind: "verify_access" });
    expect(failure(409, { error: "link_password_required" })).toEqual({
      kind: "refused",
      reason: "link_password_required",
    });
  });

  it("treats a malformed envelope or a non-API error as an unexplained refusal", () => {
    expect(emailConfirmFailure(new ApiError({ status: 500, body: "<html>" }))).toEqual({
      kind: "refused",
      reason: null,
    });
    expect(emailConfirmFailure(new ApiError({ status: 409, body: { error: 42 } }))).toEqual({
      kind: "refused",
      reason: null,
    });
    expect(emailConfirmFailure(new TypeError("Failed to fetch"))).toEqual({ kind: "refused", reason: null });
  });
});
