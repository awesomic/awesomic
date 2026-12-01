import { describe, expect, it } from "bun:test";
import { modeForPathname } from "../project-view-mode";

describe("modeForPathname", () => {
  it("defaults to chats at the project base path", () => {
    expect(modeForPathname("/projects/abc")).toBe("chats");
  });

  it("resolves explicit /chats", () => {
    expect(modeForPathname("/projects/abc/chats")).toBe("chats");
  });

  it("resolves /files", () => {
    expect(modeForPathname("/projects/abc/files")).toBe("files");
  });

  it("resolves /server", () => {
    expect(modeForPathname("/projects/abc/server")).toBe("server");
  });

  it("resolves /settings", () => {
    expect(modeForPathname("/projects/abc/settings")).toBe("settings");
  });

  it("resolves /skills", () => {
    expect(modeForPathname("/projects/abc/skills")).toBe("skills");
  });
});
