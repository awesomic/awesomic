import { describe, expect, mock, test } from "bun:test";
import type { AuthContext } from "@/api/middleware/auth.ts";
import {
  createTeamLogoHandlers,
  MAX_TEAM_LOGO_BYTES,
  MAX_TEAM_LOGO_DIMENSION,
  sniffTeamLogo,
} from "@/api/routes/team-logo.ts";
import { ForbiddenError, NotFoundError, UnauthorizedError, ValidationError } from "@/shared/index.ts";

const TEAM_ID = "550e8400-e29b-41d4-a716-446655440000";
const LEGACY_KEY = `teams/${TEAM_ID}/logo.webp`;
const OLD_URL = `/api/teams/${TEAM_ID}/logo?v=1700000000000-aaaaaaaa`;
const OLD_KEY = `teams/${TEAM_ID}/logo-1700000000000-aaaaaaaa`;
const URL_PATTERN = new RegExp(`^/api/teams/${TEAM_ID}/logo\\?v=(\\d+-[0-9a-f]{8})$`);

/** A lossless (`VP8L`) WebP header for a `width`×`height` image, padded with `payloadBytes`. */
function webpBytes(width = 256, height = 256, payloadBytes = 16): Uint8Array<ArrayBuffer> {
  const bytes = new Uint8Array(25 + payloadBytes + 5);
  const text = new TextEncoder();
  bytes.set(text.encode("RIFF"), 0);
  bytes.set(text.encode("WEBP"), 8);
  bytes.set(text.encode("VP8L"), 12);
  bytes[20] = 0x2f;
  const bits = ((width - 1) & 0x3fff) | (((height - 1) & 0x3fff) << 14);
  new DataView(bytes.buffer).setUint32(21, bits, true);
  return bytes;
}

/** A PNG signature plus `IHDR` for a `width`×`height` image. */
function pngBytes(width = 256, height = 64): Uint8Array<ArrayBuffer> {
  const bytes = new Uint8Array(40);
  bytes.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0);
  const view = new DataView(bytes.buffer);
  view.setUint32(8, 13);
  bytes.set(new TextEncoder().encode("IHDR"), 12);
  view.setUint32(16, width);
  view.setUint32(20, height);
  return bytes;
}

function ctx(overrides: Partial<AuthContext> = {}): AuthContext {
  return {
    userId: "user-1",
    email: "owner@example.com",
    name: "Owner",
    avatarUrl: null,
    userRole: "user",
    sessionToken: "t",
    teamId: TEAM_ID,
    teamName: "Team",
    teamRole: "owner",
    ...overrides,
  } as AuthContext;
}

function fakeStorage() {
  const blobs = new Map<string, Uint8Array<ArrayBuffer>>();
  const types = new Map<string, string>();
  return {
    blobs,
    types,
    put: mock(async (key: string, stream: ReadableStream, opts: { contentType: string }) => {
      blobs.set(key, new Uint8Array(await new Response(stream).arrayBuffer()));
      types.set(key, opts.contentType);
      return { etag: "e" };
    }),
    delete: mock(async (key: string) => {
      blobs.delete(key);
    }),
    head: mock(async (key: string) =>
      blobs.has(key)
        ? { size: blobs.get(key)?.byteLength ?? 0, etag: "e", contentType: "application/octet-stream" }
        : null,
    ),
    getStream: mock(async (key: string) => new Blob([blobs.get(key) ?? new Uint8Array()]).stream()),
  };
}

/**
 * One `teams` row and one `users` row behind the SQL the handlers send.
 * `failUpdate` makes the logo_url UPDATE throw, as a lost connection would.
 */
