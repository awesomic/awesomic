import { BarChart3, Blocks, CircleEllipsis, Cpu, ImageIcon, RotateCcw, Users, Video, Wallet } from "lucide-react";
import type { ReactNode } from "react";
import { useCallback, useEffect, useMemo, useState } from "react";
import { Bar, BarChart, ResponsiveContainer, Tooltip, XAxis, YAxis } from "recharts";
import {
  fetchTeamUsage,
  type TeamUsageDaily,
  type TeamUsageModel,
  type TeamUsagePerson,
  type TeamUsageResponse,
} from "@/api/usage";
import { AppLogo } from "@/components/apps/AppLogo";
import { UsageBudgetPanel } from "@/components/billing/UsageBudgetPanel";
import { SettingsBackButton } from "@/components/settings/SettingsBackButton";
import { UsageMiniStat } from "@/components/settings/UsageMiniStat";
import { UsageModelSpendChart } from "@/components/settings/UsageModelSpendChart";
import { UsageTaskSourceCard } from "@/components/settings/UsageTaskSourceCard";
import { UsageTokenSources } from "@/components/settings/UsageTokenSources";
import {
  Badge,
  Button,
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
  cn,
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
  ToggleGroup,
  ToggleGroupItem,
  useIsMobile,
} from "@/components/ui";
import { useAppIdentities } from "@/hooks/use-app-identities";
import { formatSpendUsd } from "@/lib/billing/spend-format";
import { resolveApp } from "@/lib/connected-app-tools";
import { HOSTING_COPY } from "@/lib/credits-name";
import { displayEmail, personLabel } from "@/lib/display-email";
import { TABLET_TOUCH_BUTTON } from "@/lib/tablet-touch";
import { formatUsageModel, usageModelAppToolkit } from "@/lib/usage-charts";
import { useAuthStore } from "@/stores/auth-store";
import { computePresetRange, PRESET_LABELS, type PresetKey, toDateStr } from "@/utils/date-range";

const fmtInt = new Intl.NumberFormat("en-US");

type SpendBreakdown = "type" | "model";

type UsagePreset = Extract<PresetKey, "7d" | "30d" | "this_month" | "last_month">;

const USAGE_PRESETS: UsagePreset[] = ["this_month", "30d", "7d", "last_month"];

function defaultRange() {
  return computePresetRange("this_month");
}

