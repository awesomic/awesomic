import { describe, expect, it } from "bun:test";
import {
  buildNewTaskPathForDraft,
  buildPostLoginDestination,
  normalizeNewTaskDraft,
  readReturnToPath,
} from "../new-task-draft";

describe("new task draft routing", () => {
  it("normalizes empty and whitespace-only drafts", () => {
    expect(normalizeNewTaskDraft(null)).toBeNull();
    expect(normalizeNewTaskDraft("   ")).toBeNull();
    expect(normalizeNewTaskDraft("  Landing page for a SaaS launch  ")).toBe("Landing page for a SaaS launch");
  });

  it("builds the post-auth /new path with the prompt encoded", () => {
    expect(buildNewTaskPathForDraft("Landing page + pricing")).toBe("/explore?prompt=Landing%20page%20%2B%20pricing");
    expect(buildNewTaskPathForDraft("")).toBe("/explore");
  });

  it("sends post-login users to the composer only when a draft is waiting, else the studio home", () => {
    // Funnel goal: a carried prompt lands the user on the composer with it.
    expect(buildPostLoginDestination("Launch page")).toBe("/explore?prompt=Launch%20page");
    // No draft → the studio home, not an empty paywall-gated composer.
    expect(buildPostLoginDestination("")).toBe("/");
    expect(buildPostLoginDestination("   ")).toBe("/");
    expect(buildPostLoginDestination(null)).toBe("/");
  });
});

describe("the return_to an expired session redirects with", () => {
  it("puts the user back on the exact page, query and hash included", () => {
    const params = new URLSearchParams({ return_to: "/board?filter=needs-you#top" });
    expect(buildPostLoginDestination(null, params)).toBe("/board?filter=needs-you#top");
    // A waiting draft does not win over an explicit "put me back here".
    expect(buildPostLoginDestination("Launch page", params)).toBe("/board?filter=needs-you#top");
  });

  it("outranks the docs funnel without losing it — the topic already lives in sessionStorage", () => {
    const params = new URLSearchParams({ return_to: "/projects/abc", ref: "docs", topic: "create-landing-page" });
    expect(buildPostLoginDestination(null, params)).toBe("/projects/abc");
    // With no return_to the docs path is unchanged.
    const docsOnly = new URLSearchParams({ ref: "docs", topic: "create-landing-page" });
    expect(buildPostLoginDestination(null, docsOnly)).toBe("/explore?ref=docs&topic=create-landing-page");
  });

  it("drops anything that is not a same-origin path instead of following it", () => {
    for (const unsafe of ["https://evil.example/board", "//evil.example", "/\\evil.example", "../board", "board"]) {
      expect(readReturnToPath(new URLSearchParams({ return_to: unsafe }))).toBeNull();
    }
    // And the destination falls back rather than emitting the unsafe value.
    expect(buildPostLoginDestination(null, new URLSearchParams({ return_to: "https://evil.example" }))).toBe("/");
  });

  it("reads nothing when there are no params at all", () => {
    expect(readReturnToPath()).toBeNull();
    expect(readReturnToPath(new URLSearchParams())).toBeNull();
  });
});
