import { afterEach, describe, expect, it } from "bun:test";
import * as v from "valibot";
import { buildFileVersionContentUrl, buildFileVersionsPath, FileVersionsResponseSchema } from "../file-versions";

describe("buildFileVersionsPath", () => {
  it("targets the file-scoped versions endpoint", () => {
    expect(buildFileVersionsPath("11111111-1111-4111-8111-111111111111")).toBe(
      "/files/11111111-1111-4111-8111-111111111111/versions",
    );
  });
});

describe("buildFileVersionContentUrl", () => {
  const originalWindow = globalThis.window;

  afterEach(() => {
    if (originalWindow === undefined) {
      Reflect.deleteProperty(globalThis, "window");
    } else {
      Object.defineProperty(globalThis, "window", { value: originalWindow, configurable: true, writable: true });
    }
  });

  it("builds an origin-qualified content URL", () => {
    Object.defineProperty(globalThis, "window", {
      value: { location: { origin: "http://localhost" } },
      configurable: true,
      writable: true,
    });
    expect(buildFileVersionContentUrl("abc", 3)).toBe("http://localhost/api/files/abc/versions/3/content");
  });
});

describe("FileVersionsResponseSchema", () => {
  it("accepts the camelCase response after API boundary conversion", () => {
    const parsed = v.safeParse(FileVersionsResponseSchema, {
      versions: [
        {
          versionNumber: 2,
          createdAt: "2026-06-09T00:00:00Z",
          sizeBytes: 29478,
          checksumSha256: "a",
          changeNote: "agent_write",
        },
        {
          versionNumber: 1,
          createdAt: "2026-05-27T00:00:00Z",
          sizeBytes: 66117,
          checksumSha256: null,
          changeNote: null,
        },
      ],
    });
    expect(parsed.success).toBe(true);
  });

  it("rejects a non-numeric version number", () => {
    const parsed = v.safeParse(FileVersionsResponseSchema, {
      versions: [
        {
          versionNumber: "2",
          createdAt: "2026-06-09T00:00:00Z",
          sizeBytes: 29478,
          checksumSha256: "a",
          changeNote: "agent_write",
        },
      ],
    });
    expect(parsed.success).toBe(false);
  });
});
