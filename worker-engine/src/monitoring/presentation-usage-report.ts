import type { CostUsdSource, UsageType } from "./usage-store.ts";

export interface PresentationUsageReportFilters {
  sessionIds?: readonly string[];
  since?: string;
  limit?: number;
}

export interface PresentationUsageReportQuery {
  text: string;
  params: unknown[];
}

export interface PresentationUsageReportRow {
  session_id: string;
  provider: string;
  status: string;
  task_id: string | null;
  task_title: string | null;
  created_at: string;
  updated_at: string;
  slide_count: string | number | null;
  image_file_count: string | number | null;
  usage_id: string | null;
  type: UsageType | null;
  model: string | null;
  input_tokens: string | number | null;
  output_tokens: string | number | null;
  cache_creation_input_tokens: string | number | null;
  cache_read_input_tokens: string | number | null;
  cost_usd: string | number | null;
  cost_usd_source: CostUsdSource | null;
  recorded_at: string | null;
}

export interface PresentationUsageModelSummary {
  model: string;
  type: UsageType;
  costUsdSource: CostUsdSource;
  calls: number;
  inputTokens: number;
  outputTokens: number;
  cacheCreationInputTokens: number;
  cacheReadInputTokens: number;
  costUsd: number;
}

export interface PresentationUsageSessionSummary {
  sessionId: string;
  provider: string;
  status: string;
  taskId: string | null;
  taskTitle: string | null;
  createdAt: string;
  updatedAt: string;
  slideCount: number;
  imageFileCount: number;
  imageGenCalls: number;
  tokenCalls: number;
  totalInputTokens: number;
  totalOutputTokens: number;
  totalCacheCreationInputTokens: number;
  totalCacheReadInputTokens: number;
  totalCostUsd: number;
  tokenCostUsd: number;
  imageGenCostUsd: number;
  videoGenCostUsd: number;
  models: PresentationUsageModelSummary[];
}

export interface PresentationUsageReport {
  sessions: PresentationUsageSessionSummary[];
  totals: {
    sessions: number;
    slides: number;
    imageFiles: number;
    imageGenCalls: number;
    tokenCalls: number;
    inputTokens: number;
    outputTokens: number;
    cacheCreationInputTokens: number;
    cacheReadInputTokens: number;
    costUsd: number;
    tokenCostUsd: number;
    imageGenCostUsd: number;
    videoGenCostUsd: number;
  };
}

export function buildPresentationUsageReportQuery(
  filters: PresentationUsageReportFilters = {},
): PresentationUsageReportQuery {
  const params: unknown[] = [];
  const conditions: string[] = [];

  if (filters.sessionIds && filters.sessionIds.length > 0) {
    params.push([...filters.sessionIds]);
    conditions.push(`s.id = ANY($${params.length}::uuid[])`);
  } else {
    conditions.push(`(
      EXISTS (
        SELECT 1
          FROM project_files pf
         WHERE pf.deleted_at IS NULL
           AND pf.metadata->>'session_id' = s.id::text
           AND pf.name LIKE '%slides/slide-%/index.html'
      )
      OR t.title ILIKE '%deck%'
      OR t.title ILIKE '%presentation%'
      OR t.title ILIKE '%slide%'
    )`);
  }

  if (filters.since) {
    params.push(filters.since);
    conditions.push(`s.created_at >= $${params.length}::timestamptz`);
  }

  const limit = clampLimit(filters.limit);
  params.push(limit);
  const limitParam = `$${params.length}`;

  return {
    params,
    text: `WITH selected_sessions AS (
  SELECT s.id
    FROM agent_sessions s
    LEFT JOIN tasks t ON t.id = s.task_id
   WHERE ${conditions.join("\n     AND ")}
   ORDER BY s.created_at DESC
   LIMIT ${limitParam}
),
artifact_counts AS (
  SELECT (pf.metadata->>'session_id') AS session_id,
         COUNT(*) FILTER (WHERE pf.name LIKE '%slides/slide-%/index.html') AS slide_count,
         COUNT(*) FILTER (WHERE pf.name LIKE 'images/%') AS image_file_count
    FROM project_files pf
    JOIN selected_sessions ss ON ss.id::text = pf.metadata->>'session_id'
   WHERE pf.deleted_at IS NULL
   GROUP BY pf.metadata->>'session_id'
)
SELECT s.id::text AS session_id,
       s.provider,
       s.status,
       s.task_id::text AS task_id,
       t.title AS task_title,
       s.created_at::text AS created_at,
       s.updated_at::text AS updated_at,
       COALESCE(ac.slide_count, 0) AS slide_count,
       COALESCE(ac.image_file_count, 0) AS image_file_count,
       ur.id::text AS usage_id,
       ur.type,
       ur.model,
       ur.input_tokens,
       ur.output_tokens,
       ur.cache_creation_input_tokens,
       ur.cache_read_input_tokens,
       ur.cost_usd,
       ur.cost_usd_source,
       ur.recorded_at::text AS recorded_at
  FROM selected_sessions ss
  JOIN agent_sessions s ON s.id = ss.id
  LEFT JOIN tasks t ON t.id = s.task_id
  LEFT JOIN artifact_counts ac ON ac.session_id = s.id::text
  LEFT JOIN usage_records ur ON ur.session_id = s.id
 ORDER BY s.created_at DESC, ur.recorded_at ASC NULLS LAST`,
  };
}

