import { createContext, memo, type ReactElement, type SyntheticEvent, useContext, useState } from "react";
import type { PersonalConnectionMark } from "../../api/agent-session";
import { useAppDirectoryRevision } from "../../hooks/use-app-identities";
import { browseToolPage } from "../../lib/browse-tool-page";
import { type ConnectedAppToolView, describeConnectedAppTool } from "../../lib/connected-app-tools";
import { displayAgentName, displayPaths, isAgentSpawnTool } from "../../lib/display-paths";
import { isStoppedToolResult } from "../../lib/sub-agent-status";
import { normalizeToolActivity } from "../../lib/tool-activity";
import {
  previewToolScalar,
  safeIsArray,
  safeOwnDataValue,
  TOOL_PAYLOAD_MAX_CHARS,
  TOOL_PAYLOAD_UNREADABLE_VALUE,
} from "../../lib/tool-payload-preview";
import { extractVideoStudioHandoff, type VideoStudioHandoff } from "../../lib/video-studio-handoff";
import { AppLogo } from "../apps/AppLogo";
import { ChevronRightIcon, ChromeIcon, ExternalLinkIcon } from "../icons";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "../ui";
import { PersonalConnectionIcon } from "./PersonalConnectionIcon";
import { PersonalConnectionRing } from "./PersonalConnectionRing";
import { StructuredEvidence } from "./StructuredEvidence";
import { VideoStudioHandoffCard } from "./VideoStudioHandoffCard";

/**
 * Inline card for tool_use / tool_result envelope pairs.
 *
 * The agent loop produces one `tool_use` envelope when the model invokes
 * a tool, followed by one `tool_result` envelope (linked via parentId).
 * The UI groups them into a single card — header always visible, body
 * (input + output) expanded on click.
 *
 * `result` is optional: in-flight tool calls render with a spinner until
 * the matching tool_result arrives.
 */

/** Installed-app display names for `mcp__tool_*` titles, supplied through `AssistantMarkdownProviders`. */
export const InstalledAppNamesContext = createContext<ReadonlyMap<string, string> | undefined>(undefined);

export interface ToolUseCardProps {
  toolName: string;
  input: unknown;
  /** Pending state — no tool_result yet, and its turn is still running. */
  pending: boolean;
  /** Its turn ended without a tool_result (an interrupted or crashed run): stopped, not running forever. */
  stoppedWithoutResult?: boolean;
  /** Output of the matched tool_result envelope. */
  result?: unknown;
  /** True when the matched tool_result.isError === true. */
  isError?: boolean;
  elapsedLabel?: string | undefined;
  durationLabel?: string | undefined;
  defaultOpen?: boolean | undefined;
  /** Server-written: the call used the turn author's own credential in a shared chat. */
  personalConnection?: PersonalConnectionMark | null | undefined;
}

const VIDEO_STUDIO_HANDOFF_TOOLS = new Set([
  "mcp__video_studio__save_video_studio_composition",
  "mcp__video_studio__apply_video_studio_edit",
  "mcp__video_studio__run_video_studio_node",
  "mcp__video_studio__export_video_studio_sequence",
  "mcp__video_studio__video_generate_shot",
]);

const VIDEO_STUDIO_HANDOFF_STRING_FIELDS = [
  "projectId",
  "project_id",
  "shotId",
  "shot_id",
  "filePath",
  "file_path",
  "fileId",
  "file_id",
  "videoProjectId",
  "video_project_id",
  "nodeId",
  "node_id",
  "jobId",
  "job_id",
  "jobType",
  "job_type",
  "status",
  "clipSequenceNodeId",
  "clip_sequence_node_id",
  "focusShotId",
  "focus_shot_id",
  "note",
] as const;

const VIDEO_STUDIO_GENERATION_ID_FIELDS = ["generationNodeIds", "generation_node_ids"] as const;

const VIDEO_STUDIO_HANDOFF_NUMBER_FIELDS = [
  "nodeCount",
  "node_count",
  "edgeCount",
  "edge_count",
  "currentRevision",
  "current_revision",
  "appliedOperationCount",
  "applied_operation_count",
] as const;

const VIDEO_STUDIO_HANDOFF_BOOLEAN_FIELDS = ["idempotentReplay", "idempotent_replay"] as const;
const TOOL_SUBTITLE_MAX_CHARS = 180;

