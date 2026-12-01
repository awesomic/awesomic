import { Archive, ArrowUpRight, BellOff, Circle, LogOut, MailOpen, PencilLine } from "lucide-react";
import type { ChatKind } from "@/api/chat-v1-types";
import {
  Archive02Icon,
  ArrowUpRight01Icon,
  CircleIcon,
  Logout01Icon,
  MailOpen01Icon,
  NotificationOff01Icon,
  PencilEdit02Icon,
} from "@/components/maia/hugeicons";
import { ChatPreview } from "@/components/recents/ChatPreview";
import { Button, Dialog, DialogContent, DialogTitle } from "@/components/ui";
import { cn } from "@/components/ui/cn";
import { ScopedIcon } from "@/components/ui/scoped-icon";
import { isChatV1Enabled } from "@/lib/chat-v1";
import { displayPaths } from "@/lib/display-paths";
import type { TaskArtifactPreview } from "@/lib/task-artifact-preview";
import { useAuthStore } from "@/stores/auth-store";
import { ArtifactPreviewFrame, useResolvedArtifactPreviewUrl } from "../GenerationCard";
import { BrandedPreviewPlaceholder } from "../preview-placeholder";
import { useMobileViewport } from "./use-mobile-viewport";

export interface MobileChatPeekProps {
  preview: TaskArtifactPreview | null;
  kind?: ChatKind | undefined;
  chat?: { id: string; title: string; kind: ChatKind } | undefined;
  onMute?: (() => void) | undefined;
  subtitle?: string | null | undefined;
  unread: boolean;
  onClose: () => void;
  onOpenChat: () => void;
  onRename?: (() => void) | undefined;
  onToggleRead: () => void;
  onArchive?: (() => void) | undefined;
  /** A group's stand-in for Archive: people chats are shared, so a member leaves instead. */
  onLeave?: (() => void) | undefined;
}

export function MobileChatPeek({
  preview,
  kind,
  chat,
  onMute,
  subtitle,
  unread,
  onClose,
  onOpenChat,
  onRename,
  onToggleRead,
  onArchive,
  onLeave,
}: MobileChatPeekProps) {
  const mobileViewport = useMobileViewport();
  const chatV1 = useAuthStore((s) => isChatV1Enabled(s.user));
  const resolvedPreviewUrl = useResolvedArtifactPreviewUrl(
    preview?.shouldUseLivePreview ? (preview.url ?? null) : null,
    preview?.shouldUseLivePreview ? (preview.agentSessionId ?? null) : null,
    preview?.previewVersion,
  );

  // A window widened past the phone breakpoint has the desktop rows back, and
  // the peek belongs to the mobile row it was pressed on.
  if ((!preview && !chat) || !mobileViewport) return null;
  const imageUrl = preview?.thumbnailUrl || preview?.lastGoodThumbnailUrl;
  const shownTitle = displayPaths(chat?.title ?? preview?.title ?? "Chat");

  const run = (action: () => void) => () => {
    onClose();
    action();
  };

  return (
    // The product's own dialog: it owns the scrim, Escape, the focus trap and
    // focus restoration, so nothing behind the peek can be reached by keyboard.
    <Dialog
      open
      onOpenChange={(next) => {
        if (!next) onClose();
      }}
    >
      <DialogContent
        showCloseButton={false}
        aria-describedby={undefined}
        className="flex! max-w-sm! flex-col gap-3! bg-transparent! p-0! ring-0!"
      >
        <DialogTitle className="sr-only">{shownTitle}</DialogTitle>
        {chatV1 ? (
          <div className="overflow-hidden rounded-2xl border border-border bg-card shadow-xl">
            <ChatPreview chatId={chat?.id ?? preview?.taskId ?? ""} kind={chat?.kind ?? kind} />
            <Button variant="ghost" className="min-h-11 w-full justify-between" onClick={run(onOpenChat)}>
              {shownTitle}
              <ScopedIcon lucide={ArrowUpRight} hugeicons={ArrowUpRight01Icon} className="size-4" />
            </Button>
          </div>
        ) : (
          <button
            type="button"
            onClick={run(onOpenChat)}
            className="relative w-full overflow-hidden rounded-2xl border border-border bg-card text-left shadow-xl"
          >
            <span className="relative block aspect-[4/3] w-full overflow-hidden bg-muted">
              {imageUrl ? (
                <img src={imageUrl} alt="" className="size-full object-cover" />
              ) : resolvedPreviewUrl ? (
                <ArtifactPreviewFrame
                  url={resolvedPreviewUrl}
                  title={shownTitle}
                  scale={0.35}
                  width="286%"
                  height="286%"
                />
              ) : (
                <BrandedPreviewPlaceholder
                  seed={preview?.taskId ?? "chat"}
                  contentKinds={preview?.previewContentKinds ?? []}
                />
              )}
            </span>
            <span className="flex items-center gap-2 px-3 py-2.5">
              <span className="min-w-0 flex-1">
                <span className="block truncate text-[15px] leading-5 font-medium text-foreground">{shownTitle}</span>
                {subtitle && (
                  <span className="block truncate text-[13px] leading-4 text-muted-foreground">{subtitle}</span>
                )}
              </span>
              <ScopedIcon
                lucide={ArrowUpRight}
                hugeicons={ArrowUpRight01Icon}
                className="size-4 shrink-0 text-muted-foreground"
              />
            </span>
          </button>
        )}
        <div className="cn-dropdown-menu-content relative w-full">
          {onRename && (
            <PeekAction
              icon={<ScopedIcon lucide={PencilLine} hugeicons={PencilEdit02Icon} />}
              label="Rename"
              onSelect={run(onRename)}
            />
          )}
          <PeekAction
            icon={
              unread ? (
                <ScopedIcon lucide={MailOpen} hugeicons={MailOpen01Icon} />
              ) : (
                <ScopedIcon lucide={Circle} hugeicons={CircleIcon} />
              )
            }
            label={unread ? "Mark as read" : "Mark as unread"}
            onSelect={run(onToggleRead)}
          />
          {onMute && (
            <PeekAction
              icon={<ScopedIcon lucide={BellOff} hugeicons={NotificationOff01Icon} />}
              label="Mute"
              onSelect={run(onMute)}
            />
          )}
          {onArchive && (
            <>
              <div className="cn-dropdown-menu-separator" />
              <PeekAction
                icon={<ScopedIcon lucide={Archive} hugeicons={Archive02Icon} />}
                label="Archive"
                destructive
                onSelect={run(onArchive)}
              />
            </>
          )}
          {onLeave && (
            <>
              <div className="cn-dropdown-menu-separator" />
              <PeekAction
                icon={<ScopedIcon lucide={LogOut} hugeicons={Logout01Icon} />}
                label="Leave group"
                destructive
                onSelect={run(onLeave)}
              />
            </>
          )}
        </div>
      </DialogContent>
    </Dialog>
  );
}

function PeekAction({
  icon,
  label,
  destructive = false,
  onSelect,
}: {
  icon: React.ReactNode;
  label: string;
  destructive?: boolean;
  onSelect: () => void;
}) {
  return (
    <button
      type="button"
      onClick={onSelect}
      data-variant={destructive ? "destructive" : "default"}
      className={cn(
        "cn-dropdown-menu-item flex w-full min-h-11! items-center text-sm! active:bg-accent",
        destructive && "text-destructive",
      )}
    >
      {icon}
      {label}
    </button>
  );
}
