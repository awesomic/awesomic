import { describe, expect, test } from "bun:test";
import { resolveChatProjectCrumb } from "../chat-project-crumb";

const brand = { name: "Brand refresh", kind: "standard" as const };
const base = { taskMetadataResolved: true, projectId: "p1", project: null, lookupSettled: false };

describe("resolveChatProjectCrumb", () => {
  test("waits while the chat's own metadata is unknown", () => {
    expect(resolveChatProjectCrumb({ ...base, taskMetadataResolved: false, projectId: null })).toEqual({
      kind: "loading",
    });
  });

  test("a chat outside any project has no project slot", () => {
    expect(resolveChatProjectCrumb({ ...base, projectId: null })).toEqual({ kind: "none" });
  });

  test("a found project shows its name, the inbox as Default project", () => {
    expect(resolveChatProjectCrumb({ ...base, project: brand })).toEqual({
      kind: "project",
      id: "p1",
      name: "Brand refresh",
    });
    expect(resolveChatProjectCrumb({ ...base, project: { name: "Inbox", kind: "inbox" as const } })).toEqual({
      kind: "project",
      id: "p1",
      name: "Default project",
    });
  });

  test("a settled lookup with no project reads Project unavailable", () => {
    expect(resolveChatProjectCrumb({ ...base, lookupSettled: true })).toEqual({ kind: "unavailable" });
  });

  test("an unsettled lookup keeps the placeholder", () => {
    expect(resolveChatProjectCrumb(base)).toEqual({ kind: "loading" });
  });
});