function prepareBoundedVideoHandoffSource(toolName: string, value: unknown): unknown | null {
  if (!VIDEO_STUDIO_HANDOFF_TOOLS.has(toolName)) return null;
  let remainingChars = TOOL_PAYLOAD_MAX_CHARS;
  const consumeString = (candidate: unknown): boolean => {
    if (candidate === TOOL_PAYLOAD_UNREADABLE_VALUE) return false;
    if (typeof candidate !== "string") return true;
    if (candidate.length > remainingChars) return false;
    remainingChars -= candidate.length;
    return true;
  };

  if (typeof value === "string") return consumeString(value) ? value : null;
  if (!value || typeof value !== "object" || safeIsArray(value) !== false) return null;

  const output: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
  for (const key of VIDEO_STUDIO_HANDOFF_STRING_FIELDS) {
    const field = safeOwnDataValue(value, key);
    if (!consumeString(field)) return null;
    if (field !== undefined) output[key] = field;
  }
  for (const key of VIDEO_STUDIO_HANDOFF_NUMBER_FIELDS) {
    const field = safeOwnDataValue(value, key);
    if (field === TOOL_PAYLOAD_UNREADABLE_VALUE) return null;
    if (field !== undefined) output[key] = field;
  }
  for (const key of VIDEO_STUDIO_HANDOFF_BOOLEAN_FIELDS) {
    const field = safeOwnDataValue(value, key);
    if (field === TOOL_PAYLOAD_UNREADABLE_VALUE) return null;
    if (field !== undefined) output[key] = field;
  }
  for (const key of VIDEO_STUDIO_GENERATION_ID_FIELDS) {
    const ids = safeOwnDataValue(value, key);
    if (ids === TOOL_PAYLOAD_UNREADABLE_VALUE) return null;
    const idsArrayKind = safeIsArray(ids);
    if (idsArrayKind === null) return null;
    if (!idsArrayKind) continue;
    const length = safeOwnDataValue(ids, "length");
    if (typeof length !== "number" || length > 50) return null;
    const boundedIds: unknown[] = [];
    for (let index = 0; index < length; index += 1) {
      const id = safeOwnDataValue(ids, String(index));
      if (!consumeString(id)) return null;
      boundedIds.push(id);
    }
    output[key] = boundedIds;
  }

  const content = safeOwnDataValue(value, "content");
  if (content === TOOL_PAYLOAD_UNREADABLE_VALUE) return null;
  const contentArrayKind = safeIsArray(content);
  if (contentArrayKind === null) return null;
  if (!contentArrayKind) return output;
  const contentLength = safeOwnDataValue(content, "length");
  if (typeof contentLength !== "number" || contentLength > 50) return null;
  const boundedContent: unknown[] = [];
  for (let index = 0; index < contentLength; index += 1) {
    const item = safeOwnDataValue(content, String(index));
    if (!item || typeof item !== "object" || safeIsArray(item) !== false) continue;
    const text = safeOwnDataValue(item, "text");
    if (!consumeString(text)) return null;
    boundedContent.push({ text });
  }
  output.content = boundedContent;
  return output;
}

function sanitizeHandoffString(value: string): string {
  return previewToolScalar(value, TOOL_PAYLOAD_MAX_CHARS);
}

function sanitizeVideoStudioHandoff(handoff: VideoStudioHandoff): VideoStudioHandoff {
  if (handoff.kind === "generate") {
    return {
      ...handoff,
      projectId: sanitizeHandoffString(handoff.projectId),
      shotId: sanitizeHandoffString(handoff.shotId),
      filePath: sanitizeHandoffString(handoff.filePath),
      fileId: sanitizeHandoffString(handoff.fileId),
      jobId: sanitizeHandoffString(handoff.jobId),
    };
  }
  if (!("generationNodeIds" in handoff)) {
    return {
      ...handoff,
      videoProjectId: sanitizeHandoffString(handoff.videoProjectId),
      nodeId: handoff.nodeId ? sanitizeHandoffString(handoff.nodeId) : null,
      jobId: sanitizeHandoffString(handoff.jobId),
    };
  }
  return {
    ...handoff,
    videoProjectId: sanitizeHandoffString(handoff.videoProjectId),
    generationNodeIds: handoff.generationNodeIds.map(sanitizeHandoffString),
    clipSequenceNodeId: handoff.clipSequenceNodeId ? sanitizeHandoffString(handoff.clipSequenceNodeId) : null,
    focusShotId: handoff.focusShotId ? sanitizeHandoffString(handoff.focusShotId) : null,
    ...(handoff.note ? { note: sanitizeHandoffString(handoff.note) } : {}),
  };
}

