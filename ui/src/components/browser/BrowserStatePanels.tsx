import {
  ArrowLeftIcon,
  ExternalLinkIcon,
  GlobeIcon,
  LoaderCircleIcon,
  PlugZapIcon,
  RotateCwIcon,
  ServerOffIcon,
  ShieldIcon,
} from "lucide-react";
import { useEffect, useState } from "react";
import { BROWSER_START_STAGES, type BrowserStartStage } from "../../lib/browser-contract";
import { openExternalUrl } from "../../lib/desktop-external-links";
import { Button, Empty, EmptyContent, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from "../ui";
import { cn } from "../ui/cn";
import { displayHost, isNewTabUrl } from "./browser-address";
import {
  BROWSER_COPY,
  BROWSER_STAGE_COPY,
  BROWSER_UNAVAILABLE_COPY,
  blockedHostCopy,
  blockedHostUrl,
  canRetryUnavailable,
  elapsedLabel,
  stageLine,
} from "./browser-view-state";

function useNow(active: boolean, intervalMs = 1000): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!active) return;
    const timer = setInterval(() => setNow(Date.now()), intervalMs);
    return () => clearInterval(timer);
  }, [active, intervalMs]);
  return now;
}

function OpenOutsideButton({ url, variant = "ghost" }: { url: string | null; variant?: "ghost" | "outline" }) {
  if (!url || isNewTabUrl(url)) return null;
  return (
    <Button size="sm" variant={variant} onClick={() => openExternalUrl(url)}>
      <ExternalLinkIcon />
      Open in your browser
    </Button>
  );
}

function PanelFrame({ children }: { children: React.ReactNode }) {
  return (
    <div className="flex min-h-0 flex-1 items-center justify-center overflow-auto bg-background px-6 phone:items-start phone:pt-20">
      <Empty className="max-w-md flex-none p-0 animate-fade-in">{children}</Empty>
    </div>
  );
}

/** The three start steps, the current one lit, the done ones filled. */
function StageSteps({ stage }: { stage: BrowserStartStage }) {
  const current = BROWSER_START_STAGES.indexOf(stage);
  return (
    <ol aria-label="Start progress" className="flex w-48 items-center gap-1.5">
      {BROWSER_START_STAGES.map((step, index) => (
        <li
          key={step}
          aria-current={index === current ? "step" : undefined}
          aria-label={BROWSER_STAGE_COPY[step]}
          className={cn(
            "h-1 flex-1 overflow-hidden rounded-full bg-muted transition-colors duration-500",
            index < current && "bg-primary",
          )}
        >
          {index === current && (
            <span className="block size-full animate-shimmer bg-gradient-to-r from-muted via-primary to-muted bg-[length:200%_100%]" />
          )}
        </li>
      ))}
    </ol>
  );
}

/** "Waking the project's computer…" → "Starting your browser…" → "Restoring your logins…", with honest time. */
export function BrowserStartingPanel({
  stage,
  startedAt,
  url,
}: {
  stage: BrowserStartStage;
  startedAt: number;
  url: string | null;
}) {
  const now = useNow(true);
  const elapsed = now - startedAt;
  const line = stageLine(stage, elapsed);
  const host = url ? displayHost(url) : "";
  return (
    <PanelFrame>
      <EmptyHeader>
        <EmptyMedia variant="icon" className="relative">
          <GlobeIcon className="size-5 text-muted-foreground" />
          <LoaderCircleIcon
            aria-hidden
            className="absolute -right-1 -bottom-1 size-4 animate-spin rounded-full bg-background p-0.5 text-primary"
          />
        </EmptyMedia>
        <EmptyTitle role="status" aria-live="polite" className="text-sm">
          {line.text}
        </EmptyTitle>
        <EmptyDescription className="tabular-nums">
          {host ? `Opening ${host} · ` : ""}
          {elapsedLabel(elapsed)}
          {line.slow && <span className="block text-foreground">{BROWSER_COPY.takingLonger}</span>}
        </EmptyDescription>
      </EmptyHeader>
      <EmptyContent className="items-center gap-4">
        <StageSteps stage={stage} />
        <OpenOutsideButton url={url} />
      </EmptyContent>
    </PanelFrame>
  );
}

/** The browser cannot run for this project right now, and why — in the person's words. */
export function BrowserUnavailablePanel({
  reason,
  url,
  onRetry,
}: {
  reason: keyof typeof BROWSER_UNAVAILABLE_COPY;
  url: string | null;
  onRetry: () => void;
}) {
  return (
    <PanelFrame>
      <EmptyHeader>
        <EmptyMedia variant="icon">
          <ServerOffIcon className="size-5 text-muted-foreground" />
        </EmptyMedia>
        <EmptyTitle className="text-sm">Can't open the browser here</EmptyTitle>
        <EmptyDescription>{BROWSER_UNAVAILABLE_COPY[reason]}</EmptyDescription>
      </EmptyHeader>
      <EmptyContent className="flex-row justify-center gap-2">
        {canRetryUnavailable(reason) && (
          <Button size="sm" onClick={onRetry}>
            <RotateCwIcon />
            Try again
          </Button>
        )}
        <OpenOutsideButton url={url} variant="outline" />
      </EmptyContent>
    </PanelFrame>
  );
}

