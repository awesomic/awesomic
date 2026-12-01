import type { VideoQualityReport } from "../../api/video-studio";
import { useVideoStudioStore } from "../../stores/video-studio-store";

type CriterionKey =
  | "hook"
  | "messageClarity"
  | "visualConsistency"
  | "cta"
  | "platformCompliance"
  | "safeZones"
  | "requiredContent"
  | "requestedMotion"
  | "continuity";

const CRITERIA: { key: CriterionKey; label: string }[] = [
  { key: "hook", label: "Hook — first 3 sec" },
  { key: "messageClarity", label: "Silent clarity" },
  { key: "visualConsistency", label: "Visual consistency" },
  { key: "cta", label: "CTA clarity" },
  { key: "platformCompliance", label: "Platform duration/aspect" },
  { key: "safeZones", label: "Safe zones" },
  { key: "requiredContent", label: "Requested content" },
  { key: "requestedMotion", label: "Requested motion" },
  { key: "continuity", label: "Shot continuity" },
];

const FINDING_STYLE = {
  PASS: { label: "Pass", dotClassName: "bg-success", textClassName: "text-success" },
  OK: { label: "OK", dotClassName: "bg-success", textClassName: "text-success" },
  NEEDS_WORK: { label: "Needs work", dotClassName: "bg-warning", textClassName: "text-warning" },
  UNVERIFIED: { label: "Unverified", dotClassName: "bg-text-muted", textClassName: "text-text-secondary" },
} as const;

const VERDICT_STYLE: Record<VideoQualityReport["overallVerdict"], { label: string; className: string }> = {
  PASS: { label: "Pass", className: "bg-success/15 text-success" },
  NEEDS_WORK: { label: "Needs work", className: "bg-warning/15 text-warning" },
  FAILED: { label: "Review failed", className: "bg-error/15 text-error" },
};

export function VideoQualityReportPanel({
  assetId,
  report: reportProp,
  sourceLabel,
  className,
}: {
  assetId?: string | null;
  report?: VideoQualityReport | null;
  sourceLabel?: string;
  className?: string;
}) {
  const storedReport = useVideoStudioStore((s) => (assetId ? s.qualityReports[assetId] : undefined));
  const report = reportProp ?? storedReport;
  if (!report) return null;
  const verdict = VERDICT_STYLE[report.overallVerdict];
  const visual = report.reviewMode === "visual";
  const unverified = report.reviewMode === "unverified";
  const heading = visual ? "Visual review" : unverified ? "Review unavailable" : "Metadata checks";

  return (
    <section
      className={`rounded-lg border border-border bg-surface p-3 ${className ?? ""}`}
      aria-label={`Video ${heading.toLowerCase()}`}
    >
      <header className="flex items-center justify-between gap-2">
        <div className="min-w-0">
          <h3 className="text-xs font-semibold uppercase tracking-wide text-text-secondary">{heading}</h3>
          {sourceLabel ? <p className="mt-0.5 truncate text-xs text-text-muted">{sourceLabel}</p> : null}
        </div>
        <span className={`rounded-full px-2 py-0.5 text-xs font-medium ${verdict.className}`}>{verdict.label}</span>
      </header>
      <p className="mt-1.5 text-xs text-text-secondary">{report.summary}</p>
      <p className="mt-1 text-xs text-text-muted">
        {visual
          ? `${report.evidenceFrames.length} rendered frames were compared across the timeline for visible content and motion.`
          : unverified
            ? "Rendered frames could not be verified; do not treat this as creative approval."
            : "This checks project metadata only and does not inspect rendered frames or motion."}
      </p>
      {visual ? (
        <p className="mt-1 text-xs font-medium text-text-secondary">
          {Math.round(report.confidence * 100)}% confidence
        </p>
      ) : null}
      <ul className="mt-2 flex flex-col gap-1.5">
        {CRITERIA.map(({ key, label }) => {
          const finding = report[key];
          const style = FINDING_STYLE[finding.status];
          return (
            <li key={key} className="flex flex-col gap-0.5">
              <div className="flex items-center gap-2">
                <span className={`size-2 shrink-0 rounded-full ${style.dotClassName}`} aria-hidden="true" />
                <span className="text-xs font-medium text-text-primary">{label}</span>
                <span className={`text-xs font-medium ${style.textClassName}`}>{style.label}</span>
              </div>
              <span className="pl-4 text-xs text-text-muted">{finding.rationale}</span>
            </li>
          );
        })}
      </ul>
    </section>
  );
}
