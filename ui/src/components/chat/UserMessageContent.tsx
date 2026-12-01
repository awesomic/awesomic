import { cva } from "class-variance-authority";
import { type MouseEvent, type ReactElement, useRef } from "react";
import { Link } from "react-router-dom";
import type { MessageCommentRef, PromptAttachment } from "../../api/agent-session";
import { buildDownloadUrl, buildStreamUrl } from "../../api/files";
import { useAppDirectoryRevision } from "../../hooks/use-app-identities";
import { isSvgAttachment, useSvgDataUrl } from "../../hooks/use-svg-data-url";
import { useTeamRoster } from "../../hooks/use-teammates";
import {
  type AgentFusionTextSegment,
  agentFusionMentionLabel,
  segmentAgentFusionMentions,
} from "../../lib/agent-fusion-ui";
import { type ChatMentionSegment, segmentChatMentions } from "../../lib/chat-mentions";
import { CHAT_SEARCH_BODY_DATA_ATTRIBUTE, CHAT_SEARCH_SKIP_DATA_ATTRIBUTE } from "../../lib/chat-search";
import { segmentAppMentions } from "../../lib/connected-app-tools";
import { previewTypeForPath } from "../../lib/preview-type";
import { extractTrendRemixReference } from "../../lib/trend-copy-prompt";
import { splitBareHttpUrls } from "../../lib/url-metadata";
import { AppLogo } from "../apps/AppLogo";
import { FolderIcon } from "../icons";
import { ChatPersonAvatar } from "../project/generation-byline";
import { AppChip } from "../prompt/AppChip";
import { ExploreAttachmentAtom } from "../prompt/ImageAttachmentControl";
import { useImageGallery } from "../shared/image-gallery";
import { Button } from "../ui/button";
import { cn } from "../ui/cn";
import { ChatFileCard, ChatFileCardInfo, FileKindIcon, fileKindLabel } from "./chat-file-card";
import {
  ChatImageGrid,
  type ChatImageLayout,
  ChatVideo,
  chatImageFrameVariants,
  chatImageLayoutFor,
  chatImagePlaceholderVariants,
  chatImageVariants,
  isChatVideo,
} from "./chat-image";
import { FaviconLink } from "./FaviconLink";

export interface UserMessageSkill {
  id: string;
  slug: string;
  name: string;
  insertAt?: number | undefined;
}

/** Installed MCP apps this turn was sent with. Apps carry no placement index,
 *  so they render as one row under the text rather than inline with it. */
export interface UserMessageApp {
  installationId: string;
  slug: string;
  displayName: string;
}

/** The prompt's own words: what the chat's search counts and marks (its chips opt out). */
const SEARCHED_PROMPT_TEXT = { [CHAT_SEARCH_BODY_DATA_ATTRIBUTE]: "" };

interface UserMessageContentProps {
  text: string;
  skills: readonly UserMessageSkill[];
  apps?: readonly UserMessageApp[];
  attachments?: readonly PromptAttachment[];
  comments?: readonly MessageCommentRef[];
  onCommentClick?: (commentId: string) => void;
  onFileClick?: (path: string) => void;
}

interface PlacedPromptAttachment {
  attachment: PromptAttachment;
  insertAt: number;
  attachmentIndex: number;
}