function firstToolInputScalar(value: unknown, keys: readonly string[]): string {
  if (!value || typeof value !== "object") return "";
  for (const key of keys) {
    const scalar = previewToolScalar(safeOwnDataValue(value, key), TOOL_SUBTITLE_MAX_CHARS);
    if (scalar) return scalar;
  }
  return "";
}

function toolInputSummary(value: unknown): string {
  if (!value || typeof value !== "object") return previewToolScalar(value, TOOL_SUBTITLE_MAX_CHARS);
  const prompt = firstToolInputScalar(value, ["prompt", "description"]);
  const filePath = firstToolInputScalar(value, ["file_path", "filePath", "path"]);
  const pageSlug = firstToolInputScalar(value, ["page_slug", "slug"]);
  const content =
    safeOwnDataValue(value, "content") ?? safeOwnDataValue(value, "html_code") ?? safeOwnDataValue(value, "htmlCode");
  if (prompt) return prompt;
  if (filePath) return filePath;
  if (pageSlug) return previewToolScalar(`page: ${pageSlug}`, TOOL_SUBTITLE_MAX_CHARS);
  if (typeof content === "string") return `${content.length.toLocaleString()} chars of HTML`;
  return "";
}

// Exported for unit tests — pure title/summary derivations (PR #417).
export function toolTitle(toolName: string, input: unknown, appNames?: ReadonlyMap<string, string>): string {
  const activity = normalizeToolActivity(toolName, { appNames, input });
  if (activity.category === "command") {
    const command = previewToolScalar(displayPaths(commandFromInput(input) ?? ""), 180);
    const rgPattern = command?.match(/\brg\s+(?:-[\w-]+\s+)*(?:--\s+)?['"]([^'"]+)['"]/);
    if (rgPattern?.[1]) return `grep for '${rgPattern[1]}'`;
    if (command) return command.length > 72 ? `${command.slice(0, 72)}...` : command;
  }
  if (activity.category === "read") {
    const path = previewToolScalar(displayPaths(pathFromInput(input) ?? ""), 180);
    return path ? `Read ${path}` : "Read file";
  }
  if (activity.category === "write") {
    const path = previewToolScalar(displayPaths(pathFromInput(input) ?? ""), 180);
    const action = /edit/i.test(toolName) ? "Edit" : "Write";
    return path ? `${action} ${path}` : `${action} file`;
  }
  return activity.label;
}

/** The row's second line, through the chat's display layer: readable paths, an agent by its name. */
export function toolSubtitle(toolName: string, input: unknown): string {
  if (isAgentSpawnTool(toolName))
    return displayAgentName({
      description: firstToolInputScalar(input, ["description"]),
      name: firstToolInputScalar(input, ["subagent_type", "name"]),
      prompt: firstToolInputScalar(input, ["prompt"]),
    });
  return displayPaths(rawToolSubtitle(toolName, input));
}

function rawToolSubtitle(toolName: string, input: unknown): string {
  // A connected-app call reads as its app alone: no query, inputs or action.
  if (describeConnectedAppTool(toolName, input)) return "";
  const category = normalizeToolActivity(toolName).category;
  if (category === "command" || category === "read" || category === "write") return "";
  if (category === "fetch") {
    return firstToolInputScalar(input, ["url", "uri", "path", "file_path", "filePath"]);
  }
  if (category === "search" || category === "glob") {
    const pattern = firstToolInputScalar(input, ["pattern", "query", "name", "category"]);
    const path = firstToolInputScalar(input, ["path", "file_path", "filePath"]);
    if (pattern && path) return previewToolScalar(`${pattern} in ${path}`, TOOL_SUBTITLE_MAX_CHARS);
    return pattern || path;
  }
  if (category === "asset") {
    return firstToolInputScalar(input, [
      "prompt",
      "description",
      "path",
      "file_path",
      "filePath",
      "url",
      "page_slug",
      "slug",
    ]);
  }
  return toolInputSummary(input);
}

