import { useMemo } from "react";
import { Bar, BarChart, ResponsiveContainer, Tooltip, XAxis, YAxis } from "recharts";
import type { TeamUsageDaily } from "@/api/usage";
import { useAppDirectoryRevision } from "@/hooks/use-app-identities";
import { buildModelSpendSeries, type ModelSeries, type ModelSpendRow } from "@/lib/usage-charts";

const fmtUsd = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD", minimumFractionDigits: 2 });
// chart-5 is dropped: in the light theme it is too close to chart-4 to tell two models apart.
const SERIES_COLORS = ["var(--chart-1)", "var(--chart-2)", "var(--chart-3)", "var(--chart-4)"];
const OTHER_COLOR = "var(--muted-foreground)";

function seriesColor(series: ModelSeries, index: number): string {
  return series.key === "other" ? OTHER_COLOR : (SERIES_COLORS[index] ?? OTHER_COLOR);
}

/** Daily cost stacked by model — one bar per day, one colour per top model. */
export function UsageModelSpendChart({ data }: { data: TeamUsageDaily[] }) {
  const appDirectoryRevision = useAppDirectoryRevision();
  // biome-ignore lint/correctness/useExhaustiveDependencies: appDirectoryRevision keys the shared app directory the derivation reads
  const { series, rows } = useMemo(
    () => buildModelSpendSeries(data, SERIES_COLORS.length),
    [data, appDirectoryRevision],
  );

  return (
    <div className="space-y-4">
      <ResponsiveContainer width="100%" height={288}>
        <BarChart data={rows} maxBarSize={40} margin={{ top: 8, right: 8, bottom: 0, left: 0 }}>
          <XAxis
            dataKey="date"
            tick={{ fill: "var(--muted-foreground)", fontSize: 11 }}
            tickFormatter={(value: string) => value.slice(5)}
            axisLine={false}
            tickLine={false}
          />
          <YAxis
            tick={{ fill: "var(--muted-foreground)", fontSize: 11 }}
            tickFormatter={(value: number) => `$${value.toFixed(0)}`}
            axisLine={false}
            tickLine={false}
            width={48}
          />
          <Tooltip cursor={{ fill: "var(--muted)", opacity: 0.4 }} content={<ModelTooltip series={series} />} />
          {series.map((s, index) => (
            <Bar
              key={s.key}
              dataKey={s.key}
              stackId="models"
              fill={seriesColor(s, index)}
              radius={index === series.length - 1 ? [4, 4, 0, 0] : [0, 0, 0, 0]}
              name={s.label}
            />
          ))}
        </BarChart>
      </ResponsiveContainer>
      <div className="flex flex-wrap gap-x-4 gap-y-2 text-xs text-muted-foreground">
        {series.map((s, index) => (
          <LegendSwatch key={s.key} color={seriesColor(s, index)} label={s.label} />
        ))}
      </div>
    </div>
  );
}

function ModelTooltip({
  series,
  active,
  payload,
}: {
  series: ModelSeries[];
  active?: boolean;
  payload?: Array<{ payload?: ModelSpendRow }>;
}) {
  if (!active || !payload?.length) return null;
  const row = payload[0]?.payload;
  if (!row) return null;
  const visible = series.filter((s) => Number(row[s.key]) > 0);
  return (
    <div className="w-60 rounded-lg border border-border bg-card px-3 py-2 text-xs shadow-md">
      <p className="mb-1 font-medium text-foreground">{row.date}</p>
      {visible.length === 0 ? (
        <p className="text-muted-foreground">No model spend</p>
      ) : (
        visible.map((s) => (
          <div key={s.key} className="flex items-center justify-between gap-3 text-muted-foreground">
            <span className="truncate">{s.label}</span>
            <span className="shrink-0 tabular-nums">{fmtUsd.format(Number(row[s.key]))}</span>
          </div>
        ))
      )}
    </div>
  );
}

/** A chart legend entry: a colour swatch (or a line, for a line series) and its label. */
export function LegendSwatch({ color, label, line = false }: { color: string; label: string; line?: boolean }) {
  return (
    <span className="flex min-w-0 items-center gap-1.5">
      <span
        className={line ? "h-0.5 w-3 shrink-0 rounded-full" : "size-2.5 shrink-0 rounded-sm"}
        style={{ background: color }}
      />
      <span className="truncate">{label}</span>
    </span>
  );
}