export function UserMessageContent({
  text,
  skills,
  apps = [],
  attachments = [],
  comments = [],
  onCommentClick,
  onFileClick,
}: UserMessageContentProps): ReactElement {
  const remix = extractTrendRemixReference(text);
  const visibleText = remix?.text ?? text;
  const orderedSkills = skills
    .filter((skill) => Number.isFinite(skill.insertAt))
    .sort((a, b) => (a.insertAt ?? 0) - (b.insertAt ?? 0));
  const placedAttachments: PlacedPromptAttachment[] = [];
  const unplacedAttachments: PromptAttachment[] = [];
  for (const [attachmentIndex, attachment] of attachments.entries()) {
    if (isValidAttachmentPlacement(attachment.insertAt, visibleText)) {
      placedAttachments.push({ attachment, insertAt: attachment.insertAt, attachmentIndex });
    } else {
      unplacedAttachments.push(attachment);
    }
  }
  const textNode = renderTextWithPlacedAttachments(visibleText, orderedSkills, placedAttachments, onFileClick);
  const imageAttachments = unplacedAttachments.filter((attachment) => attachment.type === "image");
  const fileAttachments = unplacedAttachments.filter((attachment) => attachment.type === "file");

  if (
    imageAttachments.length === 0 &&
    fileAttachments.length === 0 &&
    comments.length === 0 &&
    apps.length === 0 &&
    !remix
  ) {
    return textNode;
  }

  return (
    <div className="space-y-2">
      {textNode}
      {remix ? (
        <ExploreAttachmentAtom
          attachment={{
            kind: "project",
            ref: remix.id,
            title: remix.title ?? "Remixed project",
            preview: { kind: "none", url: null, poster: null },
            meta: { href: `/showcase/${remix.id}` },
          }}
        />
      ) : null}
      {apps.length > 0 && (
        <fieldset className="flex min-w-0 flex-wrap gap-1">
          <legend className="sr-only">Apps used in this message</legend>
          {apps.map((app) => (
            <AppChip key={app.installationId} app={app} />
          ))}
        </fieldset>
      )}
      {comments.length > 0 && (
        <fieldset className="flex min-w-0 flex-wrap gap-1.5">
          <legend className="sr-only">Referenced comments</legend>
          {comments.map((comment, index) => (
            <button
              key={comment.id}
              type="button"
              className="inline-flex max-w-full items-center gap-1 rounded-md border border-border bg-background px-2 py-1 text-studio-chat-meta text-muted-foreground hover:bg-muted hover:text-foreground phone:min-h-11 phone:px-3 phone:text-sm"
              onClick={() => onCommentClick?.(comment.id)}
              title={comment.text}
            >
              <span className="shrink-0 font-medium text-foreground">Comment {index + 1}</span>
              <span className="min-w-0 truncate">{comment.page}</span>
              {comment.viewport ? <span className="shrink-0 text-muted-foreground/70">{comment.viewport}</span> : null}
            </button>
          ))}
        </fieldset>
      )}
      {(imageAttachments.length > 0 || fileAttachments.length > 0) && (
        <MessageAttachmentGroup attachments={[...imageAttachments, ...fileAttachments]} onFileClick={onFileClick} />
      )}
    </div>
  );
}

export function MessageAttachmentGroup({
  attachments,
  onFileClick,
}: {
  attachments: readonly PromptAttachment[];
  onFileClick: ((path: string) => void) | undefined;
}): ReactElement {
  const images = attachments.filter((attachment) => attachment.type === "image");
  const nonImages = attachments.filter((attachment) => attachment.type === "file");
  const videos = nonImages.filter((attachment) => isChatVideo(attachment.name, attachment.mimeType));
  const files = nonImages.filter((attachment) => !isChatVideo(attachment.name, attachment.mimeType));
  const layout = chatImageLayoutFor(images.length, "compact");

  return (
    // Placed inside the prompt's text, the files are not text the chat's search counts.
    <fieldset className="min-w-0 space-y-2" {...{ [CHAT_SEARCH_SKIP_DATA_ATTRIBUTE]: "" }}>
      <legend className="sr-only">Attached files</legend>
      {images.length > 0 ? (
        <ChatImageGrid count={images.length}>
          {images.map((attachment) => (
            <MessageImageAttachment key={attachment.fileId} attachment={attachment} layout={layout} />
          ))}
        </ChatImageGrid>
      ) : null}
      {videos.map((attachment) => (
        <ChatVideo
          key={attachment.fileId}
          src={buildStreamUrl(attachment.fileId)}
          openUrl={buildDownloadUrl(attachment.fileId)}
          label={attachment.name}
          layout="compact"
        />
      ))}
      {files.length > 0 ? (
        <div className="grid max-w-full gap-1.5">
          {files.map((attachment) => (
            <MessageFileAttachment key={attachment.fileId} attachment={attachment} onFileClick={onFileClick} />
          ))}
        </div>
      ) : null}
    </fieldset>
  );
}

function MessageFileAttachment({
  attachment,
  onFileClick,
}: {
  attachment: Extract<PromptAttachment, { type: "file" }>;
  onFileClick: ((path: string) => void) | undefined;
}): ReactElement {
  const mimeType = attachment.mimeType ?? "";
  // The same file row an agent's file write draws; the whole row is the link.
  return (
    <a
      href={buildStreamUrl(attachment.fileId)}
      className="block min-w-0"
      onClick={(event) => handleFileAttachmentClick(event, attachment.workspacePath, onFileClick)}
    >
      <ChatFileCard icon={<FileKindIcon mimeType={mimeType} deleted={false} />} hoverable>
        <span className="min-w-0 flex-1">
          <ChatFileCardInfo name={attachment.name} meta={fileKindLabel(mimeType, false)} />
        </span>
      </ChatFileCard>
    </a>
  );
}