export function commandFromInput(input: unknown): string | null {
  if (!input || typeof input !== "object") return typeof input === "string" ? input : null;
  const command = safeOwnDataValue(input, "command") ?? safeOwnDataValue(input, "cmd");
  return typeof command === "string" ? command : null;
}

export function pathFromInput(input: unknown): string | null {
  if (!input || typeof input !== "object") return null;
  const path =
    safeOwnDataValue(input, "file_path") ?? safeOwnDataValue(input, "filePath") ?? safeOwnDataValue(input, "path");
  return typeof path === "string" ? path : null;
}

export function resultSummary(value: unknown): string | null {
  let scalar = value;
  if (value && typeof value === "object" && safeIsArray(value) === false) {
    scalar =
      safeOwnDataValue(value, "summary") ??
      safeOwnDataValue(value, "message") ??
      safeOwnDataValue(value, "matches") ??
      safeOwnDataValue(value, "count");
  }
  const text = previewToolScalar(scalar, 120);
  if (!text) return null;
  const matches = text.match(/(\d+)\s+matches?/i);
  if (matches?.[1]) return `${matches[1]} matches`;
  const files = text.match(/Found\s+(\d+)\s+files?/i);
  if (files?.[1]) return `${files[1]} files`;
  return null;
}

function hideBrokenFavicon(event: SyntheticEvent<HTMLImageElement>): void {
  event.currentTarget.hidden = true;
}

function isCancelledResult(value: unknown): boolean {
  const message = value && typeof value === "object" ? safeOwnDataValue(value, "message") : value;
  return /\bcancell?ed\b/i.test(previewToolScalar(message ?? value, 120));
}

/**
 * A connected-app call in the activity: the app's logo and name, nothing else —
 * no inputs, action, result or cost, and nothing to expand.
 */
function ConnectedAppToolRow({
  view,
  pending,
  personalConnection,
}: {
  view: ConnectedAppToolView;
  pending: boolean;
  personalConnection: PersonalConnectionMark | null | undefined;
}): ReactElement {
  return (
    <div data-connected-app-row className="flex min-h-11 min-w-0 items-center gap-2 text-studio-chat-ui sm:min-h-0">
      <span aria-hidden className="size-3 shrink-0" />
      <PersonalConnectionRing mark={personalConnection} appName={view.app?.name ?? view.label}>
        <AppLogo
          name={view.app?.name ?? view.label}
          logoUrl={view.app?.logoUrl ?? ""}
          size="xs"
          {...(pending ? { className: "animate-pulse" } : {})}
        />
      </PersonalConnectionRing>
      <span className="min-w-0 truncate text-studio-chat-title font-medium text-foreground">{view.label}</span>
    </div>
  );
}

