import { Ban, Flag } from "lucide-react";
import { type ReactNode, useEffect, useId, useState } from "react";
import { toast } from "sonner";
import { ApiError } from "@/api/client";
import {
  CONTENT_REPORT_NOTE_MAX_CHARS,
  CONTENT_REPORT_REASONS,
  type ContentReportReason,
  type ContentReportTarget,
  submitContentReport,
} from "@/api/content-reports";
import { type BlockableTarget, blockCreator, isBlockableTarget } from "@/api/user-blocks";
import { MoreHorizontalIcon } from "@/components/icons";
import {
  Button,
  ConfirmDialog,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
  Label,
  RadioGroup,
  RadioGroupItem,
  Textarea,
} from "@/components/ui";
import { isNativeShell } from "@/lib/runtime-platform";
import { useAuthStore } from "@/stores/auth-store";
import { useGalleryStore } from "@/stores/gallery-store";

export const REPORT_SUBMITTED_TOAST = "Thanks — our team will review this report.";
export const BLOCK_CONFIRM_DESCRIPTION = "You won't see their work in Trends or on their profile.";

export interface BlockCreatorOption {
  /** The creator's public name; null when their profile is private. */
  creatorName: string | null;
  /** Runs after the block is saved, e.g. to leave a page that is now hidden. */
  onBlocked?: (() => void) | undefined;
}

interface ReportContentButtonProps {
  target: ContentReportTarget;
  /** The content's owner when the page knows it; the owner never sees Report. */
  ownerId?: string | null | undefined;
  /** The page already knows the viewer owns this content. */
  ownView?: boolean | undefined;
  /** Icon-only trigger for crowded top bars. */
  iconOnly?: boolean | undefined;
  className?: string | undefined;
  /**
   * The work has a creator the viewer may block. In the iOS app, Report and
   * Block creator then share one ⋯ menu; the web keeps the plain Report button.
   */
  block?: BlockCreatorOption | undefined;
}

/**
 * Report another user's public work (App Review guideline 1.2). Signed-out
 * viewers do not see the action: reports need an account, and the API is
 * authenticated so anonymous reports cannot flood the team queue.
 */
export function ReportContentButton({
  target,
  ownerId,
  ownView,
  iconOnly,
  className,
  block,
}: ReportContentButtonProps) {
  const viewerId = useAuthStore((state) => state.user?.id ?? null);
  const [open, setOpen] = useState(false);

  if (!viewerId || ownView || (ownerId && ownerId === viewerId)) return null;

  if (block && isBlockableTarget(target) && isNativeShell()) {
    return (
      <ContentActionsMenu
        target={target}
        block={block}
        className={className}
        onReport={() => setOpen(true)}
        reportDialog={<ReportContentDialog target={target} open={open} onOpenChange={setOpen} />}
      />
    );
  }

  return (
    <>
      <Button
        type="button"
        variant={iconOnly ? "ghost" : "outline"}
        size={iconOnly ? "icon-sm" : "sm"}
        aria-label={iconOnly ? "Report" : undefined}
        title="Report"
        className={className}
        onClick={() => setOpen(true)}
      >
        <Flag className="size-3.5" />
        {iconOnly ? null : "Report"}
      </Button>
      <ReportContentDialog target={target} open={open} onOpenChange={setOpen} />
    </>
  );
}

