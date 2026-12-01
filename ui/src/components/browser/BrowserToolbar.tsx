import {
  ArrowLeftIcon,
  ArrowRightIcon,
  CopyIcon,
  ExternalLinkIcon,
  KeyRoundIcon,
  MoreHorizontalIcon,
  RotateCwIcon,
  XIcon,
} from "lucide-react";
import { type ReactNode, type RefObject, useRef, useState } from "react";
import {
  Badge,
  Button,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "../ui";
import { cn } from "../ui/cn";
import { type AddressFieldHandle, BrowserAddressField } from "./BrowserAddressField";
import { displayHost, isNewTabUrl } from "./browser-address";
import { ADDRESS_KEYSHORTCUTS, BROWSER_COPY, type BrowserControl } from "./browser-view-state";

/**
 * The address field's hint names its shortcut. It shows on hover only: while
 * the field has focus its suggestions sit where the hint would.
 */
function AddressHint({ children }: { children: ReactNode }) {
  const [open, setOpen] = useState(false);
  const wrapperRef = useRef<HTMLDivElement | null>(null);
  return (
    <Tooltip
      open={open}
      onOpenChange={(next) => setOpen(next && !wrapperRef.current?.contains(document.activeElement))}
    >
      <TooltipTrigger asChild>
        <div ref={wrapperRef} className="mx-1 flex min-w-0 flex-1">
          {children}
        </div>
      </TooltipTrigger>
      <TooltipContent side="bottom">
        Search or enter an address
        <span className="ml-1.5 text-muted-foreground">{BROWSER_COPY.addressShortcut}</span>
      </TooltipContent>
    </Tooltip>
  );
}

function ToolbarButton({
  label,
  disabled,
  onClick,
  children,
}: {
  label: string;
  disabled?: boolean;
  onClick: () => void;
  children: ReactNode;
}) {
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <Button
          variant="ghost"
          size="icon-sm"
          aria-label={label}
          disabled={disabled}
          onClick={onClick}
          className="app-region-no-drag text-muted-foreground hover:text-foreground"
        >
          {children}
        </Button>
      </TooltipTrigger>
      <TooltipContent side="bottom">{label}</TooltipContent>
    </Tooltip>
  );
}

/** Who drives the tab, and the one action that changes it. */
function BrowserControlBadge({
  control,
  onTakeOver,
  onGiveBack,
}: {
  control: BrowserControl;
  onTakeOver: () => void;
  onGiveBack: () => void;
}) {
  if (control === "none") return null;
  if (control === "agent")
    return (
      <div className="app-region-no-drag flex shrink-0 items-center gap-1.5 animate-fade-in">
        <Badge variant="info" className="gap-1.5">
          <span aria-hidden className="relative flex size-1.5">
            <span className="absolute inline-flex size-full animate-ping rounded-full bg-current opacity-60" />
            <span className="relative inline-flex size-1.5 rounded-full bg-current" />
          </span>
          <span className="hidden sm:inline">{BROWSER_COPY.agentDriving}</span>
          <span className="sm:hidden">Agent</span>
        </Badge>
        <Button size="xs" variant="outline" onClick={onTakeOver}>
          Take over
        </Button>
      </div>
    );
  return (
    <div className="app-region-no-drag flex shrink-0 items-center gap-1.5 animate-fade-in">
      <Badge variant="secondary" className="hidden sm:inline-flex">
        {BROWSER_COPY.userInControl}
      </Badge>
      <Button size="xs" variant="ghost" onClick={onGiveBack}>
        Let agent continue
      </Button>
    </div>
  );
}

/**
 * The browser tab's top bar: back, forward, reload or stop, the address field,
 * who is driving, and a menu for the rest. Every control is outside the
 * desktop window's drag region, and nothing sits in its top 8 px.
 */
export function BrowserToolbar({
  projectId,
  url,
  loading,
  canGoBack,
  canGoForward,
  connected,
  control,
  addressRef,
  leading,
  onHistory,
  onNavigate,
  onTakeOver,
  onGiveBack,
  onSaveLogin,
  onOpenOutside,
  onCopyAddress,
}: {
  projectId: string;
  url: string;
  loading: boolean;
  canGoBack: boolean;
  canGoForward: boolean;
  connected: boolean;
  control: BrowserControl;
  addressRef: RefObject<AddressFieldHandle | null>;
  /** The phone's tab switcher sits before the controls. */
  leading?: ReactNode;
  onHistory: (action: "back" | "forward" | "reload" | "stop") => void;
  onNavigate: (url: string) => void;
  onTakeOver: () => void;
  onGiveBack: () => void;
  onSaveLogin: () => void;
  onOpenOutside: () => void;
  onCopyAddress: () => void;
}) {
  const blank = isNewTabUrl(url);
  const site = displayHost(url);
  return (
    <div className="relative flex h-11 shrink-0 items-center gap-0.5 border-b border-border bg-background px-1.5 pt-0.5">
      {leading}
      <ToolbarButton label="Back" disabled={!connected || !canGoBack} onClick={() => onHistory("back")}>
        <ArrowLeftIcon />
      </ToolbarButton>
      <ToolbarButton label="Forward" disabled={!connected || !canGoForward} onClick={() => onHistory("forward")}>
        <ArrowRightIcon />
      </ToolbarButton>
      {loading && !blank ? (
        <ToolbarButton label="Stop" disabled={!connected} onClick={() => onHistory("stop")}>
          <XIcon />
        </ToolbarButton>
      ) : (
        <ToolbarButton label="Reload" disabled={!connected || blank} onClick={() => onHistory("reload")}>
          <RotateCwIcon />
        </ToolbarButton>
      )}
      <AddressHint>
        <BrowserAddressField
          projectId={projectId}
          url={url}
          disabled={!connected}
          onNavigate={onNavigate}
          handleRef={addressRef}
          keyShortcuts={ADDRESS_KEYSHORTCUTS}
          className="min-w-0 flex-1"
        />
      </AddressHint>
      <BrowserControlBadge control={control} onTakeOver={onTakeOver} onGiveBack={onGiveBack} />
      {/* Who drives the tab is announced when it changes: the agent starting, or the person taking over. */}
      <span aria-live="polite" className="sr-only">
        {control === "agent" ? BROWSER_COPY.agentDriving : control === "user" ? BROWSER_COPY.userInControl : ""}
      </span>
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <Button
            variant="ghost"
            size="icon-sm"
            aria-label="More"
            className="app-region-no-drag text-muted-foreground hover:text-foreground"
          >
            <MoreHorizontalIcon />
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end" className="w-56">
          <DropdownMenuItem disabled={blank || !connected} onSelect={onSaveLogin}>
            <KeyRoundIcon />
            <span className="truncate">{site ? `Save login for ${site}…` : "Save login…"}</span>
          </DropdownMenuItem>
          <DropdownMenuSeparator />
          <DropdownMenuItem disabled={blank} onSelect={onOpenOutside}>
            <ExternalLinkIcon />
            Open in your browser
          </DropdownMenuItem>
          <DropdownMenuItem disabled={blank} onSelect={onCopyAddress}>
            <CopyIcon />
            Copy page address
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
      {/* The page is loading: a thin line sweeps along the bar's bottom edge. */}
      <div
        aria-hidden
        className={cn(
          "pointer-events-none absolute inset-x-0 -bottom-px h-0.5 overflow-hidden transition-opacity duration-300",
          loading ? "opacity-100" : "opacity-0",
        )}
      >
        <div className="size-full animate-shimmer bg-gradient-to-r from-transparent via-primary to-transparent bg-[length:40%_100%] bg-no-repeat" />
      </div>
    </div>
  );
}