export const ToolUseCard = memo(function ToolUseCard({
  toolName,
  input,
  pending,
  stoppedWithoutResult = false,
  result,
  isError,
  elapsedLabel,
  durationLabel,
  defaultOpen = false,
  personalConnection,
}: ToolUseCardProps): ReactElement {
  const [open, setOpen] = useState(defaultOpen);
  // Connected-app titles and logos read the shared app directory: repaint when it learns a name.
  useAppDirectoryRevision();
  const title = toolTitle(toolName, input, useContext(InstalledAppNamesContext));
  const connectedApp = describeConnectedAppTool(toolName, input);
  if (connectedApp) {
    return <ConnectedAppToolRow view={connectedApp} pending={pending} personalConnection={personalConnection} />;
  }
  const videoStudioHandoffSource =
    !pending && !isError && result !== undefined ? prepareBoundedVideoHandoffSource(toolName, result) : null;
  const rawVideoStudioHandoff =
    videoStudioHandoffSource !== null ? extractVideoStudioHandoff(toolName, videoStudioHandoffSource) : null;
  const videoStudioHandoff = rawVideoStudioHandoff ? sanitizeVideoStudioHandoff(rawVideoStudioHandoff) : null;

  // The user's Stop cut this call off: a neutral "stopped", not a failure.
  const stopped = stoppedWithoutResult || isStoppedToolResult({ isError: isError === true, output: result });
  const status = pending ? "running" : stopped ? "stopped" : isError ? "error" : "done";
  const cancelled = isError === true && isCancelledResult(result);
  // A failed tool call is the agent's problem to handle, not the user's: the
  // row stays as calm as a successful one — same title, a warning dot, and a
  // one-word status. The raw payload stays behind the expanded Result tab.
  const detail = stopped
    ? ["stopped", durationLabel].filter(Boolean).join(" · ")
    : isError
      ? [cancelled ? "cancelled" : "failed", durationLabel].filter(Boolean).join(" · ")
      : (resultSummary(result) ?? durationLabel ?? status);
  const subtitle = toolSubtitle(toolName, input);
  const dotClass = pending
    ? "bg-running animate-pulse"
    : stopped
      ? "bg-muted-foreground"
      : isError
        ? "bg-warning"
        : "bg-success";
  const browsePage = isError ? null : browseToolPage(toolName, input, result);

  const evidenceCard = (
    <Collapsible open={open} onOpenChange={setOpen} className="text-studio-chat-ui">
      <div className="flex min-w-0 items-center gap-2">
        <CollapsibleTrigger className="group flex min-h-11 min-w-0 flex-1 items-center gap-2 rounded-sm text-left text-muted-foreground transition-colors hover:text-foreground focus:outline-none focus-visible:ring-2 focus-visible:ring-ring sm:min-h-0">
          <ChevronRightIcon className="size-3 shrink-0 text-text-muted transition-transform group-data-[state=open]:rotate-90" />
          {browsePage ? (
            <>
              {pending ? (
                <ChromeIcon className="size-3 shrink-0 animate-pulse opacity-60" />
              ) : (
                <ChromeIcon className="size-3 shrink-0 opacity-60" />
              )}
              <span className="shrink-0 text-studio-chat-title font-medium text-foreground">{title}</span>
              {browsePage.faviconUrl ? (
                <img
                  key={browsePage.faviconUrl}
                  src={browsePage.faviconUrl}
                  alt=""
                  referrerPolicy="no-referrer"
                  className="size-3 shrink-0 rounded-xs opacity-60"
                  onError={hideBrokenFavicon}
                />
              ) : null}
              <span className="min-w-0 flex-1 truncate text-studio-chat-title text-muted-foreground">
                {browsePage.title}
                {browsePage.domain ? <span className="ml-2 text-muted-foreground/80">{browsePage.domain}</span> : null}
              </span>
            </>
          ) : (
            <>
              <span aria-hidden className={["size-1.5 shrink-0 rounded-full", dotClass].join(" ")} />
              <span className="min-w-0 flex-1 truncate text-studio-chat-title">
                <span className="font-medium text-foreground">{title}</span>
                {subtitle ? <span className="ml-2 text-muted-foreground">{subtitle}</span> : null}
              </span>
            </>
          )}
          <span className="shrink-0 text-studio-chat-meta text-text-muted">{detail}</span>
          {elapsedLabel ? (
            <span className="shrink-0 text-studio-chat-meta text-text-muted">· {elapsedLabel}</span>
          ) : null}
        </CollapsibleTrigger>
        {personalConnection ? (
          <PersonalConnectionRing mark={personalConnection} appName={title} className="mr-1">
            <PersonalConnectionIcon kind={personalConnection.kind} />
          </PersonalConnectionRing>
        ) : null}
        {browsePage ? (
          <a
            href={browsePage.url}
            target="_blank"
            rel="noreferrer noopener"
            aria-label={`Open ${browsePage.domain ?? browsePage.title} in browser`}
            className="inline-flex min-h-11 shrink-0 items-center gap-1 rounded-sm text-studio-chat-meta text-muted-foreground hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring sm:min-h-0"
          >
            Open page <ExternalLinkIcon className="size-3" />
          </a>
        ) : null}
      </div>
      <CollapsibleContent>
        <div className="mt-2 min-w-0 space-y-2 pl-5">
          {open ? <StructuredEvidence toolName={toolName} input={input} result={result} /> : null}
          {result === undefined && pending ? <p className="text-text-muted italic">awaiting result...</p> : null}
        </div>
      </CollapsibleContent>
    </Collapsible>
  );
  if (!videoStudioHandoff) return evidenceCard;
  return (
    <div className="min-w-0 space-y-2">
      <VideoStudioHandoffCard handoff={videoStudioHandoff} />
      {evidenceCard}
    </div>
  );
});