function handleFileAttachmentClick(
  event: MouseEvent<HTMLAnchorElement>,
  workspacePath: string | undefined,
  onFileClick: ((path: string) => void) | undefined,
): void {
  if (
    event.button !== 0 ||
    event.metaKey ||
    event.ctrlKey ||
    event.shiftKey ||
    event.altKey ||
    !onFileClick ||
    !workspacePath ||
    previewTypeForPath(workspacePath) === "none"
  ) {
    return;
  }

  event.preventDefault();
  onFileClick(workspacePath);
}

function MessageImageAttachment({
  attachment,
  layout,
}: {
  attachment: Extract<PromptAttachment, { type: "image" }>;
  layout: ChatImageLayout;
}): ReactElement {
  const triggerRef = useRef<HTMLButtonElement>(null);
  const streamUrl = buildStreamUrl(attachment.fileId);
  const isSvg = isSvgAttachment(attachment.mimeType, attachment.name);
  // SVG is served as octet-stream (never inline), so a direct <img src> can't
  // paint it — fetch the bytes and render a non-executing data: URL. Raster
  // images load straight from their URL.
  const { src: svgSrc, failed } = useSvgDataUrl(isSvg ? streamUrl : null);
  const imgSrc = isSvg ? svgSrc : streamUrl;
  const itemId = `attachment:${attachment.fileId}`;
  const gallery = useImageGallery(
    imgSrc
      ? [
          {
            id: itemId,
            url: imgSrc,
            name: attachment.name,
            downloadUrl: buildDownloadUrl(attachment.fileId),
            openInNewTabUrl: streamUrl,
            trigger: () => triggerRef.current,
          },
        ]
      : [],
    triggerRef,
  );

  if (!imgSrc) {
    return (
      <div
        className={cn(
          chatImagePlaceholderVariants({ layout }),
          "flex items-center justify-center bg-muted text-xs text-muted-foreground",
        )}
      >
        {failed ? "Preview unavailable" : "Loading…"}
      </div>
    );
  }

  return (
    <>
      <Button
        ref={triggerRef}
        type="button"
        variant="media"
        size="media"
        className={chatImageFrameVariants({ layout })}
        onClick={() => gallery.open(itemId)}
        aria-label={`Open ${attachment.name} preview`}
        aria-haspopup="dialog"
        title={attachment.name}
      >
        <img src={imgSrc} alt={attachment.name} className={chatImageVariants({ layout })} loading="lazy" />
        {attachment.mask ? (
          <span className="absolute bottom-1.5 left-1.5 rounded-full bg-background/80 px-1.5 py-0.5 text-xs text-muted-foreground backdrop-blur-sm">
            mask
          </span>
        ) : null}
      </Button>
      {gallery.viewer}
    </>
  );
}