function fakePool(
  opts: { logoUrl?: string | null; teamExists?: boolean; userEligible?: boolean; failUpdate?: boolean } = {},
) {
  const state = { logoUrl: opts.logoUrl ?? null, teamExists: opts.teamExists ?? true };
  const sql: string[] = [];
  const run = async (statement: string, params: unknown[] = []) => {
    sql.push(statement);
    if (statement.includes("FROM users")) return { rows: opts.userEligible === false ? [] : [{ id: params[0] }] };
    if (statement.startsWith("SELECT logo_url FROM teams")) {
      return { rows: state.teamExists ? [{ logo_url: state.logoUrl }] : [] };
    }
    if (statement.startsWith("UPDATE teams SET logo_url")) {
      if (opts.failUpdate) throw new Error("connection lost");
      pending = { logoUrl: (statement.includes("NULL") ? null : params[0]) as string | null };
      return { rows: [] };
    }
    if (statement === "COMMIT" && pending) {
      state.logoUrl = pending.logoUrl;
      pending = null;
    }
    if (statement === "ROLLBACK") pending = null;
    return { rows: [] };
  };
  let pending: { logoUrl: string | null } | null = null;
  const release = mock(() => undefined);
  return {
    state,
    sql,
    release,
    query: mock(run),
    connect: mock(async () => ({ query: run, release })),
  };
}

function upload(body: BodyInit, contentType = "image/webp", headers: Record<string, string> = {}) {
  return new Request("http://test/teams/logo", {
    method: "POST",
    headers: { "Content-Type": contentType, ...headers },
    body,
  });
}

const remove = () => new Request("http://test/teams/logo", { method: "DELETE" });

describe("sniffTeamLogo", () => {
  test("reads the size of lossless, lossy and extended WebP and of PNG", () => {
    expect(sniffTeamLogo(webpBytes(256, 64))).toEqual({ contentType: "image/webp", width: 256, height: 64 });

    const lossy = webpBytes();
    lossy.set(new TextEncoder().encode("VP8 "), 12);
    lossy.set([0, 0, 0, 0x9d, 0x01, 0x2a], 20);
    new DataView(lossy.buffer).setUint16(26, 200, true);
    new DataView(lossy.buffer).setUint16(28, 100, true);
    expect(sniffTeamLogo(lossy)).toEqual({ contentType: "image/webp", width: 200, height: 100 });

    const extended = webpBytes();
    extended.set(new TextEncoder().encode("VP8X"), 12);
    extended.set([255, 0, 0, 63, 0, 0], 24);
    expect(sniffTeamLogo(extended)).toEqual({ contentType: "image/webp", width: 256, height: 64 });

    expect(sniffTeamLogo(pngBytes(300, 20))).toEqual({ contentType: "image/png", width: 300, height: 20 });
  });

  test("refuses SVG, short input, and a WebP whose first chunk it does not know", () => {
    expect(
      sniffTeamLogo(new TextEncoder().encode('<svg xmlns="http://www.w3.org/2000/svg"><script>x</script></svg>')),
    ).toBe(null);
    expect(sniffTeamLogo(new Uint8Array(4))).toBeNull();
    const unknown = webpBytes();
    unknown.set(new TextEncoder().encode("ANIM"), 12);
    expect(sniffTeamLogo(unknown)).toBeNull();
    const noIhdr = pngBytes();
    noIhdr.set(new TextEncoder().encode("IDAT"), 12);
    expect(sniffTeamLogo(noIhdr)).toBeNull();
  });
});

