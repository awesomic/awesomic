import { describe, expect, test } from "bun:test";
import {
  buildPresentationUsageReport,
  buildPresentationUsageReportQuery,
  formatPresentationUsageReport,
  type PresentationUsageReportRow,
} from "../presentation-usage-report.ts";

const baseRow = {
  session_id: "11111111-1111-1111-1111-111111111111",
  provider: "codex",
  status: "completed",
  task_id: "task-1",
  task_title: "Investor pitch deck",
  created_at: "2026-05-28T18:00:00.000Z",
  updated_at: "2026-05-28T18:02:00.000Z",
  slide_count: "3",
  image_file_count: "1",
} satisfies Omit<
  PresentationUsageReportRow,
  | "usage_id"
  | "type"
  | "model"
  | "input_tokens"
  | "output_tokens"
  | "cache_creation_input_tokens"
  | "cache_read_input_tokens"
  | "cost_usd"
  | "cost_usd_source"
  | "recorded_at"
>;

describe("buildPresentationUsageReportQuery", () => {
  test("filters explicit session ids before broad presentation discovery", () => {
    const query = buildPresentationUsageReportQuery({
      sessionIds: ["11111111-1111-1111-1111-111111111111"],
      since: "2026-05-01",
      limit: 5,
    });

    expect(query.params).toEqual([["11111111-1111-1111-1111-111111111111"], "2026-05-01", 5]);
    expect(query.text).toContain("s.id = ANY($1::uuid[])");
    expect(query.text).toContain("s.created_at >= $2::timestamptz");
    expect(query.text).toContain("LIMIT $3");
  });

  test("discovers deck sessions by slide artifacts or deck-like task titles", () => {
    const query = buildPresentationUsageReportQuery({ limit: 200 });

    expect(query.params).toEqual([100]);
    expect(query.text).toContain("pf.name LIKE '%slides/slide-%/index.html'");
    expect(query.text.split("LIKE '%slides/slide-%/index.html'")).toHaveLength(3);
    expect(query.text).toContain("t.title ILIKE '%deck%'");
    expect(query.text).toContain("t.title ILIKE '%presentation%'");
  });
});

describe("buildPresentationUsageReport", () => {
  test("groups usage by session and separates token and imagegen costs", () => {
    const report = buildPresentationUsageReport([
      usageRow({
        usage_id: "usage-token",
        type: "token",
        model: "gpt-5-codex",
        input_tokens: "1000",
        output_tokens: "250",
        cache_creation_input_tokens: "0",
        cache_read_input_tokens: "500",
        cost_usd: "0.012345",
        cost_usd_source: "local_estimate",
      }),
      usageRow({
        usage_id: "usage-image",
        type: "image_gen",
        model: "openai-image",
        input_tokens: "0",
        output_tokens: "0",
        cache_creation_input_tokens: "0",
        cache_read_input_tokens: "0",
        cost_usd: "0.04",
        cost_usd_source: "local_estimate",
      }),
    ]);

    expect(report.totals).toMatchObject({
      sessions: 1,
      slides: 3,
      imageFiles: 1,
      imageGenCalls: 1,
      tokenCalls: 1,
      inputTokens: 1000,
      outputTokens: 250,
      cacheReadInputTokens: 500,
      costUsd: 0.052345,
      tokenCostUsd: 0.012345,
      imageGenCostUsd: 0.04,
    });
    expect(report.sessions[0]?.models.map((model) => model.model)).toEqual(["openai-image", "gpt-5-codex"]);
  });

  test("keeps sessions with no usage records visible", () => {
    const report = buildPresentationUsageReport([
      {
        ...baseRow,
        usage_id: null,
        type: null,
        model: null,
        input_tokens: null,
        output_tokens: null,
        cache_creation_input_tokens: null,
        cache_read_input_tokens: null,
        cost_usd: null,
        cost_usd_source: null,
        recorded_at: null,
      },
    ]);

    expect(report.totals.sessions).toBe(1);
    expect(report.sessions[0]?.totalCostUsd).toBe(0);
    expect(report.sessions[0]?.models).toEqual([]);
  });
});

describe("formatPresentationUsageReport", () => {
  test("renders session and model tables with cost and imagegen counts", () => {
    const report = buildPresentationUsageReport([
      usageRow({
        usage_id: "usage-token",
        type: "token",
        model: "claude-sonnet-4-6",
        input_tokens: "2000",
        output_tokens: "300",
        cache_creation_input_tokens: "100",
        cache_read_input_tokens: "600",
        cost_usd: "0.02",
        cost_usd_source: "sdk",
      }),
    ]);

    const markdown = formatPresentationUsageReport(report);

    expect(markdown).toContain("# Presentation Usage Report");
    expect(markdown).toContain("Imagegen calls: 0");
    expect(markdown).toContain(
      "| 11111111 | codex | completed | Investor pitch deck | 3 | 1 | 0 | 2,000 | 600 | 300 | $0.020000 |",
    );
    expect(markdown).toContain("| claude-sonnet-4-6 | token | sdk | 1 | 2,000 | 600 | 300 | $0.020000 |");
  });
});

function usageRow(
  fields: Pick<
    PresentationUsageReportRow,
    | "usage_id"
    | "type"
    | "model"
    | "input_tokens"
    | "output_tokens"
    | "cache_creation_input_tokens"
    | "cache_read_input_tokens"
    | "cost_usd"
    | "cost_usd_source"
  >,
): PresentationUsageReportRow {
  return {
    ...baseRow,
    ...fields,
    recorded_at: "2026-05-28T18:01:00.000Z",
  };
}
