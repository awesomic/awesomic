import { ArrowDown, ArrowUp, MoreHorizontal, Pencil, Plus, Power, RefreshCw, ShieldAlert, Trash2 } from "lucide-react";
import { type ReactElement, useEffect, useId, useRef, useState } from "react";
import type {
  ProviderAccountMoveDirection,
  ProviderSubscriptionAccount,
  ProviderSubscriptionAccountUsage,
  ProviderSubscriptionProvider,
} from "../../api/provider-subscriptions";
import { CREDITS_NAME, HOSTING_COPY } from "../../lib/credits-name";
import { ClaudeCodeIcon, CodexIcon } from "../icons";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  Badge,
  Button,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
  Input,
  Item,
  ItemActions,
  ItemContent,
  ItemDescription,
  ItemTitle,
  Label,
} from "../ui";
import { ProviderAccountUsage } from "./ProviderAccountUsage";
import { PROVIDER_LABELS, PROVIDER_STATUS_LABELS, providerAccountHint } from "./provider-subscription-ui";

function AccountStatusBadge({ account }: { account: ProviderSubscriptionAccount }): ReactElement {
  const variant = account.status === "ready" ? "success" : account.status === "attention" ? "warning" : "neutral";
  return (
    <Badge variant={variant} size="sm">
      {PROVIDER_STATUS_LABELS[account.status as keyof typeof PROVIDER_STATUS_LABELS]}
    </Badge>
  );
}

