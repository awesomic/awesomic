import { Globe, KeyRound, RefreshCw } from "lucide-react";
import { type ReactElement, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { toast } from "sonner";
import { Button, Skeleton } from "@/components/ui";
import { useRawTeamModelAllowlist } from "@/hooks/use-team-model-allowlist";
import {
  disconnectProviderSubscription,
  getProviderSubscriptionEligibility,
  getProviderSubscriptionUsage,
  listProviderSubscriptionAccounts,
  moveProviderSubscriptionAccount,
  PROVIDER_SUBSCRIPTION_ELIGIBILITY_REFRESH_EVENT,
  PROVIDER_SUBSCRIPTION_ERROR_COPY,
  PROVIDER_SUBSCRIPTION_PROVIDERS,
  type ProviderAccountMoveDirection,
  type ProviderSubscriptionAccount,
  type ProviderSubscriptionAccountUsage,
  type ProviderSubscriptionEligibility,
  type ProviderSubscriptionProvider,
  providerSubscriptionErrorCode,
  updateProviderSubscriptionAccount,
} from "../../api/provider-subscriptions";
import { HOSTING_COPY } from "../../lib/credits-name";
import { useCustomProxyEnabled } from "../../lib/custom-proxy";
import { subscriptionProviderView } from "../../lib/subscription-provider-view";
import { useUserPreferencesStore } from "../../stores/user-preferences-store";
import { ProviderAccountGroup } from "./ProviderAccountGroup";
import { ProviderCustomProxyDialog } from "./ProviderCustomProxyDialog";
import { ProviderConnectDialog, RiskReviewDialog } from "./ProviderSubscriptionDialogs";
import { PROVIDER_LABELS } from "./provider-subscription-ui";
import { SettingsSectionHeading } from "./SettingsSectionHeading";

const EMPTY_ACCOUNTS: ProviderSubscriptionAccount[] = [];
const EMPTY_USAGE_BY_ACCOUNT_ID: ReadonlyMap<string, ProviderSubscriptionAccountUsage> = new Map();

export function ProviderSubscriptionsSection(): ReactElement | null {
  const headingRef = useRef<HTMLHeadingElement>(null);
  const connectReturnFocusRef = useRef<HTMLElement | null>(null);
  const riskReturnFocusRef = useRef<HTMLElement | null>(null);
  const busyProvidersRef = useRef(new Set<ProviderSubscriptionProvider>());
  const usageRequestRevisionRef = useRef(0);
  const modelToggles = useUserPreferencesStore((state) => state.modelToggles);
  const customProxyEnabled = useCustomProxyEnabled();
  // Raw, not effective: an allowlist of only retired ids still blocks every
  // turn on the worker. See subscriptionProviderView for what each view shows.
  const teamAllowlist = useRawTeamModelAllowlist();
  const [accounts, setAccounts] = useState<ProviderSubscriptionAccount[]>(EMPTY_ACCOUNTS);
  const [eligibility, setEligibility] = useState<ProviderSubscriptionEligibility | null>(null);
  const [loading, setLoading] = useState(true);
  const [masterOff, setMasterOff] = useState(false);
  const [loadError, setLoadError] = useState(false);
  const [usageByAccountId, setUsageByAccountId] = useState(EMPTY_USAGE_BY_ACCOUNT_ID);
  const [usageResolved, setUsageResolved] = useState(false);
  const [usageUnavailable, setUsageUnavailable] = useState(false);
  const [busyProviders, setBusyProviders] = useState<ReadonlySet<ProviderSubscriptionProvider>>(() => new Set());
  const [announcement, setAnnouncement] = useState("");
  const [connectTarget, setConnectTarget] = useState<{
    provider: ProviderSubscriptionProvider;
    account: ProviderSubscriptionAccount | null;
  } | null>(null);
  const [riskTarget, setRiskTarget] = useState<ProviderSubscriptionAccount | null>(null);
  const [proxyDialogOpen, setProxyDialogOpen] = useState(false);

  const refreshUsage = useCallback(async (nextAccounts: ProviderSubscriptionAccount[]) => {
    const requestRevision = ++usageRequestRevisionRef.current;
    const currentAccountIds = new Set(nextAccounts.map((account) => account.id));
    setUsageByAccountId(EMPTY_USAGE_BY_ACCOUNT_ID);
    setUsageResolved(false);
    setUsageUnavailable(false);
    if (currentAccountIds.size === 0) return;
    try {
      const response = await getProviderSubscriptionUsage();
      if (usageRequestRevisionRef.current !== requestRevision) return;
      setUsageByAccountId(
        new Map(
          response.accounts
            .filter((usage) => currentAccountIds.has(usage.accountId))
            .map((usage) => [usage.accountId, usage]),
        ),
      );
      setUsageResolved(true);
    } catch {
      if (usageRequestRevisionRef.current !== requestRevision) return;
      setUsageByAccountId(EMPTY_USAGE_BY_ACCOUNT_ID);
      setUsageResolved(false);
      setUsageUnavailable(true);
    }
  }, []);

  const load = useCallback(
    async (showLoading = true) => {
      if (showLoading) setLoading(true);
      setLoadError(false);
      try {
        const [nextAccounts, nextEligibility] = await Promise.all([
          listProviderSubscriptionAccounts(),
          getProviderSubscriptionEligibility(),
        ]);
        setAccounts(nextAccounts);
        setEligibility(nextEligibility);
        setMasterOff(false);
        void refreshUsage(nextAccounts);
        return nextAccounts;
      } catch (error) {
        usageRequestRevisionRef.current += 1;
        setUsageByAccountId(EMPTY_USAGE_BY_ACCOUNT_ID);
        setUsageResolved(false);
        setUsageUnavailable(false);
        if (providerSubscriptionErrorCode(error) === "feature_disabled") {
          setMasterOff(true);
        } else {
          setLoadError(true);
        }
        return EMPTY_ACCOUNTS;
      } finally {
        setLoading(false);
      }
    },
    [refreshUsage],
  );

  useEffect(() => {
    void load();
    return () => {
      usageRequestRevisionRef.current += 1;
    };
  }, [load]);

  useEffect(() => {
    const refreshEligibility = () => void load(false);
    window.addEventListener(PROVIDER_SUBSCRIPTION_ELIGIBILITY_REFRESH_EVENT, refreshEligibility);
    return () => window.removeEventListener(PROVIDER_SUBSCRIPTION_ELIGIBILITY_REFRESH_EVENT, refreshEligibility);
  }, [load]);

  useEffect(() => {
    const focusSection = () => {
      if (window.location.hash !== "#ai-accounts") return;
      window.requestAnimationFrame(() => {
        headingRef.current?.scrollIntoView({ block: "start" });
        headingRef.current?.focus({ preventScroll: true });
      });
    };
    focusSection();
    window.addEventListener("hashchange", focusSection);
    return () => window.removeEventListener("hashchange", focusSection);
  }, []);

  const byProvider = useMemo(
    () => ({
      claude: accounts
        .filter((account) => account.provider === "claude")
        .sort((a, b) => a.position - b.position || a.id.localeCompare(b.id)),
      codex: accounts
        .filter((account) => account.provider === "codex")
        .sort((a, b) => a.position - b.position || a.id.localeCompare(b.id)),
    }),
    [accounts],
  );

  const withProviderBusy = async (
    account: ProviderSubscriptionAccount,
    operation: () => Promise<void>,
  ): Promise<boolean> => {
    if (busyProvidersRef.current.has(account.provider)) return false;
    busyProvidersRef.current.add(account.provider);
    setBusyProviders(new Set(busyProvidersRef.current));
    try {
      await operation();
      return true;
    } catch (error) {
      const code = providerSubscriptionErrorCode(error);
      if (code === "selection_stale") {
        toast.error("This account changed in another tab. Connected apps were refreshed.");
        await load(false);
      } else {
        toast.error(code ? PROVIDER_SUBSCRIPTION_ERROR_COPY[code] : "Couldn't update this account");
      }
      return false;
    } finally {
      busyProvidersRef.current.delete(account.provider);
      setBusyProviders(new Set(busyProvidersRef.current));
    }
  };

  const openConnect = (provider: ProviderSubscriptionProvider, account: ProviderSubscriptionAccount | null) => {
    connectReturnFocusRef.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    setConnectTarget({ provider, account });
  };

  const openProxyConnect = () => {
    connectReturnFocusRef.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    setProxyDialogOpen(true);
  };

  const openRiskReview = (account: ProviderSubscriptionAccount) => {
    riskReturnFocusRef.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    setRiskTarget(account);
  };

  const handleConnected = async () => {
    if (!connectTarget) return;
    const nextAccounts = await load(false);
    const providerAccounts = nextAccounts
      .filter((account) => account.provider === connectTarget.provider)
      .sort((left, right) => left.position - right.position || left.id.localeCompare(right.id));
    const connectedAccount = connectTarget.account
      ? providerAccounts.find((account) => account.id === connectTarget.account?.id)
      : providerAccounts.at(-1);
    if (!connectedAccount) return;
    const priority = providerAccounts.findIndex((account) => account.id === connectedAccount.id) + 1;
    const confirmation = `${connectedAccount.label} connected at priority ${priority} of ${providerAccounts.length}`;
    setAnnouncement(confirmation);
    toast.success(confirmation);
  };

  const closeDialogAndRestoreFocus = (
    setTarget: (target: null) => void,
    returnFocusRef: { current: HTMLElement | null },
  ) => {
    setTarget(null);
    window.requestAnimationFrame(() => returnFocusRef.current?.focus());
  };

  const move = async (account: ProviderSubscriptionAccount, direction: ProviderAccountMoveDirection) => {
    await withProviderBusy(account, async () => {
      await moveProviderSubscriptionAccount(account.id, direction);
      const nextAccounts = await load(false);
      const moved = nextAccounts
        .filter((candidate) => candidate.provider === account.provider)
        .sort((left, right) => left.position - right.position || left.id.localeCompare(right.id));
      const movedIndex = moved.findIndex((candidate) => candidate.id === account.id);
      if (movedIndex >= 0) {
        setAnnouncement(`${account.label} moved to position ${movedIndex + 1} of ${moved.length}`);
      }
    });
  };

  const updateAccount = (
    account: ProviderSubscriptionAccount,
    patch: Parameters<typeof updateProviderSubscriptionAccount>[1],
  ) =>
    withProviderBusy(account, async () => {
      await updateProviderSubscriptionAccount(account.id, patch);
      await load(false);
    });

  const focusProviderAfterDisconnect = (provider: ProviderSubscriptionProvider) => {
    const addButton = document.getElementById(`add-${provider}-subscription`);
    if (addButton instanceof HTMLButtonElement && !addButton.disabled) {
      addButton.focus();
      return;
    }
    const heading = document.getElementById(`${provider}-accounts-heading`);
    const manageButton = heading?.closest("section")?.querySelector<HTMLButtonElement>('button[aria-label^="Manage "]');
    (manageButton ?? heading)?.focus();
  };

  const viewFor = (provider: ProviderSubscriptionProvider) =>
    subscriptionProviderView({
      allowlist: teamAllowlist,
      provider,
      accountStatuses: byProvider[provider].map((account) => account.status),
    });
  const visibleProviders = PROVIDER_SUBSCRIPTION_PROVIDERS.filter((provider) => viewFor(provider) !== "hidden");
  const offeredProviders = visibleProviders.filter((provider) => viewFor(provider) === "offered");
  const proxyEnabledProviders = offeredProviders.filter(
    (provider) => eligibility?.[provider].connectionEnabled ?? false,
  );

  const disconnect = (account: ProviderSubscriptionAccount) =>
    withProviderBusy(account, async () => {
      await disconnectProviderSubscription(account.id);
      await load(false);
      setAnnouncement(`${account.label} disconnected`);
      window.requestAnimationFrame(() => focusProviderAfterDisconnect(account.provider));
    });

  if (masterOff) return null;
  // Nothing the team allows and nothing stored to disconnect: no empty shell.
  // Only once the accounts are known — while they load or after a failed load,
  // a stored account may still need its Disconnect, so the retry stays reachable.
  if (!loading && !loadError && visibleProviders.length === 0) return null;
  return (
    <>
      <section id="ai-accounts" className="scroll-mt-4 space-y-3">
        <div className="flex flex-wrap items-start justify-between gap-x-4 gap-y-2">
          <SettingsSectionHeading
            className="flex-1 basis-full sm:basis-0"
            icon={KeyRound}
            title="Your subscriptions"
            titleRef={headingRef}
            focusable
            description={
              offeredProviders.length > 0
                ? `Connect ${offeredProviders.map((provider) => PROVIDER_LABELS[provider]).join(" or ")} to use your own plan for agent turns and their sub-agents. ${HOSTING_COPY.subscriptionsSectionCover} Only turns you start can use these accounts.`
                : "Your team doesn't allow these providers. Turns don't use the accounts below, and you can disconnect them."
            }
          />
          {customProxyEnabled && offeredProviders.length > 0 ? (
            <Button
              id="add-custom-proxy"
              type="button"
              size="sm"
              variant="outline"
              className="shrink-0"
              disabled={loading || busyProviders.size > 0 || proxyEnabledProviders.length === 0}
              onClick={openProxyConnect}
            >
              <Globe /> Add proxy
            </Button>
          ) : null}
        </div>
        <div className="min-w-0">
          <div aria-live="polite" className="sr-only">
            {announcement}
          </div>
          {loading ? (
            <div role="status" aria-label={HOSTING_COPY.subscriptionsLoading} className="space-y-3">
              <Skeleton className="h-28 w-full" />
              <Skeleton className="h-28 w-full" />
            </div>
          ) : loadError ? (
            <div role="alert" className="rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2">
              <p className="text-sm font-medium text-destructive">{HOSTING_COPY.subscriptionsLoadFailed}</p>
              <p className="mt-1 text-xs leading-5 text-muted-foreground">Your saved accounts were not changed.</p>
              <Button className="mt-3" type="button" size="sm" variant="outline" onClick={() => void load()}>
                <RefreshCw /> Try again
              </Button>
            </div>
          ) : (
            <div className="space-y-3">
              {visibleProviders.map((provider) => {
                const providerAccounts = byProvider[provider];
                const connectionEnabled = eligibility?.[provider].connectionEnabled ?? false;
                return (
                  <ProviderAccountGroup
                    key={provider}
                    provider={provider}
                    accounts={providerAccounts}
                    usageByAccountId={usageByAccountId}
                    usageResolved={usageResolved}
                    usageUnavailable={usageUnavailable}
                    inUseAccountId={eligibility ? eligibility[provider].accountId : undefined}
                    providerToggleEnabled={modelToggles.providers[provider] !== false}
                    disconnectOnly={viewFor(provider) === "disconnect_only"}
                    connectionEnabled={connectionEnabled}
                    busy={busyProviders.has(provider)}
                    onAdd={() => openConnect(provider, null)}
                    onMove={move}
                    onRename={(account, label) => updateAccount(account, { label })}
                    onToggle={(account) =>
                      updateAccount(account, { status: account.status === "disabled" ? "ready" : "disabled" })
                    }
                    onReconnect={(account) => openConnect(provider, account)}
                    onReviewTerms={openRiskReview}
                    onDisconnect={disconnect}
                  />
                );
              })}
            </div>
          )}
        </div>
      </section>
      <ProviderConnectDialog
        open={connectTarget !== null}
        provider={connectTarget?.provider ?? "claude"}
        account={connectTarget?.account ?? null}
        onOpenChange={(open) => {
          if (!open) closeDialogAndRestoreFocus(setConnectTarget, connectReturnFocusRef);
        }}
        onConnected={handleConnected}
      />
      <ProviderCustomProxyDialog
        open={proxyDialogOpen}
        enabledProviders={proxyEnabledProviders}
        existingAccounts={accounts}
        onOpenChange={(open) => {
          if (!open) {
            setProxyDialogOpen(false);
            window.requestAnimationFrame(() => connectReturnFocusRef.current?.focus());
          }
        }}
        onConnected={async () => {
          await load(false);
        }}
      />
      <RiskReviewDialog
        account={riskTarget}
        open={riskTarget !== null}
        onOpenChange={(open) => {
          if (!open) closeDialogAndRestoreFocus(setRiskTarget, riskReturnFocusRef);
        }}
        onReviewed={async () => {
          await load(false);
        }}
      />
    </>
  );
}