export function UsageSettingsPage() {
  const user = useAuthStore((s) => s.user);
  const [usage, setUsage] = useState<TeamUsageResponse | null>(null);
  const [range, setRange] = useState(defaultRange);
  const [activePreset, setActivePreset] = useState<UsagePreset | null>("this_month");
  const [selectedUserId, setSelectedUserId] = useState<string | null>(null);
  const [spendBreakdown, setSpendBreakdown] = useState<SpendBreakdown>("type");
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const isMobile = useIsMobile();

  const loadUsage = useCallback(
    async (nextRange = range) => {
      setLoading(true);
      setError(null);
      try {
        const data = await fetchTeamUsage(nextRange);
        setUsage(data);
        if (!selectedUserId && data.me) setSelectedUserId(data.me.userId);
      } catch (err) {
        setError(err instanceof Error ? err.message : "Failed to load usage");
      } finally {
        setLoading(false);
      }
    },
    [range, selectedUserId],
  );

  useEffect(() => {
    void loadUsage();
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  const chartData = useMemo(
    () => fillDailyGaps(usage?.daily ?? [], range.from, range.to),
    [range.from, range.to, usage],
  );
  // App usage rows read the app's own name ("Hacker News · get top stories"), looked up once.
  const usageAppToolkits = useMemo(
    () =>
      [
        ...(usage?.byModel ?? []).map((row) => row.model),
        ...(usage?.daily ?? []).flatMap((day) => day.models.map((row) => row.model)),
        ...[usage?.me, ...(usage?.users ?? [])].map((row) => row?.topModel ?? ""),
      ].flatMap((model) => usageModelAppToolkit(model) ?? []),
    [usage],
  );
  useAppIdentities(usageAppToolkits);
  const ownerView = Boolean(usage?.users && (user?.teamRole === "owner" || user?.role === "admin"));
  const selectedUser = useMemo(
    () => usage?.users?.find((row) => row.userId === selectedUserId) ?? usage?.me ?? null,
    [selectedUserId, usage],
  );

  function handleDateChange(field: "from" | "to", value: string) {
    setRange((prev) => ({ ...prev, [field]: value }));
    setActivePreset(null);
  }

  function handlePreset(preset: UsagePreset) {
    const next = computePresetRange(preset);
    setRange(next);
    setActivePreset(preset);
    void loadUsage(next);
  }

  if (loading && !usage) {
    return (
      <main className="style-mira h-app-screen overflow-y-auto bg-background pl-[max(1.5rem,var(--app-inset-left))] pr-[max(1.5rem,var(--app-inset-right))] pt-[max(1rem,var(--app-inset-top))] pb-[max(1rem,var(--app-inset-bottom))] sm:pl-[max(2.5rem,var(--app-inset-left))] sm:pr-[max(2.5rem,var(--app-inset-right))]">
        <div className="mx-auto flex min-h-96 w-full max-w-6xl items-center justify-center">
          <div className="size-6 animate-spin rounded-full border-2 border-foreground border-t-transparent" />
        </div>
      </main>
    );
  }

  return (
    <main className="style-mira h-app-screen overflow-y-auto bg-background pl-[max(1.5rem,var(--app-inset-left))] pr-[max(1.5rem,var(--app-inset-right))] pt-[max(1rem,var(--app-inset-top))] pb-[max(2.5rem,var(--app-inset-bottom))] sm:pl-[max(2.5rem,var(--app-inset-left))] sm:pr-[max(2.5rem,var(--app-inset-right))]">
      <div className="mx-auto w-full max-w-6xl">
        <SettingsBackButton />

        <header className="mb-8 flex flex-col gap-4 lg:flex-row lg:items-end lg:justify-between">
          <div>
            <h1 className="font-heading text-2xl font-semibold text-foreground">Usage</h1>
            <p className="mt-2 text-sm leading-6 text-muted-foreground">{HOSTING_COPY.usageCostIntro}</p>
          </div>
          <div className="grid gap-3 rounded-lg border border-border bg-background p-3 md:flex md:flex-row md:items-center not-phone:pointer-coarse:flex-wrap">
            <div className="grid grid-cols-[minmax(0,1fr)_auto_minmax(0,1fr)] items-center gap-2 md:flex">
              <input
                type="date"
                value={range.from}
                onChange={(event) => handleDateChange("from", event.target.value)}
                aria-label="Usage range start"
                className="h-9 min-w-0 rounded-md border border-border bg-background px-2 text-sm text-foreground outline-none focus-visible:ring-2 focus-visible:ring-ring phone:h-11 not-phone:pointer-coarse:h-10"
              />
              <span className="text-sm text-muted-foreground">to</span>
              <input
                type="date"
                value={range.to}
                onChange={(event) => handleDateChange("to", event.target.value)}
                aria-label="Usage range end"
                className="h-9 min-w-0 rounded-md border border-border bg-background px-2 text-sm text-foreground outline-none focus-visible:ring-2 focus-visible:ring-ring phone:h-11 not-phone:pointer-coarse:h-10"
              />
              <Button
                type="button"
                size="sm"
                className={cn("col-span-3 md:col-span-1", TABLET_TOUCH_BUTTON)}
                onClick={() => void loadUsage()}
              >
                Apply
              </Button>
            </div>
            <div className="flex flex-wrap items-center gap-1 phone:gap-2">
              {USAGE_PRESETS.map((preset) => (
                <Button
                  key={preset}
                  type="button"
                  // A range chip is a thumb target on a phone; desktop keeps the compact row.
                  size={isMobile ? "sm" : "xs"}
                  variant={activePreset === preset ? "default" : "outline"}
                  className={TABLET_TOUCH_BUTTON}
                  onClick={() => handlePreset(preset)}
                >
                  {PRESET_LABELS[preset]}
                </Button>
              ))}
            </div>
          </div>
        </header>

        {error && (
          <Card className="mb-6 border-destructive/30">
            <CardContent className="flex flex-col gap-3 p-4 sm:flex-row sm:items-center sm:justify-between">
              <p className="text-sm text-destructive">{error}</p>
              <Button type="button" variant="outline" size="sm" className="gap-2" onClick={() => void loadUsage()}>
                <RotateCcw className="size-4" />
                Retry
              </Button>
            </CardContent>
          </Card>
        )}

        {usage?.team === null ? (
          <NoTeamState />
        ) : usage ? (
          <div className="space-y-6">
            <UsageBudgetPanel usage={usage} />
            <MetricGrid usage={usage} />
            {usage.totals && (
              <UsageTokenSources studio={usage.totals.studioTokens} subscription={usage.totals.subscriptionTokens} />
            )}
            <UsageTaskSourceCard days={usage.taskSourcesDaily} from={range.from} to={range.to} />

            <div className="grid gap-6 xl:grid-cols-[minmax(0,1.3fr)_minmax(0,1fr)]">
              <Card>
                <CardHeader className="flex flex-row flex-wrap items-start justify-between gap-3">
                  <div>
                    <CardTitle className="flex items-center gap-2">
                      <BarChart3 className="size-4" />
                      Daily cost
                    </CardTitle>
                    <CardDescription>
                      Stacked by {spendBreakdown === "model" ? "model" : "generation type"} for the selected period.
                    </CardDescription>
                  </div>
                  <ToggleGroup
                    type="single"
                    variant="outline"
                    size="sm"
                    spacing={0}
                    value={spendBreakdown}
                    onValueChange={(value) => {
                      if (value === "type" || value === "model") setSpendBreakdown(value);
                    }}
                    aria-label="Spend breakdown"
                  >
                    <ToggleGroupItem value="type">By type</ToggleGroupItem>
                    <ToggleGroupItem value="model">By model</ToggleGroupItem>
                  </ToggleGroup>
                </CardHeader>
                <CardContent>
                  {!chartData.some((day) => day.totalSpendUsd > 0) ? (
                    <EmptyPanel label="No usage in this period" />
                  ) : spendBreakdown === "model" ? (
                    <UsageModelSpendChart data={chartData} />
                  ) : (
                    <UsageDailyChart data={chartData} />
                  )}
                </CardContent>
              </Card>

              <ModelTable models={usage.byModel} />
            </div>

            {ownerView ? (
              <div className="grid gap-6 xl:grid-cols-[minmax(0,1.4fr)_minmax(0,0.8fr)]">
                <MemberTable
                  users={usage.users ?? []}
                  selectedUserId={selectedUser?.userId ?? null}
                  onSelect={setSelectedUserId}
                />
                <UserBreakdown user={selectedUser} />
              </div>
            ) : (
              <UserBreakdown user={usage.me} title="My usage" />
            )}
          </div>
        ) : null}
      </div>
    </main>
  );
}

export function MetricGrid({ usage }: { usage: TeamUsageResponse }) {
  const totals = usage.totals;
  const me = usage.me;
  if (!totals) return null;
  return (
    <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4 xl:grid-cols-7">
      <MetricCard icon={<Wallet className="size-4" />} label="Team cost" value={formatSpendUsd(totals.totalSpendUsd)} />
      <MetricCard icon={<Cpu className="size-4" />} label="AI cost" value={formatSpendUsd(totals.tokenSpendUsd)} />
      <MetricCard
        icon={<ImageIcon className="size-4" />}
        label="Media cost"
        value={formatSpendUsd(totals.imageGenSpendUsd + totals.videoGenSpendUsd)}
      />
      <MetricCard
        icon={<Blocks className="size-4" />}
        label="Apps cost"
        value={formatSpendUsd(totals.connectorUsageSpendUsd)}
      />
      <MetricCard
        icon={<CircleEllipsis className="size-4" />}
        label="Other cost"
        value={formatSpendUsd(totals.otherSpendUsd)}
      />
      <MetricCard icon={<Users className="size-4" />} label="My cost" value={me ? formatSpendUsd(me.spendUsd) : "—"} />
      <MetricCard icon={<BarChart3 className="size-4" />} label="Runs" value={fmtInt.format(totals.runCount)} />
    </div>
  );
}

function MetricCard({ icon, label, value }: { icon: ReactNode; label: string; value: string }) {
  return (
    <Card>
      <CardContent className="p-4">
        <div className="mb-3 flex size-8 items-center justify-center rounded-md bg-muted text-muted-foreground">
          {icon}
        </div>
        <p className="text-xs text-muted-foreground">{label}</p>
        <p className="mt-1 truncate font-heading text-xl font-semibold text-foreground">{value}</p>
      </CardContent>
    </Card>
  );
}

function ModelTable({ models }: { models: TeamUsageModel[] }) {
  return (
    <Card>
      <CardHeader>
        <CardTitle>Cost by model</CardTitle>
        <CardDescription>Cost by model and generation type.</CardDescription>
      </CardHeader>
      <CardContent>
        {models.length === 0 ? (
          <EmptyPanel label="No model usage in this period" />
        ) : (
          <>
            <Table className="hidden md:table">
              <TableHeader>
                <TableRow>
                  <TableHead>Model</TableHead>
                  <TableHead>Type</TableHead>
                  <TableHead className="text-right">Cost</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {models.map((model) => (
                  <TableRow key={`${model.model}-${model.type}`}>
                    <TableCell className="max-w-56 font-medium">
                      <UsageModelName model={model.model} />
                    </TableCell>
                    <TableCell>
                      <Badge variant="outline">{formatUsageType(model.type)}</Badge>
                    </TableCell>
                    <TableCell>
                      <ModelSpend model={model} />
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
            <div className="divide-y divide-border md:hidden">
              {models.map((model) => (
                <div
                  key={`${model.model}-${model.type}`}
                  className="flex items-start justify-between gap-3 py-3 first:pt-0 last:pb-0"
                >
                  <div className="min-w-0">
                    <UsageModelName model={model.model} className="font-medium" />
                    <div className="mt-2">
                      <Badge variant="outline">{formatUsageType(model.type)}</Badge>
                    </div>
                  </div>
                  <ModelSpend model={model} />
                </div>
              ))}
            </div>
          </>
        )}
      </CardContent>
    </Card>
  );
}

function ModelSpend({ model }: { model: TeamUsageModel }) {
  return (
    <div className="flex items-center justify-end gap-2 text-right">
      <span className="font-mono tabular-nums">{formatSpendUsd(model.spendUsd)}</span>
      <span className="rounded-full border border-border bg-muted px-2 py-0.5 text-xs font-medium tabular-nums text-muted-foreground">
        {model.spendPct.toFixed(1)}%
      </span>
    </div>
  );
}

function MemberTable({
  users,
  selectedUserId,
  onSelect,
}: {
  users: TeamUsagePerson[];
  selectedUserId: string | null;
  onSelect(userId: string): void;
}) {
  return (
    <Card>
      <CardHeader>
        <CardTitle>Team members</CardTitle>
        <CardDescription>Owner view across members in this team.</CardDescription>
      </CardHeader>
      <CardContent>
        {users.length === 0 ? (
          <EmptyPanel label="No member usage in this period" />
        ) : (
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>User</TableHead>
                <TableHead className="text-right">Cost</TableHead>
                <TableHead className="text-right">Runs</TableHead>
                <TableHead className="hidden text-right md:table-cell">Top model</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {users.map((member) => (
                <TableRow
                  key={member.userId}
                  aria-expanded={member.userId === selectedUserId}
                  className="cursor-pointer"
                  onClick={() => onSelect(member.userId)}
                >
                  <TableCell>
                    <div className="min-w-0">
                      <p className="truncate font-medium text-foreground">{personLabel(member, "Teammate")}</p>
                      <p className="truncate text-xs text-muted-foreground">{displayEmail(member.email)}</p>
                    </div>
                  </TableCell>
                  <TableCell className="text-right font-mono tabular-nums">
                    {formatSpendUsd(member.spendUsd)}
                    <span className="ml-1 text-xs text-muted-foreground">{member.spendPct.toFixed(1)}%</span>
                  </TableCell>
                  <TableCell className="text-right tabular-nums">{fmtInt.format(member.runCount)}</TableCell>
                  <TableCell className="hidden max-w-48 text-right text-muted-foreground md:table-cell">
                    {member.topModel ? <UsageModelName model={member.topModel} className="justify-end" /> : "-"}
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        )}
      </CardContent>
    </Card>
  );
}

function UserBreakdown({ user, title = "Selected member" }: { user: TeamUsagePerson | null; title?: string }) {
  if (!user) {
    return (
      <Card>
        <CardHeader>
          <CardTitle>{title}</CardTitle>
        </CardHeader>
        <CardContent>
          <EmptyPanel label="No user selected" />
        </CardContent>
      </Card>
    );
  }
  return (
    <Card>
      <CardHeader>
        <CardTitle>{title}</CardTitle>
        <CardDescription>{personLabel(user)}</CardDescription>
      </CardHeader>
      <CardContent className="space-y-4">
        <div className="grid grid-cols-2 gap-3">
          <UsageMiniStat label="Cost" value={formatSpendUsd(user.spendUsd)} />
          <UsageMiniStat label="Runs" value={fmtInt.format(user.runCount)} />
          <UsageMiniStat label="Records" value={fmtInt.format(user.totalRecords)} />
          <UsageMiniStat label="Share" value={`${user.spendPct.toFixed(1)}%`} />
        </div>
        <UsageTokenSources studio={user.studioTokens} subscription={user.subscriptionTokens} />
        <div className="rounded-lg border border-border p-3">
          <p className="text-xs text-muted-foreground">Top model</p>
          <p className="mt-1 truncate text-sm font-medium text-foreground">
            {user.topModel ? formatUsageModel(user.topModel) : "No model usage"}
          </p>
        </div>
        <div className="grid gap-2 text-sm">
          <SpendRow icon={<Cpu className="size-4" />} label="AI work" value={user.tokenSpendUsd} />
          <SpendRow icon={<ImageIcon className="size-4" />} label="Images" value={user.imageGenSpendUsd} />
          <SpendRow icon={<Video className="size-4" />} label="Videos" value={user.videoGenSpendUsd} />
          <SpendRow icon={<Blocks className="size-4" />} label="Apps" value={user.connectorUsageSpendUsd} />
          <SpendRow icon={<CircleEllipsis className="size-4" />} label="Other" value={user.otherSpendUsd} />
        </div>
      </CardContent>
    </Card>
  );
}

function SpendRow({ icon, label, value }: { icon: ReactNode; label: string; value: number }) {
  return (
    <div className="flex items-center justify-between rounded-md bg-muted/40 px-3 py-2">
      <span className="flex items-center gap-2 text-muted-foreground">
        {icon}
        {label}
      </span>
      <span className="font-mono tabular-nums text-foreground">{formatSpendUsd(value)}</span>
    </div>
  );
}

function UsageDailyChart({ data }: { data: TeamUsageDaily[] }) {
  return (
    <ResponsiveContainer width="100%" height={288}>
      <BarChart data={data} margin={{ top: 8, right: 8, bottom: 0, left: 0 }}>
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
        <Tooltip cursor={{ fill: "var(--muted)", opacity: 0.4 }} content={<DailyTooltip />} />
        <Bar dataKey="tokenSpendUsd" stackId="spend" fill="var(--chart-2)" radius={[0, 0, 0, 0]} name="AI work" />
        <Bar dataKey="imageGenSpendUsd" stackId="spend" fill="var(--chart-1)" radius={[0, 0, 0, 0]} name="Images" />
        <Bar dataKey="videoGenSpendUsd" stackId="spend" fill="var(--chart-3)" radius={[0, 0, 0, 0]} name="Videos" />
        <Bar dataKey="connectorUsageSpendUsd" stackId="spend" fill="var(--chart-5)" radius={[0, 0, 0, 0]} name="Apps" />
        <Bar dataKey="otherSpendUsd" stackId="spend" fill="var(--chart-4)" radius={[4, 4, 0, 0]} name="Other" />
      </BarChart>
    </ResponsiveContainer>
  );
}

function DailyTooltip({ active, payload }: { active?: boolean; payload?: Array<{ payload?: TeamUsageDaily }> }) {
  if (!active || !payload?.length) return null;
  const day = payload[0]?.payload;
  if (!day) return null;
  return (
    <div className="w-60 rounded-lg border border-border bg-card px-3 py-2 text-xs shadow-md">
      <p className="font-medium text-foreground">{day.date.slice(0, 10)}</p>
      <p className="mb-2 tabular-nums text-foreground">Total cost {formatSpendUsd(day.totalSpendUsd)}</p>
      <SpendTooltipRow label="AI work" value={day.tokenSpendUsd} />
      <SpendTooltipRow label="Images" value={day.imageGenSpendUsd} />
      <SpendTooltipRow label="Videos" value={day.videoGenSpendUsd} />
      <SpendTooltipRow label="Apps" value={day.connectorUsageSpendUsd} />
      <SpendTooltipRow label="Other" value={day.otherSpendUsd} />
      {day.models.length > 0 && (
        <div className="mt-2 border-t border-border pt-2">
          {day.models.slice(0, 5).map((model) => (
            <SpendTooltipRow key={model.model} label={<UsageModelName model={model.model} />} value={model.spendUsd} />
          ))}
        </div>
      )}
    </div>
  );
}

function SpendTooltipRow({ label, value }: { label: ReactNode; value: number }) {
  return (
    <div className="flex items-center justify-between gap-3 text-muted-foreground">
      <span className="min-w-0 truncate">{label}</span>
      <span className="shrink-0 tabular-nums">{formatSpendUsd(value)}</span>
    </div>
  );
}

/** A usage row's model name; an app's usage carries the app's logo beside its name. */
export function UsageModelName({ model, className }: { model: string; className?: string }) {
  const toolkit = usageModelAppToolkit(model);
  const app = toolkit ? resolveApp(toolkit) : null;
  return (
    <span className={cn("flex min-w-0 items-center gap-1.5", className)}>
      {app && <AppLogo name={app.name} logoUrl={app.logoUrl} size="xs" />}
      <span className="truncate">{formatUsageModel(model)}</span>
    </span>
  );
}

function EmptyPanel({ label }: { label: string }) {
  return (
    <div className="rounded-lg border border-dashed border-border py-10 text-center text-sm text-muted-foreground">
      {label}
    </div>
  );
}

function NoTeamState() {
  return (
    <Card>
      <CardContent className="p-8 text-center">
        <div className="mx-auto mb-4 flex size-10 items-center justify-center rounded-lg bg-muted text-muted-foreground">
          <Users className="size-5" />
        </div>
        <h2 className="font-heading text-lg font-semibold text-foreground">No team workspace</h2>
        <p className="mt-2 text-sm text-muted-foreground">Usage appears after your account is added to a team.</p>
      </CardContent>
    </Card>
  );
}

function formatUsageType(type: string): string {
  if (type === "image_gen") return "Image";
  if (type === "video_gen") return "Video";
  if (type === "audio_transcription") return "Transcription";
  if (type === "connector_usage") return "Apps";
  if (type === "drive_storage") return "Storage";
  if (type === "sandbox_compute") return "Other";
  return "Agents";
}

function fillDailyGaps(raw: TeamUsageDaily[], from: string, to: string): TeamUsageDaily[] {
  const map = new Map(raw.map((day) => [day.date.slice(0, 10), { ...day, date: day.date.slice(0, 10) }]));
  if (!from || !to) return [...map.values()].sort((a, b) => a.date.localeCompare(b.date));
  const result: TeamUsageDaily[] = [];
  const cursor = new Date(`${from}T00:00:00`);
  const end = new Date(`${to}T00:00:00`);
  while (cursor <= end) {
    const key = toDateStr(cursor);
    result.push(
      map.get(key) ?? {
        date: key,
        totalSpendUsd: 0,
        tokenSpendUsd: 0,
        imageGenSpendUsd: 0,
        videoGenSpendUsd: 0,
        connectorUsageSpendUsd: 0,
        otherSpendUsd: 0,
        totalRecords: 0,
        models: [],
      },
    );
    cursor.setDate(cursor.getDate() + 1);
  }
  return result;
}