function RenameAccountDialog({
  account,
  open,
  onOpenChange,
  onRename,
}: {
  account: ProviderSubscriptionAccount;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onRename: (label: string) => Promise<boolean>;
}): ReactElement {
  const inputId = useId();
  const [label, setLabel] = useState(account.label);
  const [busy, setBusy] = useState(false);
  const save = async () => {
    const trimmed = label.trim();
    if (!trimmed) return;
    setBusy(true);
    try {
      if (await onRename(trimmed)) onOpenChange(false);
    } finally {
      setBusy(false);
    }
  };
  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (busy && !next) return;
        if (next) setLabel(account.label);
        onOpenChange(next);
      }}
    >
      <DialogContent className="sm:max-w-sm" showCloseButton={!busy}>
        <DialogHeader>
          <DialogTitle>Rename account</DialogTitle>
          <DialogDescription>
            Use a private label such as Work or Personal. Collaborators never see it.
          </DialogDescription>
        </DialogHeader>
        <div className="space-y-2">
          <Label htmlFor={inputId}>Account label</Label>
          <Input
            id={inputId}
            value={label}
            maxLength={80}
            autoFocus
            onChange={(event) => setLabel(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Enter") void save();
            }}
          />
        </div>
        <DialogFooter>
          <Button type="button" variant="outline" onClick={() => onOpenChange(false)}>
            Cancel
          </Button>
          <Button type="button" disabled={!label.trim() || busy} onClick={save}>
            Save label
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function DisconnectDialog({
  account,
  open,
  onOpenChange,
  onDisconnect,
}: {
  account: ProviderSubscriptionAccount;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onDisconnect: () => Promise<boolean>;
}): ReactElement {
  const [busy, setBusy] = useState(false);
  const guidanceUrl =
    account.provider === "claude"
      ? "https://support.anthropic.com/en/articles/10310342-how-do-i-log-out-of-all-active-sessions"
      : "https://help.openai.com/en/articles/20001257-managing-active-sessions-in-chatgpt";
  const disconnect = async () => {
    setBusy(true);
    try {
      if (await onDisconnect()) onOpenChange(false);
    } finally {
      setBusy(false);
    }
  };
  return (
    <AlertDialog open={open} onOpenChange={(next) => !busy && onOpenChange(next)}>
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>Disconnect {account.label}?</AlertDialogTitle>
          <AlertDialogDescription className="space-y-3">
            <span className="block">
              Awesomic stops new use immediately and deletes the stored{" "}
              {account.connectionKind === "custom_proxy" ? "proxy token" : "login"}. An active turn is cancelled and
              cleaned up on a best-effort basis.
            </span>
            {account.connectionKind === "custom_proxy" ? (
              <span className="block">
                If you suspect exposure, also rotate the token on your proxy. Disconnecting here cannot invalidate a
                copy already taken.
              </span>
            ) : (
              <span className="block">
                If you suspect exposure, also{" "}
                <a
                  className="font-medium text-foreground underline"
                  href={guidanceUrl}
                  target="_blank"
                  rel="noreferrer"
                >
                  revoke the provider session
                </a>
                . Disconnecting here cannot invalidate a copy already taken.
              </span>
            )}
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel disabled={busy}>Keep account</AlertDialogCancel>
          <AlertDialogAction
            variant="destructive"
            disabled={busy}
            onClick={(event) => {
              event.preventDefault();
              void disconnect();
            }}
          >
            Disconnect
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}

function AccountRow({
  account,
  index,
  count,
  inUse,
  busy,
  blocked,
  disconnectOnly,
  connectionEnabled,
  usage,
  usageUnavailable,
  onMove,
  onRename,
  onToggle,
  onReconnect,
  onReviewTerms,
  onDisconnect,
}: {
  account: ProviderSubscriptionAccount;
  index: number;
  count: number;
  /** The server names this account as the one the next turn runs on. */
  inUse: boolean;
  busy: boolean;
  blocked: boolean;
  disconnectOnly: boolean;
  connectionEnabled: boolean;
  usage: ProviderSubscriptionAccountUsage | null;
  usageUnavailable: boolean;
  onMove: (direction: ProviderAccountMoveDirection) => Promise<void>;
  onRename: (label: string) => Promise<boolean>;
  onToggle: () => Promise<boolean>;
  onReconnect: () => void;
  onReviewTerms: () => void;
  onDisconnect: () => Promise<boolean>;
}): ReactElement {
  const hint = providerAccountHint(account, { blocked, disconnectOnly });
  const isProxy = account.connectionKind === "custom_proxy";
  const canReconnect = hint.action === "reconnect" && !isProxy && !disconnectOnly;
  const upRef = useRef<HTMLButtonElement>(null);
  const downRef = useRef<HTMLButtonElement>(null);
  const manageRef = useRef<HTMLButtonElement>(null);
  const focusAfterMoveRef = useRef<ProviderAccountMoveDirection | null>(null);
  const [renameOpen, setRenameOpen] = useState(false);
  const [disconnectOpen, setDisconnectOpen] = useState(false);
  const closeRowDialog = (setOpen: (open: boolean) => void, open: boolean) => {
    setOpen(open);
    if (!open) window.requestAnimationFrame(() => manageRef.current?.focus());
  };

  useEffect(() => {
    if (index < 0) return;
    const direction = focusAfterMoveRef.current;
    if (!direction) return;
    focusAfterMoveRef.current = null;
    const preferred = direction === "up" ? upRef.current : downRef.current;
    const fallback = direction === "up" ? downRef.current : upRef.current;
    window.requestAnimationFrame(() => {
      const target = preferred?.disabled ? fallback : preferred;
      if (!target || target.getClientRects().length === 0) manageRef.current?.focus();
      else target.focus();
    });
  }, [index]);

  const move = async (direction: ProviderAccountMoveDirection) => {
    focusAfterMoveRef.current = direction;
    await onMove(direction);
  };
  return (
    <Item asChild className="min-h-11 items-start gap-2! p-0! pt-3! first:pt-0!">
      <li>
        <span aria-hidden="true" className="w-4 shrink-0 text-right text-xs font-medium text-muted-foreground">
          {index + 1}
        </span>
        <ItemContent>
          <ItemTitle className="flex-wrap">
            <span className="truncate text-sm font-medium text-foreground">{account.label}</span>
            <AccountStatusBadge account={account} />
            {inUse && (
              <Badge variant="info" size="sm">
                In use
              </Badge>
            )}
            {isProxy && (
              <Badge variant="outline" size="sm">
                Custom proxy
              </Badge>
            )}
          </ItemTitle>
          {isProxy && <ItemDescription className="line-clamp-none break-all">{account.proxyBaseUrl}</ItemDescription>}
          <ItemDescription className="mt-1 line-clamp-none">{hint.message}</ItemDescription>
          <ItemDescription className="mt-1 line-clamp-none">
            {isProxy ? HOSTING_COPY.proxyAccountRuns : HOSTING_COPY.subscriptionAccountRuns}
          </ItemDescription>
          <ProviderAccountUsage
            accountId={account.id}
            connectionKind={account.connectionKind}
            usage={usage}
            unavailable={usageUnavailable}
          />
          {hint.action === "review" && !disconnectOnly && (
            <Button className="mt-2" type="button" size="sm" variant="outline" disabled={busy} onClick={onReviewTerms}>
              <ShieldAlert /> Review updated terms
            </Button>
          )}
          {canReconnect && (
            <Button
              className="mt-2"
              type="button"
              size="sm"
              variant="outline"
              disabled={busy || !connectionEnabled}
              onClick={onReconnect}
            >
              <RefreshCw /> Reconnect
            </Button>
          )}
        </ItemContent>
        {!disconnectOnly && (
          <ItemActions className="hidden sm:flex">
            <Button
              ref={upRef}
              type="button"
              size="icon-sm"
              variant="ghost"
              aria-label={`Move ${account.label} up`}
              disabled={busy || index === 0}
              onClick={() => void move("up")}
            >
              <ArrowUp />
            </Button>
            <Button
              ref={downRef}
              type="button"
              size="icon-sm"
              variant="ghost"
              aria-label={`Move ${account.label} down`}
              disabled={busy || index === count - 1}
              onClick={() => void move("down")}
            >
              <ArrowDown />
            </Button>
          </ItemActions>
        )}
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button
              ref={manageRef}
              type="button"
              size="icon-sm"
              variant="ghost"
              aria-label={`Manage ${account.label}`}
              disabled={busy}
            >
              <MoreHorizontal />
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end" className="!min-w-44">
            {!disconnectOnly && (
              <>
                <DropdownMenuItem className="sm:hidden" disabled={index === 0} onSelect={() => void move("up")}>
                  <ArrowUp /> Move up
                </DropdownMenuItem>
                <DropdownMenuItem
                  className="sm:hidden"
                  disabled={index === count - 1}
                  onSelect={() => void move("down")}
                >
                  <ArrowDown /> Move down
                </DropdownMenuItem>
                <DropdownMenuItem onSelect={() => setRenameOpen(true)}>
                  <Pencil /> Rename
                </DropdownMenuItem>
              </>
            )}
            {!disconnectOnly && (account.status === "ready" || account.status === "disabled") && (
              <DropdownMenuItem onSelect={() => void onToggle()}>
                <Power />
                {account.status === "disabled" ? "Enable" : "Disable"}
              </DropdownMenuItem>
            )}
            {account.status === "attention" && canReconnect && (
              <DropdownMenuItem
                disabled={!connectionEnabled}
                onSelect={() => {
                  manageRef.current?.focus();
                  window.requestAnimationFrame(onReconnect);
                }}
              >
                <RefreshCw /> Reconnect
              </DropdownMenuItem>
            )}
            {!disconnectOnly && <DropdownMenuSeparator />}
            <DropdownMenuItem variant="destructive" onSelect={() => setDisconnectOpen(true)}>
              <Trash2 /> Disconnect
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
        <RenameAccountDialog
          account={account}
          open={renameOpen}
          onOpenChange={(open) => closeRowDialog(setRenameOpen, open)}
          onRename={onRename}
        />
        <DisconnectDialog
          account={account}
          open={disconnectOpen}
          onOpenChange={(open) => closeRowDialog(setDisconnectOpen, open)}
          onDisconnect={onDisconnect}
        />
      </li>
    </Item>
  );
}

export function ProviderAccountGroup({
  provider,
  accounts,
  usageByAccountId,
  usageResolved,
  usageUnavailable,
  inUseAccountId,
  providerToggleEnabled,
  disconnectOnly,
  connectionEnabled,
  busy,
  onAdd,
  onMove,
  onRename,
  onToggle,
  onReconnect,
  onReviewTerms,
  onDisconnect,
}: {
  provider: ProviderSubscriptionProvider;
  accounts: ProviderSubscriptionAccount[];
  usageByAccountId: ReadonlyMap<string, ProviderSubscriptionAccountUsage>;
  usageResolved: boolean;
  usageUnavailable: boolean;
  /**
   * The account the next turn on this provider runs on, as the server picks it
   * (`/provider-subscription-eligibility`): an id, null for the default payer (`CREDITS_NAME`), or
   * undefined while unknown.
   */
  inUseAccountId: string | null | undefined;
  providerToggleEnabled: boolean;
  /** The team blocks this provider: show its stored accounts so they can be disconnected, nothing more. */
  disconnectOnly: boolean;
  connectionEnabled: boolean;
  busy: boolean;
  onAdd: () => void;
  onMove: (account: ProviderSubscriptionAccount, direction: ProviderAccountMoveDirection) => Promise<void>;
  onRename: (account: ProviderSubscriptionAccount, label: string) => Promise<boolean>;
  onToggle: (account: ProviderSubscriptionAccount) => Promise<boolean>;
  onReconnect: (account: ProviderSubscriptionAccount) => void;
  onReviewTerms: (account: ProviderSubscriptionAccount) => void;
  onDisconnect: (account: ProviderSubscriptionAccount) => Promise<boolean>;
}): ReactElement {
  const Icon = provider === "claude" ? ClaudeCodeIcon : CodexIcon;
  const blocked = disconnectOnly || !providerToggleEnabled;
  // Turns cannot run on a blocked provider at all, so credits are not "in use" there either.
  const creditsInUse = inUseAccountId === null && !blocked;
  return (
    <section aria-labelledby={`${provider}-accounts-heading`} className="space-y-3 rounded-md border border-border p-3">
      <div className="flex items-center justify-between gap-3">
        <div className="flex items-center gap-2">
          <Icon className="size-4 shrink-0 rounded-sm" />
          <h3
            id={`${provider}-accounts-heading`}
            tabIndex={-1}
            className="rounded-sm text-sm font-medium text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          >
            {PROVIDER_LABELS[provider]}
          </h3>
        </div>
        <span className="text-xs text-muted-foreground">
          {accounts.length} {accounts.length === 1 ? "account" : "accounts"}
        </span>
      </div>
      {disconnectOnly ? (
        <div
          role="status"
          className="rounded-md border border-warning/30 bg-warning/10 px-3 py-2 text-xs leading-5 text-foreground"
        >
          Your team doesn't allow {PROVIDER_LABELS[provider]}. These accounts are not used for turns; you can still
          disconnect them.
        </div>
      ) : (
        !providerToggleEnabled && (
          <div
            role="status"
            className="rounded-md border border-warning/30 bg-warning/10 px-3 py-2 text-xs leading-5 text-foreground"
          >
            {PROVIDER_LABELS[provider]} is turned off in Available models. These accounts stay manageable but are not
            used for turns.
          </div>
        )
      )}
      <ol
        aria-label={`${PROVIDER_LABELS[provider]} subscription accounts`}
        className="flex w-full flex-col empty:hidden"
      >
        {accounts.map((account, index) => (
          <AccountRow
            key={account.id}
            account={account}
            index={index}
            count={accounts.length}
            inUse={!blocked && account.id === inUseAccountId}
            busy={busy}
            blocked={blocked}
            disconnectOnly={disconnectOnly}
            connectionEnabled={connectionEnabled}
            usage={usageByAccountId.get(account.id) ?? null}
            usageUnavailable={usageUnavailable || (usageResolved && !usageByAccountId.has(account.id))}
            onMove={(direction) => onMove(account, direction)}
            onRename={(label) => onRename(account, label)}
            onToggle={() => onToggle(account)}
            onReconnect={() => onReconnect(account)}
            onReviewTerms={() => onReviewTerms(account)}
            onDisconnect={() => onDisconnect(account)}
          />
        ))}
      </ol>
      <div className="flex min-h-11 items-center justify-between gap-3">
        <div>
          <p className="text-sm font-medium text-foreground">{CREDITS_NAME}</p>
          <p className="text-xs text-muted-foreground">Always available fallback</p>
        </div>
        <Badge variant={creditsInUse ? "info" : "outline"} size="sm">
          {creditsInUse ? "In use" : "Fallback"}
        </Badge>
      </div>
      {!disconnectOnly && (
        <>
          <Button
            id={`add-${provider}-subscription`}
            type="button"
            variant="outline"
            disabled={busy || !connectionEnabled}
            onClick={onAdd}
          >
            <Plus /> Connect {PROVIDER_LABELS[provider]}
          </Button>
          {!connectionEnabled && (
            <p className="mt-2 text-xs text-muted-foreground">
              {PROVIDER_LABELS[provider]} subscription connections are not enabled here yet.
            </p>
          )}
        </>
      )}
    </section>
  );
}
