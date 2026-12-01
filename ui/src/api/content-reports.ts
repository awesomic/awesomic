import * as v from "valibot";
import { request } from "./client";

/** Mirrors the closed enums in worker-engine/src/api/routes/content-reports.ts. */
export const CONTENT_REPORT_REASONS = [
  { value: "spam", label: "Spam or scam" },
  { value: "sexual", label: "Sexual content" },
  { value: "violence", label: "Violence or harm" },
  { value: "hate", label: "Hate or harassment" },
  { value: "copyright", label: "Copyright or impersonation" },
  { value: "other", label: "Other" },
] as const;
export const CONTENT_REPORT_NOTE_MAX_CHARS = 500;

export type ContentReportReason = (typeof CONTENT_REPORT_REASONS)[number]["value"];
const TARGET_TYPES = ["gallery_item", "user_profile", "agent_preview", "agent_message", "skill"] as const;
export type ContentReportTargetType = (typeof TARGET_TYPES)[number];
export type ContentReportStatus = "open" | "actioned" | "dismissed";

export interface ContentReportTarget {
  type: ContentReportTargetType;
  id: string;
  /** A shared preview's file, so the team can open exactly what was reported. */
  path?: string | null;
}

const StatusSchema = v.picklist(["open", "actioned", "dismissed"]);
const ReportRefSchema = v.object({ id: v.string(), status: StatusSchema });

export async function submitContentReport(input: {
  target: ContentReportTarget;
  reason: ContentReportReason;
  note: string;
}): Promise<{ id: string; status: ContentReportStatus }> {
  const note = input.note.trim();
  return request(`/content-reports`, {
    method: "POST",
    body: {
      targetType: input.target.type,
      targetId: input.target.id,
      ...(input.target.path ? { targetPath: input.target.path } : {}),
      reason: input.reason,
      ...(note ? { note } : {}),
    },
    retry: false,
    schema: ReportRefSchema,
  });
}

export interface AdminContentReport {
  id: string;
  targetType: ContentReportTargetType;
  targetId: string;
  targetPath: string | null;
  reason: ContentReportReason;
  note: string | null;
  status: ContentReportStatus;
  createdAt: string;
  reviewedAt: string | null;
  reporterId: string;
  reporterEmail: string | null;
  targetOwnerId: string | null;
  targetOwnerEmail: string | null;
  /** The task holding a reported AI reply; null for every other target. */
  targetTaskId: string | null;
}

const AdminContentReportSchema = v.object({
  id: v.string(),
  targetType: v.picklist(TARGET_TYPES),
  targetId: v.string(),
  targetPath: v.nullable(v.string()),
  reason: v.picklist(CONTENT_REPORT_REASONS.map((reason) => reason.value)),
  note: v.nullable(v.string()),
  status: StatusSchema,
  createdAt: v.string(),
  reviewedAt: v.nullable(v.string()),
  reporterId: v.string(),
  reporterEmail: v.nullable(v.string()),
  targetOwnerId: v.nullable(v.string()),
  targetOwnerEmail: v.nullable(v.string()),
  targetTaskId: v.nullable(v.string()),
});

export async function fetchAdminContentReports(status: ContentReportStatus): Promise<AdminContentReport[]> {
  const res = await request<{ reports: AdminContentReport[] }>(`/admin/content-reports?status=${status}`, {
    schema: v.object({ reports: v.array(AdminContentReportSchema) }),
  });
  return res.reports;
}

export async function reviewContentReport(id: string, status: "actioned" | "dismissed"): Promise<void> {
  await request(`/admin/content-reports/${encodeURIComponent(id)}`, {
    method: "PATCH",
    body: { status },
    retry: false,
    schema: ReportRefSchema,
  });
}

export function contentReportReasonLabel(reason: ContentReportReason): string {
  return CONTENT_REPORT_REASONS.find((entry) => entry.value === reason)?.label ?? reason;
}

/** Where the team opens the reported content; null when a reported AI reply's chat is gone. */
export function contentReportTargetHref(
  report: Pick<AdminContentReport, "targetType" | "targetId" | "targetPath" | "targetTaskId">,
): string | null {
  const id = encodeURIComponent(report.targetId);
  switch (report.targetType) {
    case "gallery_item":
      return `/trends/${id}`;
    case "user_profile":
      return `/u/${id}`;
    case "agent_preview":
      return report.targetPath
        ? `/share/agent/${id}/preview?file=${encodeURIComponent(report.targetPath)}`
        : `/share/agent/${id}/preview`;
    case "agent_message":
      return report.targetTaskId ? `/tasks/${encodeURIComponent(report.targetTaskId)}` : null;
    case "skill":
      return `/explore/skills/${id}`;
  }
}
