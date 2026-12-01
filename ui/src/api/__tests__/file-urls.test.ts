/**
 * Project-file URLs land in `<a href download>`, `<img src>`, `<video src>` and
 * `<iframe src>`, where a user can copy them or open them in a new tab and a
 * page served from them can read its own URL. They therefore never carry the
 * session token that sits in `localStorage`; the browser authenticates those
 * requests with the httpOnly session cookie.
 */

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { buildDownloadUrl, buildFigmaFramePreviewUrl, buildStreamUrl } from "../files";

const TOKEN_KEY = "somic_auth_token";

class MemoryStorage {
  private store = new Map<string, string>();
  getItem(key: string): string | null {
    return this.store.get(key) ?? null;
  }
  setItem(key: string, value: string): void {
    this.store.set(key, value);
  }
  removeItem(key: string): void {
    this.store.delete(key);
  }
  clear(): void {
    this.store.clear();
  }
}

beforeEach(() => {
  const storage = new MemoryStorage();
  storage.setItem(TOKEN_KEY, "tok-abc");
  Object.defineProperty(globalThis, "window", { value: { localStorage: storage }, configurable: true });
  Object.defineProperty(globalThis, "localStorage", { value: storage, configurable: true });
});

afterEach(() => {
  // @ts-expect-error happy-dom-free reset
  delete globalThis.window;
  // @ts-expect-error
  delete globalThis.localStorage;
});

describe("project file URLs never carry the session token", () => {
  it("buildDownloadUrl", () => {
    expect(buildDownloadUrl("file-1")).toBe("/api/files/file-1/download");
  });

  it("buildStreamUrl", () => {
    expect(buildStreamUrl("file-9")).toBe("/api/files/file-9/stream");
  });

  it("buildFigmaFramePreviewUrl", () => {
    expect(buildFigmaFramePreviewUrl("project-1", "file-2", "1-2")).toBe(
      "/api/projects/project-1/figma-files/file-2/frames/1-2/preview",
    );
  });
});