export function buildPresentationUsageReport(rows: readonly PresentationUsageReportRow[]): PresentationUsageReport {
  const sessions = new Map<string, PresentationUsageSessionAccumulator>();

  for (const row of rows) {
    let session = sessions.get(row.session_id);
    if (!session) {
      session = {
        sessionId: row.session_id,
        provider: row.provider,
        status: row.status,
        taskId: row.task_id,
        taskTitle: row.task_title,
        createdAt: row.created_at,
        updatedAt: row.updated_at,
        slideCount: toInt(row.slide_count),
        imageFileCount: toInt(row.image_file_count),
        imageGenCalls: 0,
        tokenCalls: 0,
        totalInputTokens: 0,
        totalOutputTokens: 0,
        totalCacheCreationInputTokens: 0,
        totalCacheReadInputTokens: 0,
        totalCostUsd: 0,
        tokenCostUsd: 0,
        imageGenCostUsd: 0,
        videoGenCostUsd: 0,
        models: new Map(),
      };
      sessions.set(row.session_id, session);
    }

    if (!row.usage_id || !row.type || !row.model || !row.cost_usd_source) continue;

    const inputTokens = toInt(row.input_tokens);
    const outputTokens = toInt(row.output_tokens);
    const cacheCreationInputTokens = toInt(row.cache_creation_input_tokens);
    const cacheReadInputTokens = toInt(row.cache_read_input_tokens);
    const costUsd = toNumber(row.cost_usd);

    session.totalInputTokens += inputTokens;
    session.totalOutputTokens += outputTokens;
    session.totalCacheCreationInputTokens += cacheCreationInputTokens;
    session.totalCacheReadInputTokens += cacheReadInputTokens;
    session.totalCostUsd += costUsd;

    if (row.type === "token") {
      session.tokenCalls++;
      session.tokenCostUsd += costUsd;
    } else if (row.type === "image_gen") {
      session.imageGenCalls++;
      session.imageGenCostUsd += costUsd;
    } else if (row.type === "video_gen") {
      session.videoGenCostUsd += costUsd;
    }

    const modelKey = `${row.model}\u0000${row.type}\u0000${row.cost_usd_source}`;
    const model = session.models.get(modelKey) ?? {
      model: row.model,
      type: row.type,
      costUsdSource: row.cost_usd_source,
      calls: 0,
      inputTokens: 0,
      outputTokens: 0,
      cacheCreationInputTokens: 0,
      cacheReadInputTokens: 0,
      costUsd: 0,
    };
    model.calls++;
    model.inputTokens += inputTokens;
    model.outputTokens += outputTokens;
    model.cacheCreationInputTokens += cacheCreationInputTokens;
    model.cacheReadInputTokens += cacheReadInputTokens;
    model.costUsd += costUsd;
    session.models.set(modelKey, model);
  }

  const reportSessions = [...sessions.values()].map((session) => ({
    ...session,
    totalCostUsd: roundUsd(session.totalCostUsd),
    tokenCostUsd: roundUsd(session.tokenCostUsd),
    imageGenCostUsd: roundUsd(session.imageGenCostUsd),
    videoGenCostUsd: roundUsd(session.videoGenCostUsd),
    models: [...session.models.values()]
      .map((model) => ({ ...model, costUsd: roundUsd(model.costUsd) }))
      .sort((a, b) => b.costUsd - a.costUsd),
  }));

  const totals = reportSessions.reduce(
    (acc, session) => {
      acc.sessions++;
      acc.slides += session.slideCount;
      acc.imageFiles += session.imageFileCount;
      acc.imageGenCalls += session.imageGenCalls;
      acc.tokenCalls += session.tokenCalls;
      acc.inputTokens += session.totalInputTokens;
      acc.outputTokens += session.totalOutputTokens;
      acc.cacheCreationInputTokens += session.totalCacheCreationInputTokens;
      acc.cacheReadInputTokens += session.totalCacheReadInputTokens;
      acc.costUsd += session.totalCostUsd;
      acc.tokenCostUsd += session.tokenCostUsd;
      acc.imageGenCostUsd += session.imageGenCostUsd;
      acc.videoGenCostUsd += session.videoGenCostUsd;
      return acc;
    },
    {
      sessions: 0,
      slides: 0,
      imageFiles: 0,
      imageGenCalls: 0,
      tokenCalls: 0,
      inputTokens: 0,
      outputTokens: 0,
      cacheCreationInputTokens: 0,
      cacheReadInputTokens: 0,
      costUsd: 0,
      tokenCostUsd: 0,
      imageGenCostUsd: 0,
      videoGenCostUsd: 0,
    },
  );

  return {
    sessions: reportSessions,
    totals: {
      ...totals,
      costUsd: roundUsd(totals.costUsd),
      tokenCostUsd: roundUsd(totals.tokenCostUsd),
      imageGenCostUsd: roundUsd(totals.imageGenCostUsd),
      videoGenCostUsd: roundUsd(totals.videoGenCostUsd),
    },
  };
}