function renderTextWithPlacedAttachments(
  text: string,
  orderedSkills: readonly UserMessageSkill[],
  placedAttachments: readonly PlacedPromptAttachment[],
  onFileClick: ((path: string) => void) | undefined,
): ReactElement {
  if (placedAttachments.length === 0) {
    return renderTextWithSkills(text, orderedSkills);
  }

  const items = [
    ...orderedSkills.map((skill, index) => ({
      kind: "skill" as const,
      insertAt: Math.max(0, Math.min(skill.insertAt ?? 0, text.length)),
      order: index,
      skill,
    })),
    ...placedAttachments.map((placement) => ({
      kind: "attachment" as const,
      insertAt: placement.insertAt,
      order: orderedSkills.length + placement.attachmentIndex,
      placement,
    })),
  ].sort((a, b) => a.insertAt - b.insertAt || a.order - b.order);

  const parts: ReactElement[] = [];
  let cursor = 0;
  for (let itemIndex = 0; itemIndex < items.length; itemIndex += 1) {
    const item = items[itemIndex];
    if (!item) continue;
    if (item.insertAt > cursor) {
      parts.push(
        <span key={`text-${cursor}-${item.insertAt}`}>
          {renderAgentFusionTextSegments(text.slice(cursor, item.insertAt), `text-${cursor}`)}
        </span>,
      );
    }
    if (item.kind === "skill") {
      parts.push(<SkillChip key={`skill-${item.skill.id}`} skill={item.skill} />);
    } else {
      const groupedAttachments = [item.placement.attachment];
      let groupedThroughIndex = itemIndex;
      for (let nextIndex = itemIndex + 1; nextIndex < items.length; nextIndex += 1) {
        const nextItem = items[nextIndex];
        if (!nextItem || nextItem.kind !== "attachment" || nextItem.insertAt !== item.insertAt) break;
        groupedAttachments.push(nextItem.placement.attachment);
        groupedThroughIndex = nextIndex;
      }
      parts.push(
        <MessageAttachmentGroup
          key={`attachments-${item.insertAt}-${item.placement.attachmentIndex}`}
          attachments={groupedAttachments}
          onFileClick={onFileClick}
        />,
      );
      itemIndex = groupedThroughIndex;
    }
    cursor = item.insertAt;
  }
  if (cursor < text.length) {
    parts.push(<span key="text-tail">{renderAgentFusionTextSegments(text.slice(cursor), "text-tail")}</span>);
  }

  return (
    <div className="whitespace-pre-wrap break-words" {...SEARCHED_PROMPT_TEXT}>
      {parts}
    </div>
  );
}

function renderTextWithSkills(text: string, orderedSkills: readonly UserMessageSkill[]): ReactElement {
  if (orderedSkills.length === 0) {
    return (
      <p className="whitespace-pre-wrap break-words" {...SEARCHED_PROMPT_TEXT}>
        {renderAgentFusionTextSegments(text, "text")}
      </p>
    );
  }

  const parts: ReactElement[] = [];
  let cursor = 0;
  for (const skill of orderedSkills) {
    const insertAt = Math.max(0, Math.min(skill.insertAt ?? 0, text.length));
    if (insertAt > cursor) {
      parts.push(
        <span key={`text-${skill.id}-${cursor}`}>
          {renderAgentFusionTextSegments(text.slice(cursor, insertAt), `text-${cursor}`)}
        </span>,
      );
    }
    parts.push(<SkillChip key={`skill-${skill.id}`} skill={skill} />);
    cursor = insertAt;
  }
  if (cursor < text.length) {
    parts.push(<span key="text-tail">{renderAgentFusionTextSegments(text.slice(cursor), "text-tail")}</span>);
  }

  return (
    <p className="whitespace-pre-wrap break-words" {...SEARCHED_PROMPT_TEXT}>
      {parts}
    </p>
  );
}

function isValidAttachmentPlacement(insertAt: unknown, text: string): insertAt is number {
  if (
    typeof insertAt !== "number" ||
    !Number.isFinite(insertAt) ||
    !Number.isInteger(insertAt) ||
    insertAt < 0 ||
    insertAt > text.length
  ) {
    return false;
  }
  if (insertAt === 0 || insertAt === text.length) return true;

  const previousCodeUnit = text.charCodeAt(insertAt - 1);
  const nextCodeUnit = text.charCodeAt(insertAt);
  return !(
    previousCodeUnit >= 0xd800 &&
    previousCodeUnit <= 0xdbff &&
    nextCodeUnit >= 0xdc00 &&
    nextCodeUnit <= 0xdfff
  );
}

function renderAgentFusionTextSegments(text: string, keyPrefix: string): Array<string | ReactElement> {
  // Project/teammate mention tokens first, so their names never read as `@agent` tags.
  return segmentChatMentions(text).flatMap(
    (segment, segmentIndex): Array<string | ReactElement> =>
      segment.kind === "mention"
        ? // biome-ignore lint/suspicious/noArrayIndexKey: segments are positional and never reorder
          [<ChatMentionPill key={`${keyPrefix}-chat-mention-${segmentIndex}`} segment={segment} />]
        : renderAgentFusionSegments(segment.text, `${keyPrefix}-${segmentIndex}`),
  );
}

function renderAgentFusionSegments(text: string, keyPrefix: string): Array<string | ReactElement> {
  return segmentAgentFusionMentions(text).flatMap(
    (segment, segmentIndex): Array<string | ReactElement> =>
      segment.kind === "mention"
        ? [<AgentFusionMention key={`${keyPrefix}-mention-${segment.index}`} segment={segment} />]
        : renderTextWithLinks(segment.text, `${keyPrefix}-${segmentIndex}`),
  );
}

