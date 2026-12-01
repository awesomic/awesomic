import { describe, expect, test } from "bun:test";
import {
  AWESOMIC_CLOUD_ERROR_CODES,
  AWESOMIC_CONTENT_KINDS,
  AWESOMIC_INSTANCE_HEADER,
  awesomicContentPath,
  awesomicTrendFilesPath,
  parseAwesomicCloudError,
  parseAwesomicContentKind,
  parseAwesomicContentPage,
  parseAwesomicHeartbeatRequest,
  parseAwesomicHeartbeatResponse,
  parseAwesomicInstanceHeader,
  parseAwesomicRegisterRequest,
  parseAwesomicRegisterResponse,
  parseAwesomicTrendFiles,
} from "../awesomic-cloud-wire.ts";
import {
  awesomicCloudStubFetch,
  STUB_INSTANCE_ID,
  STUB_TREND_ID,
  STUB_USER_TOKEN,
  stubCloudError,
  stubContentPages,
  stubHeartbeatResponse,
  stubRegisterResponse,
  stubTrendFiles,
} from "./awesomic-cloud-stub.ts";

/** What a parser sees after the body crossed the network. */
function wire(value: unknown): Record<string, unknown> {
  return JSON.parse(JSON.stringify(value));
}

/** A copy of `value` with one nested field replaced. */
function withField(value: unknown, path: (string | number)[], next: unknown): Record<string, unknown> {
  const copy = wire(value);
  let target: Record<string | number, unknown> = copy;
  for (const key of path.slice(0, -1)) target = target[key] as Record<string | number, unknown>;
  target[path.at(-1) as string | number] = next;
  return copy;
}

describe("wire names", () => {
  test("header, endpoint paths and content kinds are the contract Production serves", () => {
    expect(AWESOMIC_INSTANCE_HEADER).toBe("X-Awesomic-Instance");
    expect(AWESOMIC_CONTENT_KINDS).toEqual(["skills", "apps", "trends"]);
    expect(awesomicContentPath("trends")).toBe("/api/content/trends");
    expect(awesomicTrendFilesPath(STUB_TREND_ID, "assets/a b.png")).toBe(
      `/api/content/trends/${STUB_TREND_ID}/files/assets/a%20b.png`,
    );
    expect(AWESOMIC_CLOUD_ERROR_CODES).toEqual([
      "INVALID_REQUEST",
      "TOKEN_INVALID",
      "CREDITS_REFUSED",
      "ENDPOINT_NOT_ALLOWED",
      "NOT_FOUND",
      "UNAVAILABLE",
    ]);
  });

  test("the instance header admits one UUID only", () => {
    expect(parseAwesomicInstanceHeader(STUB_INSTANCE_ID.toUpperCase())).toBe(STUB_INSTANCE_ID);
    expect(parseAwesomicInstanceHeader("not-a-uuid")).toBeNull();
    expect(parseAwesomicInstanceHeader(null)).toBeNull();
  });
});