export function formatPresentationUsageReport(report: PresentationUsageReport): string {
  const lines = [
    "# Presentation Usage Report",
    "",
    `Sessions: ${report.totals.sessions}`,
    `Slides: ${report.totals.slides}`,
    `Token calls: ${report.totals.tokenCalls}`,
    `Imagegen calls: ${report.totals.imageGenCalls}`,
    `Cost: ${formatUsd(report.totals.costUsd)} (tokens ${formatUsd(report.totals.tokenCostUsd)}, images ${formatUsd(report.totals.imageGenCostUsd)})`,
    "",
  ];

  if (report.sessions.length === 0) {
    lines.push("No presentation sessions matched the filters.");
    return lines.join("\n");
  }

  lines.push(
    "| Session | Provider | Status | Task | Slides | Image files | Imagegen | Input | Cache read | Output | Cost |",
    "| --- | --- | --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |",
  );

  for (const session of report.sessions) {
    lines.push(
      `| ${shortId(session.sessionId)} | ${session.provider} | ${session.status} | ${escapeCell(session.taskTitle ?? session.taskId ?? "")} | ${session.slideCount} | ${session.imageFileCount} | ${session.imageGenCalls} | ${formatInt(session.totalInputTokens)} | ${formatInt(session.totalCacheReadInputTokens)} | ${formatInt(session.totalOutputTokens)} | ${formatUsd(session.totalCostUsd)} |`,
    );
  }

  lines.push("", "## Models", "");
  for (const session of report.sessions) {
    lines.push(`### ${shortId(session.sessionId)} ${session.provider}`);
    if (session.models.length === 0) {
      lines.push("", "No usage records for this session.", "");
      continue;
    }
    lines.push(
      "",
      "| Model | Type | Source | Calls | Input | Cache read | Output | Cost |",
      "| --- | --- | --- | ---: | ---: | ---: | ---: | ---: |",
    );
    for (const model of session.models) {
      lines.push(
        `| ${model.model} | ${model.type} | ${model.costUsdSource} | ${model.calls} | ${formatInt(model.inputTokens)} | ${formatInt(model.cacheReadInputTokens)} | ${formatInt(model.outputTokens)} | ${formatUsd(model.costUsd)} |`,
      );
    }
    lines.push("");
  }

  return lines.join("\n").trimEnd();
}

interface PresentationUsageSessionAccumulator extends Omit<PresentationUsageSessionSummary, "models"> {
  models: Map<string, PresentationUsageModelSummary>;
}

function clampLimit(raw: number | undefined): number {
  if (!Number.isFinite(raw ?? 0) || raw === undefined) return 20;
  return Math.max(1, Math.min(100, Math.floor(raw)));
}

function toInt(value: string | number | null | undefined): number {
  if (typeof value === "number") return Number.isFinite(value) ? value : 0;
  if (!value) return 0;
  const parsed = Number.parseInt(value, 10);
  return Number.isFinite(parsed) ? parsed : 0;
}

function toNumber(value: string | number | null | undefined): number {
  if (typeof value === "number") return Number.isFinite(value) ? value : 0;
  if (!value) return 0;
  const parsed = Number.parseFloat(value);
  return Number.isFinite(parsed) ? parsed : 0;
}

function roundUsd(value: number): number {
  return Math.round(value * 1_000_000) / 1_000_000;
}

function formatUsd(value: number): string {
  return `$${value.toFixed(6)}`;
}

function formatInt(value: number): string {
  return Math.round(value).toLocaleString("en-US");
}

function shortId(id: string): string {
  return id.length <= 8 ? id : id.slice(0, 8);
}

function escapeCell(value: string): string {
  return value.replaceAll("|", "\\|").replaceAll("\n", " ");
}
