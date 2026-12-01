import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type Redis from "ioredis";
import { admissionDirectProviders } from "../admission-config.ts";

const KEYS = [
  "PUBLIC_APP_URL",
  "GOOGLE_OAUTH_CLIENT_ID",
  "GOOGLE_OAUTH_CLIENT_SECRET",
  "LINKEDIN_OAUTH_CLIENT_ID",
  "LINKEDIN_OAUTH_CLIENT_SECRET",
  "FACEBOOK_OAUTH_CLIENT_ID",
  "FACEBOOK_OAUTH_CLIENT_SECRET",
] as const;
const saved: Record<string, string | undefined> = {};
const redis = {} as Redis;

beforeEach(() => {
  for (const key of KEYS) {
    saved[key] = process.env[key];
    delete process.env[key];
  }
  process.env.PUBLIC_APP_URL = "https://studio.test";
});

afterEach(() => {
  for (const key of KEYS) {
    if (saved[key] === undefined) delete process.env[key];
    else process.env[key] = saved[key];
  }
});

describe("admission direct providers", () => {
  test("lists exactly the fully configured direct providers", () => {
    process.env.GOOGLE_OAUTH_CLIENT_ID = "google-id";
    process.env.GOOGLE_OAUTH_CLIENT_SECRET = "google-secret"; // gitleaks:allow — fixture
    process.env.LINKEDIN_OAUTH_CLIENT_ID = "incomplete";
    const providers = admissionDirectProviders("public", redis);
    expect(providers).toEqual(["google"]);
    expect(JSON.stringify(providers)).not.toContain("google-secret");
  });

  test("returns no providers without Redis or app origin", () => {
    process.env.GOOGLE_OAUTH_CLIENT_ID = "google-id";
    process.env.GOOGLE_OAUTH_CLIENT_SECRET = "google-secret"; // gitleaks:allow — fixture
    expect(admissionDirectProviders("public")).toEqual([]);
    delete process.env.PUBLIC_APP_URL;
    expect(admissionDirectProviders("public", redis)).toEqual([]);
  });

  test("invite-only admission never offers direct providers", () => {
    process.env.GOOGLE_OAUTH_CLIENT_ID = "google-id";
    process.env.GOOGLE_OAUTH_CLIENT_SECRET = "google-secret"; // gitleaks:allow — fixture
    expect(admissionDirectProviders("invite-only", redis)).toEqual([]);
  });
});