describe("register and heartbeat", () => {
  test("parsers accept the stub's answers and the instance's requests", () => {
    expect(parseAwesomicRegisterResponse(wire(stubRegisterResponse))).toEqual(stubRegisterResponse);
    expect(parseAwesomicHeartbeatResponse(wire(stubHeartbeatResponse))).toEqual(stubHeartbeatResponse);
    const register = { origin: "https://studio.example.org", version: "1.4.0" };
    expect(parseAwesomicRegisterRequest(register)).toEqual(register);
    const heartbeat = { version: "1.4.0", active_users: 3, turns_7d: 120 };
    expect(parseAwesomicHeartbeatRequest({ ...heartbeat, project_names: ["x"] })).toEqual(heartbeat);
  });

  test("broken bodies are refused", () => {
    expect(parseAwesomicRegisterResponse(withField(stubRegisterResponse, ["team_id"], "team-1"))).toBeNull();
    expect(parseAwesomicHeartbeatResponse(withField(stubHeartbeatResponse, ["last_seen_at"], "yesterday"))).toBeNull();
    expect(parseAwesomicHeartbeatResponse(withField(stubHeartbeatResponse, ["last_seen_at"], "2026"))).toBeNull();
    const offset = withField(stubHeartbeatResponse, ["last_seen_at"], "2026-10-16T08:00:00+02:00");
    expect(parseAwesomicHeartbeatResponse(offset)?.last_seen_at).toBe("2026-10-16T08:00:00+02:00");
    expect(parseAwesomicRegisterRequest({ origin: "https://studio.example.org/app", version: "1" })).toBeNull();
    expect(parseAwesomicRegisterRequest({ origin: "ftp://studio.example.org", version: "1" })).toBeNull();
    expect(parseAwesomicHeartbeatRequest({ version: "1", active_users: -1, turns_7d: 0 })).toBeNull();
    expect(parseAwesomicHeartbeatRequest({ version: "1", active_users: 1.5, turns_7d: 0 })).toBeNull();
    expect(parseAwesomicRegisterResponse("<html>")).toBeNull();
    expect(parseAwesomicRegisterResponse([])).toBeNull();
  });
});

describe("error bodies", () => {
  test("every code parses with its own status", () => {
    for (const code of AWESOMIC_CLOUD_ERROR_CODES) {
      const { status, body } = stubCloudError(code);
      expect(parseAwesomicCloudError(status, wire(body))).toEqual(body);
    }
  });

  test("an unknown code or a code on the wrong status is refused", () => {
    const { body } = stubCloudError("CREDITS_REFUSED");
    expect(parseAwesomicCloudError(401, wire(body))).toBeNull();
    expect(parseAwesomicCloudError(402, withField(body, ["error", "code"], "CAP_REACHED"))).toBeNull();
    expect(parseAwesomicCloudError(402, { error: "credits" })).toBeNull();
  });
});