/** The remote tab is not in the person's browser (closed elsewhere, or a teammate's tab). */
export function BrowserClosedPanel({
  url,
  onReopen,
  onNewTab,
}: {
  url: string | null;
  onReopen: (url: string) => void;
  onNewTab: () => void;
}) {
  const host = url && !isNewTabUrl(url) ? displayHost(url) : "";
  return (
    <PanelFrame>
      <EmptyHeader>
        <EmptyMedia variant="icon">
          <GlobeIcon className="size-5 text-muted-foreground" />
        </EmptyMedia>
        <EmptyTitle className="text-sm">{BROWSER_COPY.closed}</EmptyTitle>
        <EmptyDescription>{BROWSER_COPY.closedBody}</EmptyDescription>
      </EmptyHeader>
      <EmptyContent className="flex-row justify-center gap-2">
        {host && url ? (
          <Button size="sm" onClick={() => onReopen(url)}>
            Reopen {host}
          </Button>
        ) : (
          <Button size="sm" onClick={onNewTab}>
            Open a new tab
          </Button>
        )}
      </EmptyContent>
    </PanelFrame>
  );
}

/**
 * Over the page: the tab tried to load an address Awesomic keeps out of the
 * in-app browser (an Awesomic address, or a host that holds a project key).
 */
export function BrowserBlockedPanel({
  host,
  onGoBack,
  overlay = true,
}: {
  host: string;
  onGoBack: () => void;
  /** Over the page (true), or as the whole tab body when there is no page yet. */
  overlay?: boolean;
}) {
  const copy = blockedHostCopy(host);
  const outside = blockedHostUrl(host);
  const panel = (
    <PanelFrame>
      <EmptyHeader>
        <EmptyMedia variant="icon">
          <ShieldIcon className="size-5 text-muted-foreground" />
        </EmptyMedia>
        <EmptyTitle className="text-sm">{copy.title}</EmptyTitle>
        <EmptyDescription>{copy.body}</EmptyDescription>
      </EmptyHeader>
      <EmptyContent className="flex-row justify-center gap-2">
        {outside && (
          <Button size="sm" onClick={() => openExternalUrl(outside)}>
            <ExternalLinkIcon />
            Open in your browser
          </Button>
        )}
        <Button size="sm" variant="outline" onClick={onGoBack}>
          <ArrowLeftIcon />
          Go back
        </Button>
      </EmptyContent>
    </PanelFrame>
  );
  return (
    <div
      role="alert"
      data-browser-blocked={host}
      className={cn("flex min-h-0 flex-1", overlay && "absolute inset-0 z-10 bg-background")}
    >
      {panel}
    </div>
  );
}

/** Over the dimmed last frame: the page's process stopped. */
export function BrowserCrashedOverlay({ onReload }: { onReload: () => void }) {
  return (
    <div className="absolute inset-0 z-10 flex items-center justify-center bg-background/40 animate-fade-in">
      <div role="alert" className="flex items-center gap-3 rounded-xl border bg-popover px-4 py-3 text-sm shadow-lg">
        <span>{BROWSER_COPY.crashed}</span>
        <Button size="sm" onClick={onReload}>
          <RotateCwIcon />
          Reload
        </Button>
      </div>
    </div>
  );
}

/** A small pill over the dimmed frame while the stream is away; after the automatic tries, a Reconnect button. */
export function BrowserDisconnectedPill({ retryAt, onReconnect }: { retryAt: number | null; onReconnect: () => void }) {
  return (
    <div className="pointer-events-none absolute inset-x-0 top-3 z-10 flex justify-center animate-fade-in">
      <div
        role="status"
        className="pointer-events-auto flex items-center gap-2 rounded-full border bg-popover py-1 pr-1 pl-3 text-xs shadow-md"
      >
        <PlugZapIcon aria-hidden className="size-3.5 text-muted-foreground" />
        <span>{retryAt === null ? BROWSER_COPY.disconnected : BROWSER_COPY.reconnecting}</span>
        {retryAt === null ? (
          <Button size="xs" variant="secondary" className="rounded-full" onClick={onReconnect}>
            Reconnect
          </Button>
        ) : (
          <LoaderCircleIcon aria-hidden className="mr-1.5 size-3.5 animate-spin text-muted-foreground" />
        )}
      </div>
    </div>
  );
}

/** The host sends fewer frames because this connection fell behind. */
export function BrowserSlowNotice() {
  return (
    <div className="pointer-events-none absolute right-3 bottom-3 z-10 animate-fade-in rounded-full border bg-popover/95 px-3 py-1 text-xs text-muted-foreground shadow-sm">
      {BROWSER_COPY.slow}
    </div>
  );
}
