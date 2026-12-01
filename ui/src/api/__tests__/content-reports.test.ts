import { afterAll, afterEach, describe, expect, mock, test } from "bun:test";
import { installStoragePolyfills } from "../../test-utils/storage-polyfill";

installStoragePolyfills();

const { contentReportReasonLabel, contentReportTargetHref, submitContentReport } = await import(
  `../content-reports.ts?fresh=${Date.now()}`
);

const captured: Array<{ url: string; method: string; body: unknown }> = [];
let responseBody: unknown = { id: "r1", status: "open" };
const originalFetch = globalThis.fetch;
globalThis.fetch = mock(async (input: RequestInfo | URL, init?: RequestInit) => {
  captured.push({ url: String(input), method: init?.method ?? "GET", body: JSON.parse(String(init?.body)) });
  return new Response(JSON.stringify(responseBody), { headers: { "Content-Type": "application/json" } });
}) as unknown as typeof fetch;

afterEach(() => {
  captured.length = 0;
  responseBody = { id: "r1", status: "open" };
});

afterAll(() => {
  globalThis.fetch = originalFetch;
});

describe("content reports API", () => {
  test("posts snake_case fields and drops an empty note", async () => {
    await submitContentReport({ target: { type: "user_profile", id: "u1" }, reason: "spam", note: "   " });
    await submitContentReport({
      target: { type: "agent_preview", id: "s1", path: "deck/index.html" },
      reason: "other",
      note: " looks fake ",
    });
    expect(captured.map(({ method, body }) => ({ method, body }))).toEqual([
      { method: "POST", body: { target_type: "user_profile", target_id: "u1", reason: "spam" } },
      {
        method: "POST",
        body: {
          target_type: "agent_preview",
          target_id: "s1",
          target_path: "deck/index.html",
          reason: "other",
          note: "looks fake",
        },
      },
    ]);
    expect(captured[0]?.url).toEndWith("/content-reports");
  });

  test("links each target type to the page the team reviews", () => {
    const none = { targetPath: null, targetTaskId: null };
    expect(contentReportTargetHref({ ...none, targetType: "gallery_item", targetId: "g1" })).toBe("/trends/g1");
    expect(contentReportTargetHref({ ...none, targetType: "user_profile", targetId: "u1" })).toBe("/u/u1");
    expect(
      contentReportTargetHref({ ...none, targetType: "agent_preview", targetId: "s1", targetPath: "a b.html" }),
    ).toBe("/share/agent/s1/preview?file=a%20b.html");
    // A reported AI reply opens its chat; a deleted chat has no link.
    expect(contentReportTargetHref({ ...none, targetType: "agent_message", targetId: "m1", targetTaskId: "t1" })).toBe(
      "/tasks/t1",
    );
    expect(contentReportTargetHref({ ...none, targetType: "agent_message", targetId: "m1" })).toBeNull();
    expect(contentReportReasonLabel("copyright")).toBe("Copyright or impersonation");
  });
});
