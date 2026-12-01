import { describe, expect, mock, test } from "bun:test";
import { AMBIGUOUS_SITE_ASSETS_ERROR_CODE, MISSING_SITE_ASSETS_ERROR_CODE } from "@/api/lib/site-auto-publish.ts";
import {
  emitSitePublishAssetFailureEvents,
  SITE_PUBLISH_ASSET_FAILURE_EVENT,
  SITE_PUBLISH_ASSET_FAILURE_EVENT_LIMIT,
  SITE_PUBLISH_ASSET_FAILURE_OMITTED_EVENT,
} from "../site-publish-failure-observability.ts";

describe("site publish asset failure observability", () => {
  test("emits one classified warn event per unresolved asset without raw paths", () => {
    const warn = mock((_message: string, _extra?: Record<string, unknown>) => {});

    emitSitePublishAssetFailureEvents(
      { warn },
      {
        taskId: "task-1",
        sessionId: "session-1",
        missingAssets: ["assets/gone.svg"],
        ambiguousAssets: ["assets/shared.css"],
      },
    );

    expect(warn).toHaveBeenCalledTimes(2);
    expect(warn.mock.calls.map(([, fields]) => fields)).toEqual([
      {
        event: SITE_PUBLISH_ASSET_FAILURE_EVENT,
        task_id: "task-1",
        session_id: "session-1",
        asset_index: 0,
        asset_kind: "image",
        asset_has_spaces: false,
        asset_has_parentheses: false,
        asset_has_ellipsis: false,
        error_code: MISSING_SITE_ASSETS_ERROR_CODE,
        reason: "missing_generated_asset",
      },
      {
        event: SITE_PUBLISH_ASSET_FAILURE_EVENT,
        task_id: "task-1",
        session_id: "session-1",
        asset_index: 0,
        asset_kind: "stylesheet",
        asset_has_spaces: false,
        asset_has_parentheses: false,
        asset_has_ellipsis: false,
        error_code: AMBIGUOUS_SITE_ASSETS_ERROR_CODE,
        reason: "ambiguous_generated_asset",
      },
    ]);
    expect(JSON.stringify(warn.mock.calls)).not.toContain("Marcus Bell");
    expect(JSON.stringify(warn.mock.calls)).not.toContain("customer-site");
  });

  test("bounds per-publish events and reports how many assets were omitted", () => {
    const warn = mock((_message: string, _extra?: Record<string, unknown>) => {});
    const missingAssets = Array.from(
      { length: SITE_PUBLISH_ASSET_FAILURE_EVENT_LIMIT + 3 },
      (_, index) => `private-${index}.png`,
    );

    emitSitePublishAssetFailureEvents({ warn }, { taskId: "task-1", missingAssets });

    expect(warn).toHaveBeenCalledTimes(SITE_PUBLISH_ASSET_FAILURE_EVENT_LIMIT + 1);
    expect(warn.mock.calls.at(-1)).toEqual([
      "site publish unresolved asset events omitted",
      {
        event: SITE_PUBLISH_ASSET_FAILURE_OMITTED_EVENT,
        task_id: "task-1",
        session_id: null,
        omitted_asset_count: 3,
      },
    ]);
    expect(JSON.stringify(warn.mock.calls)).not.toContain("private-100.png");
  });

  test("does not emit free-form error text or an event for a non-asset failure", () => {
    const warn = mock((_message: string, _extra?: Record<string, unknown>) => {});

    emitSitePublishAssetFailureEvents(
      { warn },
      {
        taskId: "task-1",
        sessionId: null,
      },
    );

    expect(warn).not.toHaveBeenCalled();
  });
});