/** The iOS ⋯ menu: Report and Block creator, with a confirm before the block. */
function ContentActionsMenu({
  target,
  block,
  className,
  onReport,
  reportDialog,
}: {
  target: BlockableTarget;
  block: BlockCreatorOption;
  className?: string | undefined;
  onReport: () => void;
  reportDialog: ReactNode;
}) {
  const [confirmOpen, setConfirmOpen] = useState(false);
  const name = block.creatorName?.trim() || null;

  async function confirmBlock() {
    try {
      await blockCreator(target);
    } catch (error) {
      // The API's own message, like other failed requests in the app.
      toast.error(error instanceof Error ? error.message : String(error));
      return;
    }
    // Cached Trends lists still hold the creator's work; drop them so every view refetches,
    // including Explore Featured, which stays mounted under the item popup.
    useGalleryStore.getState().forgetPublicLists();
    toast.success(name ? `Blocked ${name}` : "Creator blocked");
    block.onBlocked?.();
  }

  return (
    <>
      {/* Non-modal so the sheet opened from an item can take focus as the menu closes. */}
      <DropdownMenu modal={false}>
        <DropdownMenuTrigger asChild>
          <Button type="button" variant="ghost" size="icon-sm" aria-label="More actions" className={className}>
            <MoreHorizontalIcon className="size-4" />
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end" className="min-w-44">
          <DropdownMenuItem onSelect={onReport}>
            <Flag className="size-4" />
            Report
          </DropdownMenuItem>
          <DropdownMenuItem variant="destructive" onSelect={() => setConfirmOpen(true)}>
            <Ban className="size-4" />
            Block creator
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
      {reportDialog}
      <ConfirmDialog
        open={confirmOpen}
        onOpenChange={setConfirmOpen}
        title={`Block ${name ?? "this creator"}?`}
        description={BLOCK_CONFIRM_DESCRIPTION}
        confirmLabel="Block"
        destructive
        onConfirm={() => void confirmBlock()}
      />
    </>
  );
}

/** The reason sheet behind every Report entry, opened by its owner. */
export function ReportContentDialog({
  target,
  open,
  onOpenChange,
}: {
  target: ContentReportTarget;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const [reason, setReason] = useState<ContentReportReason | "">("");
  const [note, setNote] = useState("");
  const [sending, setSending] = useState(false);
  const noteId = useId();

  // Every opening starts from a blank form.
  useEffect(() => {
    if (open) return;
    setReason("");
    setNote("");
  }, [open]);

  function changeOpen(next: boolean) {
    if (sending) return;
    onOpenChange(next);
  }

  async function submit() {
    if (!reason || sending) return;
    setSending(true);
    try {
      await submitContentReport({ target, reason, note });
      toast.success(REPORT_SUBMITTED_TOAST);
      setSending(false);
      onOpenChange(false);
    } catch (error) {
      setSending(false);
      toast.error(reportErrorMessage(error));
    }
  }

  return (
    <Dialog open={open} onOpenChange={changeOpen}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>{target.type === "agent_message" ? "Report this response" : "Report this content"}</DialogTitle>
          <DialogDescription>
            {target.type === "agent_message"
              ? "Tell us what's wrong with this AI response. Our team will review it."
              : "Tell us what's wrong. The creator won't see who reported it."}
          </DialogDescription>
        </DialogHeader>
        <RadioGroup
          value={reason}
          onValueChange={(value) => setReason(value as ContentReportReason)}
          aria-label="Reason"
          className="gap-2.5"
        >
          {CONTENT_REPORT_REASONS.map((option) => (
            <Label key={option.value} className="flex cursor-pointer items-center gap-2.5 font-normal">
              <RadioGroupItem value={option.value} />
              {option.label}
            </Label>
          ))}
        </RadioGroup>
        <div className="flex flex-col gap-1.5">
          <Label htmlFor={noteId}>Details (optional)</Label>
          <Textarea
            id={noteId}
            value={note}
            maxLength={CONTENT_REPORT_NOTE_MAX_CHARS}
            onChange={(event) => setNote(event.target.value)}
            placeholder="Add anything that helps our team review it"
            rows={3}
          />
          <p className="text-right text-xs text-muted-foreground">
            {note.length}/{CONTENT_REPORT_NOTE_MAX_CHARS}
          </p>
        </div>
        <DialogFooter>
          <Button type="button" variant="outline" disabled={sending} onClick={() => changeOpen(false)}>
            Cancel
          </Button>
          <Button type="button" disabled={!reason || sending} onClick={() => void submit()}>
            {sending ? "Sending…" : "Send report"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function reportErrorMessage(error: unknown): string {
  if (error instanceof ApiError && error.status === 404) return "This content is no longer available.";
  if (error instanceof ApiError && error.status === 400 && error.message) return error.message;
  return "Couldn't send your report. Try again.";
}
