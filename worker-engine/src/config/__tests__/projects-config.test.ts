import { afterEach, describe, expect, test } from "bun:test";
import { DEFAULT_MAX_UPLOAD_BYTES, loadProjectsConfig, resetProjectsConfigForTesting } from "../projects-config.ts";

const previousMaxUploadBytes = process.env.PROJECTS_MAX_UPLOAD_BYTES;
const PROJECTS_ENV = [
  "PROJECTS_STORAGE_DRIVER",
  "SPACES_ENDPOINT",
  "SPACES_BUCKET",
  "SPACES_REGION",
  "SPACES_KEY",
  "SPACES_SECRET",
] as const;
const previousProjectsEnv = Object.fromEntries(PROJECTS_ENV.map((key) => [key, process.env[key]])) as Record<
  (typeof PROJECTS_ENV)[number],
  string | undefined
>;

afterEach(() => {
  if (previousMaxUploadBytes === undefined) {
    delete process.env.PROJECTS_MAX_UPLOAD_BYTES;
  } else {
    process.env.PROJECTS_MAX_UPLOAD_BYTES = previousMaxUploadBytes;
  }
  for (const key of PROJECTS_ENV) {
    const value = previousProjectsEnv[key];
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  resetProjectsConfigForTesting();
});

describe("loadProjectsConfig", () => {
  test("defaults project uploads to 2 GiB", () => {
    delete process.env.PROJECTS_MAX_UPLOAD_BYTES;
    resetProjectsConfigForTesting();

    expect(DEFAULT_MAX_UPLOAD_BYTES).toBe(2 * 1024 * 1024 * 1024);
    expect(loadProjectsConfig().maxUploadBytes).toBe(DEFAULT_MAX_UPLOAD_BYTES);
  });

  test("honours PROJECTS_MAX_UPLOAD_BYTES override", () => {
    process.env.PROJECTS_MAX_UPLOAD_BYTES = "2048";
    resetProjectsConfigForTesting();

    expect(loadProjectsConfig().maxUploadBytes).toBe(2048);
  });

  test("fails fast when Spaces storage is selected without complete config", () => {
    process.env.PROJECTS_STORAGE_DRIVER = "spaces";
    process.env.SPACES_ENDPOINT = "https://nyc3.spaces.example.test";
    process.env.SPACES_BUCKET = "studio-project-files";
    process.env.SPACES_REGION = "nyc3";
    process.env.SPACES_KEY = "spaces-access-key";
    delete process.env.SPACES_SECRET;
    resetProjectsConfigForTesting();

    expect(() => loadProjectsConfig()).toThrow(/PROJECTS_STORAGE_DRIVER=spaces requires SPACES_SECRET/);
  });

  test("loads Spaces config and redacts keys when JSON logged", () => {
    process.env.PROJECTS_STORAGE_DRIVER = "spaces";
    process.env.SPACES_ENDPOINT = "https://nyc3.spaces.example.test";
    process.env.SPACES_BUCKET = "studio-project-files";
    process.env.SPACES_REGION = "nyc3";
    process.env.SPACES_KEY = "spaces-access-key";
    process.env.SPACES_SECRET = "spaces-secret-key";
    resetProjectsConfigForTesting();

    const cfg = loadProjectsConfig();

    expect(cfg.storageDriver).toBe("spaces");
    expect(cfg.spaces?.accessKeyId).toBe("spaces-access-key");
    expect(cfg.spaces?.secretAccessKey).toBe("spaces-secret-key");
    const serialized = JSON.stringify(cfg);
    expect(serialized).toContain("[redacted]");
    expect(serialized).not.toContain("spaces-access-key");
    expect(serialized).not.toContain("spaces-secret-key");
  });
});
