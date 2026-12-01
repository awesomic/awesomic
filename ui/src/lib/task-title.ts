import { chatMentionsToPlainText } from "./chat-mentions";
import { displayPaths } from "./display-paths";

const MAX_TITLE_LENGTH = 80;
const HTML_TITLE_REGEX = /<title[^>]*>([\s\S]*?)<\/title>/i;
const CODE_OR_HTML_MARKERS = ["```", "<!doctype", "<html", "<head", "<body"];

export interface TaskTitleInput {
  title: string | null | undefined;
  brief: string;
}

export function buildReadableTaskTitle(task: TaskTitleInput): string {
  const title = cleanTaskTitleText(task.title ?? "");
  if (title && !looksLikeCodeOrHtml(task.title ?? "")) return title;

  const repairedTitle = extractHtmlDocumentTitle(task.title ?? "");
  if (repairedTitle) return repairedTitle;

  const brief = cleanTaskTitleText(task.brief);
  return brief || "Untitled chat";
}

/**
 * The readable title as a chat surface shows it: machine paths read plainly (`displayPaths`).
 * Display only — a rename field edits `buildReadableTaskTitle`'s text, and the server keeps the
 * stored title.
 */
export function buildShownTaskTitle(task: TaskTitleInput): string {
  // Rewritten before the length cap, so a long path is never cut mid-way.
  return buildReadableTaskTitle({ title: task.title && displayPaths(task.title), brief: displayPaths(task.brief) });
}

function extractHtmlDocumentTitle(value: string): string | null {
  const match = stripCodeFence(value).match(HTML_TITLE_REGEX);
  if (!match?.[1]) return null;
  return cleanTaskTitleText(match[1]) || null;
}

function cleanTaskTitleText(value: string): string {
  return stripHtml(stripCodeFence(chatMentionsToPlainText(value)))
    .replace(/\s+/g, " ")
    .replace(/^["'`]+|["'`.,:;!?]+$/g, "")
    .trim()
    .slice(0, MAX_TITLE_LENGTH);
}

function looksLikeCodeOrHtml(value: string): boolean {
  const normalized = value.trim().toLowerCase();
  return CODE_OR_HTML_MARKERS.some((marker) => normalized.includes(marker));
}

function stripCodeFence(value: string): string {
  return value
    .trim()
    .replace(/^```[a-zA-Z0-9_-]*\s*/, "")
    .replace(/\s*```$/, "");
}

function stripHtml(value: string): string {
  return value
    .replace(/<!doctype[^>]*>/gi, " ")
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<[^>]+>/g, " ");
}