describe("content pages", () => {
  test("each kind's parser accepts the stub's page", () => {
    for (const kind of AWESOMIC_CONTENT_KINDS) {
      expect(parseAwesomicContentPage(kind, wire(stubContentPages[kind]))).toEqual(stubContentPages[kind]);
    }
    expect(parseAwesomicTrendFiles(wire(stubTrendFiles))).toEqual(stubTrendFiles);
  });

  test("an unknown kind or a page of another kind is refused", () => {
    expect(parseAwesomicContentKind("templates")).toBeNull();
    expect(parseAwesomicContentPage("skills", wire(stubContentPages.apps))).toBeNull();
    expect(parseAwesomicContentPage("skills", withField(stubContentPages.skills, ["kind"], "templates"))).toBeNull();
  });

  test("unknown enum members in an item refuse the page", () => {
    const apps = stubContentPages.apps;
    const trends = stubContentPages.trends;
    for (const [path, value] of [
      [["items", 0, "visibility"], "community"],
      [["items", 0, "source_kind"], "team_private"],
      [["items", 0, "version", "transport_kind"], "websocket"],
      [["items", 0, "version", "risk_level"], "unknown"],
    ] as const) {
      expect(parseAwesomicContentPage("apps", withField(apps, [...path], value))).toBeNull();
    }
    expect(parseAwesomicContentPage("trends", withField(trends, ["items", 0, "access_type"], "paid"))).toBeNull();
    const withAsset = withField(trends, ["items", 0, "asset"], { path: "a.gif", kind: "gif" });
    expect(parseAwesomicContentPage("trends", withAsset)).toBeNull();
  });

  test("app items carry what core's install and health checks read", () => {
    const app = parseAwesomicContentPage("apps", wire(stubContentPages.apps))?.items[0];
    expect(app?.source_url).toBe("https://www.figma.com");
    expect(app?.version.registry_metadata).toEqual({ auth_mode: "provider_oauth", allow_manifest_superset: true });
    const apps = stubContentPages.apps;
    expect(
      parseAwesomicContentPage("apps", withField(apps, ["items", 0, "version", "registry_metadata"], null)),
    ).toBeNull();
    expect(parseAwesomicContentPage("apps", withField(apps, ["items", 0, "source_url"], 7))).toBeNull();
  });

  test("ids have the item key's shape; trend UUIDs compare lower-cased", () => {
    const trends = stubContentPages.trends;
    const upper = withField(trends, ["ids"], [STUB_TREND_ID.toUpperCase()]);
    const upperItem = withField(upper, ["items", 0, "id"], STUB_TREND_ID.toUpperCase());
    expect(parseAwesomicContentPage("trends", upperItem)?.ids).toEqual([STUB_TREND_ID]);
    expect(parseAwesomicContentPage("trends", withField(trends, ["ids"], [STUB_TREND_ID, "figma"]))).toBeNull();
    expect(
      parseAwesomicContentPage(
        "skills",
        withField(stubContentPages.skills, ["ids"], ["landing-page-craft", "Bad Slug"]),
      ),
    ).toBeNull();
  });

  test("ids must be unique and must list every item", () => {
    const skills = stubContentPages.skills;
    expect(parseAwesomicContentPage("skills", withField(skills, ["ids"], ["humanizer"]))).toBeNull();
    expect(
      parseAwesomicContentPage("skills", withField(skills, ["ids"], ["landing-page-craft", "landing-page-craft"])),
    ).toBeNull();
    const removal = withField(skills, ["ids"], ["landing-page-craft"]);
    expect(parseAwesomicContentPage("skills", removal)?.ids).toEqual(["landing-page-craft"]);
    expect(parseAwesomicContentPage("skills", withField(skills, ["items"], []))?.items).toEqual([]);
  });

  test("a skill without SKILL.md or with a bad slug is refused", () => {
    const skills = stubContentPages.skills;
    const noHandbook = withField(skills, ["items", 0, "files"], [{ path: "README.md", content: "x" }]);
    expect(parseAwesomicContentPage("skills", noHandbook)).toBeNull();
    expect(parseAwesomicContentPage("skills", withField(skills, ["items", 0, "slug"], "Landing Page"))).toBeNull();
  });
});

describe("stub fetch", () => {
  const headers = { Authorization: `Bearer ${STUB_USER_TOKEN}`, [AWESOMIC_INSTANCE_HEADER]: STUB_INSTANCE_ID };

  test("answers every endpoint with a body the parsers accept", async () => {
    const register = await awesomicCloudStubFetch("https://cloud.test/api/instances/register", {
      method: "POST",
      headers,
    });
    expect(parseAwesomicRegisterResponse(await register.json())).toEqual(stubRegisterResponse);
    const page = await awesomicCloudStubFetch("https://cloud.test/api/content/apps?since=x", { headers });
    expect(parseAwesomicContentPage("apps", await page.json())).toEqual(stubContentPages.apps);
    const files = await awesomicCloudStubFetch(`https://cloud.test${awesomicTrendFilesPath(STUB_TREND_ID)}`, {
      headers,
    });
    expect(parseAwesomicTrendFiles(await files.json())).toEqual(stubTrendFiles);
  });

  test("refuses a call without the token or the instance header", async () => {
    const response = await awesomicCloudStubFetch("https://cloud.test/api/content/skills", {
      headers: { Authorization: `Bearer ${STUB_USER_TOKEN}` },
    });
    expect(parseAwesomicCloudError(response.status, await response.json())?.error.code).toBe("TOKEN_INVALID");
  });

  test("an unknown path answers a NOT_FOUND body the parser accepts", async () => {
    const missing = await awesomicCloudStubFetch(`https://cloud.test${awesomicTrendFilesPath(STUB_INSTANCE_ID)}`, {
      headers,
    });
    expect(missing.status).toBe(404);
    expect(parseAwesomicCloudError(missing.status, await missing.json())?.error.code).toBe("NOT_FOUND");
  });
});