describe("team logo routes", () => {
  test("the owner uploads a WebP logo: stored under a versioned key the saved URL names", async () => {
    const storage = fakeStorage();
    const pool = fakePool();
    const res = await createTeamLogoHandlers(pool as never, storage).handleUploadLogo(upload(webpBytes()), ctx());
    expect(res.status).toBe(200);
    const body = (await res.json()) as { logo_url: string };
    const version = body.logo_url.match(URL_PATTERN)?.[1];
    expect(version).toBeDefined();
    expect(storage.blobs.get(`teams/${TEAM_ID}/logo-${version}`)).toEqual(webpBytes());
    expect(storage.types.get(`teams/${TEAM_ID}/logo-${version}`)).toBe("image/webp");
    expect(pool.state.logoUrl).toBe(body.logo_url);
    // The account-deletion fence and the team row lock come before the write, in that order.
    const fence = pool.sql.findIndex((s) => s.includes("FROM users") && s.includes("disabled = FALSE"));
    const rowLock = pool.sql.findIndex((s) => s.includes("FROM teams") && s.includes("FOR UPDATE"));
    const write = pool.sql.findIndex((s) => s.startsWith("UPDATE teams"));
    expect(fence).toBeGreaterThan(-1);
    expect(fence).toBeLessThan(rowLock);
    expect(rowLock).toBeLessThan(write);
    expect(pool.release).toHaveBeenCalledTimes(1);
  });

  test("a PNG upload (Safari and the iOS app encode PNG) is stored and served as PNG", async () => {
    const storage = fakeStorage();
    const pool = fakePool();
    const handlers = createTeamLogoHandlers(pool as never, storage);
    const res = await handlers.handleUploadLogo(upload(pngBytes(256, 64), "image/png"), ctx());
    expect(res.status).toBe(200);
    const { logo_url } = (await res.json()) as { logo_url: string };
    const version = logo_url.match(URL_PATTERN)?.[1];
    expect(storage.types.get(`teams/${TEAM_ID}/logo-${version}`)).toBe("image/png");

    const get = await handlers.handleGetLogo(new Request(`http://test/teams/${TEAM_ID}/logo?v=${version}`));
    expect(get.headers.get("Content-Type")).toBe("image/png");
    expect(new Uint8Array(await get.arrayBuffer())).toEqual(pngBytes(256, 64));
  });

  test("refuses bytes that do not match the declared type", async () => {
    const storage = fakeStorage();
    const handlers = createTeamLogoHandlers(fakePool() as never, storage);
    await expect(handlers.handleUploadLogo(upload(pngBytes(), "image/webp"), ctx())).rejects.toBeInstanceOf(
      ValidationError,
    );
    await expect(handlers.handleUploadLogo(upload(webpBytes(), "image/png"), ctx())).rejects.toBeInstanceOf(
      ValidationError,
    );
    expect(storage.put).not.toHaveBeenCalled();
  });

  test("refuses an image wider or taller than the cap, and a zero-size one", async () => {
    const storage = fakeStorage();
    const handlers = createTeamLogoHandlers(fakePool() as never, storage);
    const over = MAX_TEAM_LOGO_DIMENSION + 1;
    await expect(handlers.handleUploadLogo(upload(webpBytes(over, 10)), ctx())).rejects.toBeInstanceOf(ValidationError);
    await expect(handlers.handleUploadLogo(upload(pngBytes(10, 20_000), "image/png"), ctx())).rejects.toBeInstanceOf(
      ValidationError,
    );
    await expect(handlers.handleUploadLogo(upload(pngBytes(0, 10), "image/png"), ctx())).rejects.toBeInstanceOf(
      ValidationError,
    );
    expect(storage.put).not.toHaveBeenCalled();
  });

  test("a replace deletes the previous version's bytes only after the new pointer is saved", async () => {
    const storage = fakeStorage();
    storage.blobs.set(OLD_KEY, webpBytes());
    const pool = fakePool({ logoUrl: OLD_URL });
    const res = await createTeamLogoHandlers(pool as never, storage).handleUploadLogo(upload(webpBytes(64, 64)), ctx());
    const { logo_url } = (await res.json()) as { logo_url: string };
    expect(pool.state.logoUrl).toBe(logo_url);
    expect(storage.blobs.has(OLD_KEY)).toBe(false);
    expect([...storage.blobs.keys()]).toEqual([`teams/${TEAM_ID}/logo-${logo_url.match(URL_PATTERN)?.[1]}`]);
  });

  test("replacing a logo from before versioned keys removes the legacy key", async () => {
    const storage = fakeStorage();
    storage.blobs.set(LEGACY_KEY, webpBytes());
    const pool = fakePool({ logoUrl: `/api/teams/${TEAM_ID}/logo?v=1700000000000` });
    await createTeamLogoHandlers(pool as never, storage).handleUploadLogo(upload(webpBytes()), ctx());
    expect(storage.blobs.has(LEGACY_KEY)).toBe(false);
  });

  test("a failed pointer update deletes the new bytes and keeps the live logo", async () => {
    const storage = fakeStorage();
    storage.blobs.set(OLD_KEY, webpBytes());
    const pool = fakePool({ logoUrl: OLD_URL, failUpdate: true });
    const handlers = createTeamLogoHandlers(pool as never, storage);
    await expect(handlers.handleUploadLogo(upload(pngBytes(), "image/png"), ctx())).rejects.toThrow("connection lost");
    expect(pool.sql).toContain("ROLLBACK");
    expect(pool.state.logoUrl).toBe(OLD_URL);
    expect([...storage.blobs.keys()]).toEqual([OLD_KEY]);
    const get = await handlers.handleGetLogo(new Request(`http://test/teams/${TEAM_ID}/logo`));
    expect(get.status).toBe(200);
  });

  test("no database connection: the new bytes are dropped and the live logo stays", async () => {
    const storage = fakeStorage();
    storage.blobs.set(OLD_KEY, webpBytes());
    const pool = fakePool({ logoUrl: OLD_URL });
    pool.connect.mockImplementationOnce(async () => {
      throw new Error("pool exhausted");
    });
    const handlers = createTeamLogoHandlers(pool as never, storage);
    await expect(handlers.handleUploadLogo(upload(pngBytes(), "image/png"), ctx())).rejects.toThrow("pool exhausted");
    expect(pool.state.logoUrl).toBe(OLD_URL);
    expect([...storage.blobs.keys()]).toEqual([OLD_KEY]);
  });

  test("an uploader whose account is being deleted cannot publish a logo", async () => {
    const storage = fakeStorage();
    const pool = fakePool({ userEligible: false });
    await expect(
      createTeamLogoHandlers(pool as never, storage).handleUploadLogo(upload(webpBytes()), ctx()),
    ).rejects.toBeInstanceOf(UnauthorizedError);
    expect(storage.blobs.size).toBe(0);
    expect(pool.state.logoUrl).toBeNull();
  });

  test("an upload for a team that no longer exists leaves no blob behind", async () => {
    const storage = fakeStorage();
    const handlers = createTeamLogoHandlers(fakePool({ teamExists: false }) as never, storage);
    await expect(handlers.handleUploadLogo(upload(webpBytes()), ctx())).rejects.toBeInstanceOf(NotFoundError);
    expect(storage.blobs.size).toBe(0);
  });

  test("a platform admin supporting the team may upload too", async () => {
    const res = await createTeamLogoHandlers(fakePool() as never, fakeStorage()).handleUploadLogo(
      upload(webpBytes()),
      ctx({ teamRole: "member", userRole: "admin" }),
    );
    expect(res.status).toBe(200);
  });

  test("a plain member cannot upload or remove the logo", async () => {
    const storage = fakeStorage();
    const pool = fakePool();
    const handlers = createTeamLogoHandlers(pool as never, storage);
    await expect(handlers.handleUploadLogo(upload(webpBytes()), ctx({ teamRole: "member" }))).rejects.toBeInstanceOf(
      ForbiddenError,
    );
    await expect(handlers.handleDeleteLogo(remove(), ctx({ teamRole: "member" }))).rejects.toBeInstanceOf(
      ForbiddenError,
    );
    expect(storage.put).not.toHaveBeenCalled();
    expect(pool.connect).not.toHaveBeenCalled();
  });

  test("refuses a content type outside WebP and PNG, including SVG", async () => {
    const storage = fakeStorage();
    const handlers = createTeamLogoHandlers(fakePool() as never, storage);
    await expect(handlers.handleUploadLogo(upload("<svg/>", "image/svg+xml"), ctx())).rejects.toBeInstanceOf(
      ValidationError,
    );
    expect(storage.put).not.toHaveBeenCalled();
  });

  test("refuses SVG/HTML bytes smuggled under an image header", async () => {
    const storage = fakeStorage();
    const handlers = createTeamLogoHandlers(fakePool() as never, storage);
    await expect(handlers.handleUploadLogo(upload('<svg onload="alert(1)"></svg>'), ctx())).rejects.toBeInstanceOf(
      ValidationError,
    );
    await expect(
      handlers.handleUploadLogo(upload('<svg onload="alert(1)"></svg>', "image/png"), ctx()),
    ).rejects.toBeInstanceOf(ValidationError);
    expect(storage.put).not.toHaveBeenCalled();
  });

  test("answers 413 for a body over the cap without storing anything", async () => {
    const storage = fakeStorage();
    const handlers = createTeamLogoHandlers(fakePool() as never, storage);
    const res = await handlers.handleUploadLogo(upload(webpBytes(256, 256, MAX_TEAM_LOGO_BYTES)), ctx());
    expect(res.status).toBe(413);
    expect(storage.put).not.toHaveBeenCalled();
  });

  test("removing the logo clears the pointer under the row lock, then the stored bytes", async () => {
    const storage = fakeStorage();
    storage.blobs.set(OLD_KEY, webpBytes());
    const pool = fakePool({ logoUrl: OLD_URL });
    const handlers = createTeamLogoHandlers(pool as never, storage);
    const res = await handlers.handleDeleteLogo(remove(), ctx());
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ logo_url: null });
    expect(pool.sql.some((s) => s.includes("FROM teams") && s.includes("FOR UPDATE"))).toBe(true);
    expect(pool.state.logoUrl).toBeNull();
    expect(storage.blobs.size).toBe(0);
    await expect(handlers.handleGetLogo(new Request(`http://test/teams/${TEAM_ID}/logo`))).rejects.toBeInstanceOf(
      NotFoundError,
    );
  });

  test("GET serves the current version as non-sniffable, sandboxed WebP, with a short, private, revalidated cache", async () => {
    const storage = fakeStorage();
    storage.blobs.set(OLD_KEY, webpBytes());
    const handlers = createTeamLogoHandlers(fakePool({ logoUrl: OLD_URL }) as never, storage);
    const res = await handlers.handleGetLogo(new Request(`http://test${OLD_URL.replace("/api", "")}`));
    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Type")).toBe("image/webp");
    expect(res.headers.get("X-Content-Type-Options")).toBe("nosniff");
    expect(res.headers.get("Content-Security-Policy")).toBe("default-src 'none'; sandbox");
    expect(res.headers.get("Cache-Control")).toBe("private, max-age=300, must-revalidate");
    expect(new Uint8Array(await res.arrayBuffer())).toEqual(webpBytes());

    const stale = await handlers.handleGetLogo(new Request(`http://test/teams/${TEAM_ID}/logo?v=1`));
    expect(stale.headers.get("Cache-Control")).toBe("private, max-age=300, must-revalidate");
  });

  test("GET falls back to the legacy key for a logo uploaded before versioned keys", async () => {
    const storage = fakeStorage();
    storage.blobs.set(LEGACY_KEY, webpBytes());
    const handlers = createTeamLogoHandlers(
      fakePool({ logoUrl: `/api/teams/${TEAM_ID}/logo?v=1700000000000` }) as never,
      storage,
    );
    const res = await handlers.handleGetLogo(new Request(`http://test/teams/${TEAM_ID}/logo?v=1700000000000`));
    expect(res.status).toBe(200);
    expect(new Uint8Array(await res.arrayBuffer())).toEqual(webpBytes());
  });

  test("GET is 404 when logo_url is null, even with bytes left in storage", async () => {
    const storage = fakeStorage();
    storage.blobs.set(OLD_KEY, webpBytes());
    storage.blobs.set(LEGACY_KEY, webpBytes());
    const handlers = createTeamLogoHandlers(fakePool({ logoUrl: null }) as never, storage);
    await expect(
      handlers.handleGetLogo(new Request(`http://test${OLD_URL.replace("/api", "")}`)),
    ).rejects.toBeInstanceOf(NotFoundError);
    expect(storage.getStream).not.toHaveBeenCalled();
  });

  test("GET never serves stored bytes that are not a WebP or PNG", async () => {
    const storage = fakeStorage();
    storage.blobs.set(OLD_KEY, new TextEncoder().encode("<svg onload=alert(1)></svg>") as Uint8Array<ArrayBuffer>);
    const handlers = createTeamLogoHandlers(fakePool({ logoUrl: OLD_URL }) as never, storage);
    await expect(handlers.handleGetLogo(new Request(`http://test/teams/${TEAM_ID}/logo`))).rejects.toBeInstanceOf(
      NotFoundError,
    );
  });

  test("GET is 404 for an unknown team and refuses a malformed team id", async () => {
    const handlers = createTeamLogoHandlers(fakePool({ teamExists: false }) as never, fakeStorage());
    await expect(handlers.handleGetLogo(new Request(`http://test/teams/${TEAM_ID}/logo`))).rejects.toBeInstanceOf(
      NotFoundError,
    );
    await expect(handlers.handleGetLogo(new Request("http://test/teams/not-a-uuid/logo"))).rejects.toBeInstanceOf(
      ValidationError,
    );
  });
});