function renderTextWithLinks(text: string, keyPrefix: string): Array<string | ReactElement> {
  return splitBareHttpUrls(text).map((segment, index) =>
    segment.kind === "url" ? (
      <FaviconLink key={`${keyPrefix}-link-${index}`} href={segment.text}>
        {segment.text}
      </FaviconLink>
    ) : (
      // biome-ignore lint/suspicious/noArrayIndexKey: segments are positional and never reorder
      <AppMentionText key={`${keyPrefix}-text-${index}`} text={segment.text} />
    ),
  );
}

/** Plain message text with each connected app it names shown as a logo chip. */
function AppMentionText({ text }: { text: string }): ReactElement {
  useAppDirectoryRevision();
  return (
    <>
      {segmentAppMentions(text).map((segment, index) =>
        segment.kind === "app" ? (
          <span
            // biome-ignore lint/suspicious/noArrayIndexKey: segments are positional and never reorder
            key={index}
            data-app-mention={segment.app.toolkit}
            className="inline-flex items-center gap-1 rounded-md bg-background px-1 align-bottom font-medium text-foreground"
          >
            <AppLogo name={segment.app.name} logoUrl={segment.app.logoUrl} size="xs" />
            {segment.text}
          </span>
        ) : (
          segment.text
        ),
      )}
    </>
  );
}

const chatMentionPillVariants = cva(
  "inline-flex max-w-full items-center gap-1 rounded-md border border-border bg-background pr-1 align-baseline font-medium leading-tight text-foreground hover:underline",
  {
    variants: {
      kind: {
        project: "pl-1",
        person: "pl-0.5",
      },
    },
  },
);

/** A tagged project (opens it) or teammate (opens their profile, shown with their avatar). */
function ChatMentionPill({ segment }: { segment: Extract<ChatMentionSegment, { kind: "mention" }> }): ReactElement {
  if (segment.mentionKind === "person") return <ChatMentionPersonPill userId={segment.id} typedName={segment.name} />;
  return (
    <Link
      to={`/projects/${segment.id}`}
      data-chat-mention="project"
      className={chatMentionPillVariants({ kind: "project" })}
    >
      <FolderIcon className="size-3.5 shrink-0 text-muted-foreground" />
      <span className="truncate">{segment.name}</span>
    </Link>
  );
}

/**
 * A tagged teammate. The roster's name and photo win over the name typed into the
 * token, so a hand-written `[@Ann](/u/<bob>)` still reads as Bob; someone off the
 * roster keeps the typed name and an initial.
 */
function ChatMentionPersonPill({ userId, typedName }: { userId: string; typedName: string }): ReactElement {
  const roster = useTeamRoster();
  const member = roster.find((person) => person.id.toLowerCase() === userId);
  const name = member?.name || typedName;
  return (
    <Link to={`/u/${userId}`} data-chat-mention="person" className={chatMentionPillVariants({ kind: "person" })}>
      <ChatPersonAvatar name={name} avatarUrl={member?.avatarUrl ?? null} className="size-4! text-xs" />
      <span className="truncate">{`@${name}`}</span>
    </Link>
  );
}

function AgentFusionMention({
  segment,
}: {
  segment: Extract<AgentFusionTextSegment, { kind: "mention" }>;
}): ReactElement {
  const tone =
    segment.provider === "claude"
      ? "border-warning/25 bg-warning/10 text-warning"
      : "border-info/25 bg-info/10 text-info";
  return (
    <span
      className={["inline rounded-sm border px-1 py-0.5 font-medium", tone].join(" ")}
      title={segment.model ? segment.text : undefined}
    >
      {agentFusionMentionLabel(segment)}
    </span>
  );
}

function SkillChip({ skill }: { skill: UserMessageSkill }): ReactElement {
  return (
    <span
      className="mx-1 inline-flex max-w-full items-center rounded-sm border border-border bg-background px-1.5 py-0.5 align-baseline text-studio-chat-meta font-medium text-foreground"
      title={`/${skill.slug}`}
      {...{ [CHAT_SEARCH_SKIP_DATA_ATTRIBUTE]: "" }}
    >
      <span className="truncate">{skill.name}</span>
    </span>
  );
}
