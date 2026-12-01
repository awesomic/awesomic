import { afterEach, describe, expect, it, mock } from "bun:test";
import { ApiError } from "../client";
import { createProjectDesignMdFromUrl, isDesignMdConflict } from "../design-md";

(globalThis as unknown as { localStorage: Storage }).localStorage = {
  getItem: () => null,
  setItem: () => {},
  removeItem: () => {},
  clear: () => {},
  key: () => null,
  length: 0,
} as Storage;

const originalFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = originalFetch;
});

describe("isDesignMdConflict", () => {
  it("matches a 409 ApiError", () => {
    const err = new ApiError({ status: 409, body: { error: "conflict", current_version_id: "v42" } });
    expect(isDesignMdConflict(err)).toBe(true);
  });

  it("rejects other ApiErrors", () => {
    expect(isDesignMdConflict(new ApiError({ status: 400, body: null }))).toBe(false);
    expect(isDesignMdConflict(new ApiError({ status: 500, body: null }))).toBe(false);
  });

  it("rejects non-ApiError values", () => {
    expect(isDesignMdConflict(new Error("boom"))).toBe(false);
    expect(isDesignMdConflict(null)).toBe(false);
    expect(isDesignMdConflict(undefined)).toBe(false);
    expect(isDesignMdConflict("nope")).toBe(false);
  });
});

describe("createProjectDesignMdFromUrl", () => {
  it("posts the source URL to the from-url endpoint", async () => {
    let capturedUrl = "";
    let capturedBody: unknown;
    globalThis.fetch = mock((url: string, opts: RequestInit) => {
      capturedUrl = url;
      capturedBody = JSON.parse(opts.body as string);
      return Promise.resolve({
        ok: true,
        status: 201,
        json: () =>
          Promise.resolve({
            file: { id: "file-1" },
            version: { id: "version-1", version_number: 1 },
          }),
      } as unknown as Response);
    }) as unknown as typeof fetch;

    const result = await createProjectDesignMdFromUrl("project-1", "https://example.com");

    expect(capturedUrl).toContain("/projects/project-1/design-md/from-url");
    expect((capturedBody as Record<string, unknown>).url).toBe("https://example.com");
    expect(result.versionNumber).toBe(1);
  });
});
