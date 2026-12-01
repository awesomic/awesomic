import { describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import * as v from "valibot";
import { TeamUsageResponseSchema } from "../../../api/usage";
import { UsageTokenSources } from "../UsageTokenSources";

describe("UsageTokenSources", () => {
  test("shows zero tokens for both sources when the worker predates the per-source counters", () => {
    const parsed = v.parse(TeamUsageResponseSchema, {
      team: null,
      period: { from: null, to: null, resetAt: null },
      budget: null,
      me: null,
      totals: {
        totalRecords: 1,
        runCount: 1,
        totalSpendUsd: 3,
        tokenSpendUsd: 3,
        imageGenSpendUsd: 0,
        videoGenSpendUsd: 0,
        connectorUsageSpendUsd: 0,
        otherSpendUsd: 0,
        imageGenCount: 0,
        videoGenCount: 0,
      },
      byModel: [],
      daily: [],
      taskSourcesDaily: [],
      users: null,
    });
    const totals = parsed.totals;
    if (!totals) throw new Error("expected totals");

    const html = renderToStaticMarkup(
      <UsageTokenSources studio={totals.studioTokens} subscription={totals.subscriptionTokens} />,
    );

    expect(html).toContain("Studio tokens");
    expect(html).toContain("Personal connection tokens");
    expect(html.match(/<dd[^>]*>0<\/dd>/g)).toHaveLength(8);
  });
});
