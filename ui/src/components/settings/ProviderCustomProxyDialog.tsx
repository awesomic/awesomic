import { Globe, LoaderCircle, LockKeyhole, Server, UserRoundCheck } from "lucide-react";
import { type ReactElement, useEffect, useId, useState } from "react";
import {
  connectCustomProxy,
  PROVIDER_SUBSCRIPTION_ERROR_COPY,
  PROVIDER_SUBSCRIPTION_RISK_ACK_VERSION,
  type ProviderSubscriptionAccount,
  type ProviderSubscriptionProvider,
  providerSubscriptionErrorCode,
} from "../../api/provider-subscriptions";
import {
  Button,
  Checkbox,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  Field,
  FieldDescription,
  FieldError,
  FieldLabel,
  FieldLegend,
  FieldSet,
  Input,
  Label,
} from "../ui";
import { RiskAcknowledgement } from "./ProviderSubscriptionRiskDialogs";
import {
  CUSTOM_PROXY_TOKEN_MIN_LENGTH,
  isValidCustomProxyBaseUrl,
  PROVIDER_CUSTOM_PROXY_RISK_SUMMARY,
  PROVIDER_LABELS,
  sameProxyBaseUrl,
} from "./provider-subscription-ui";

const PROXY_SUMMARY_ICONS = [Server, LockKeyhole, UserRoundCheck] as const;
/** Submit order is fixed so partial failures read the same way every time. */
const PROXY_PROVIDERS: readonly ProviderSubscriptionProvider[] = ["claude", "codex"];
type ProviderSelection = Record<ProviderSubscriptionProvider, boolean>;
const NONE_SELECTED: ProviderSelection = { claude: false, codex: false };
// Inputs wire onInput next to onChange like TopupAmountField: React's onChange never
// fires for text inputs under linkedom, so the dialog tests type through onInput.

function hasProxyAtUrl(
  accounts: ProviderSubscriptionAccount[],
  provider: ProviderSubscriptionProvider,
  baseUrl: string,
): boolean {
  return accounts.some(
    (account) =>
      account.provider === provider &&
      account.connectionKind === "custom_proxy" &&
      account.revokedAt === null &&
      sameProxyBaseUrl(account.proxyBaseUrl ?? "", baseUrl),
  );
}

export function ProviderCustomProxyDialog({
  open,
  enabledProviders,
  existingAccounts,
  onOpenChange,
  onConnected,
}: {
  open: boolean;
  enabledProviders: ProviderSubscriptionProvider[];
  existingAccounts: ProviderSubscriptionAccount[];
  onOpenChange: (open: boolean) => void;
  onConnected: () => Promise<void>;
}): ReactElement {
  const urlId = useId();
  const urlHintId = useId();
  const urlErrorId = useId();
  const tokenId = useId();
  const labelId = useId();
  const [selected, setSelected] = useState<ProviderSelection>(NONE_SELECTED);
  const [baseUrl, setBaseUrl] = useState("");
  const [token, setToken] = useState("");
  const [label, setLabel] = useState("");
  const [acknowledged, setAcknowledged] = useState(false);
  const [busy, setBusy] = useState(false);
  const [resultLines, setResultLines] = useState<string[]>([]);

  useEffect(() => {
    if (open) return;
    setSelected(NONE_SELECTED);
    setBaseUrl("");
    setToken("");
    setLabel("");
    setAcknowledged(false);
    setResultLines([]);
  }, [open]);

  const urlValid = isValidCustomProxyBaseUrl(baseUrl);
  const showUrlError = baseUrl.trim().length > 0 && !urlValid;
  const chosenProviders = PROXY_PROVIDERS.filter(
    (provider) => selected[provider] && enabledProviders.includes(provider),
  );

  const close = (next: boolean) => {
    if (busy && !next) return;
    if (!next) setToken("");
    onOpenChange(next);
  };

  const submit = async () => {
    setBusy(true);
    setResultLines([]);
    const trimmedUrl = baseUrl.trim();
    const lines: string[] = [];
    const remaining = { ...selected };
    let connectedAny = false;
    try {
      for (const provider of chosenProviders) {
        const providerLabel = PROVIDER_LABELS[provider];
        if (hasProxyAtUrl(existingAccounts, provider, trimmedUrl)) {
          lines.push(`${providerLabel} already has a proxy at this URL`);
          continue;
        }
        try {
          await connectCustomProxy({
            provider,
            ...(label.trim() ? { label: label.trim() } : {}),
            baseUrl: trimmedUrl,
            token: token.trim(),
            riskAckVersion: PROVIDER_SUBSCRIPTION_RISK_ACK_VERSION,
          });
          lines.push(`${providerLabel}: connected`);
          remaining[provider] = false;
          connectedAny = true;
        } catch (error) {
          const code = providerSubscriptionErrorCode(error);
          lines.push(
            `${providerLabel}: ${code ? PROVIDER_SUBSCRIPTION_ERROR_COPY[code] : "Studio couldn't connect this proxy."}`,
          );
        }
      }
      if (connectedAny) await onConnected();
      const allConnected = chosenProviders.every((provider) => !remaining[provider]);
      if (allConnected) {
        setToken("");
        onOpenChange(false);
        return;
      }
      setSelected(remaining);
      setResultLines(lines);
    } finally {
      setBusy(false);
    }
  };

  const connectDisabled =
    busy ||
    chosenProviders.length === 0 ||
    !acknowledged ||
    !urlValid ||
    token.trim().length < CUSTOM_PROXY_TOKEN_MIN_LENGTH;
  return (
    <Dialog open={open} onOpenChange={close}>
      <DialogContent
        className="top-2 max-h-[calc(100dvh-1rem)] translate-y-0 overflow-y-auto text-sm sm:top-1/2 sm:-translate-y-1/2 sm:!max-w-lg"
        showCloseButton={!busy}
      >
        <DialogHeader>
          <DialogTitle>Add custom proxy</DialogTitle>
          <DialogDescription>
            Route agent turns you start through a proxy you control. One connection is created per selected provider.
          </DialogDescription>
        </DialogHeader>
        <div className="space-y-5">
          <FieldSet className="gap-2">
            <FieldLegend variant="label">Use this proxy for</FieldLegend>
            {PROXY_PROVIDERS.map((provider) => {
              const enabled = enabledProviders.includes(provider);
              const checkboxId = `custom-proxy-provider-${provider}`;
              return (
                <div key={provider} className="flex items-start gap-3">
                  <Checkbox
                    id={checkboxId}
                    checked={enabled && selected[provider]}
                    disabled={busy || !enabled}
                    onCheckedChange={(checked) =>
                      setSelected((current) => ({ ...current, [provider]: checked === true }))
                    }
                  />
                  {/* `.cn-label` pins leading-none at (0,2,0); the wrapping helper line needs `!`. */}
                  <Label htmlFor={checkboxId} className="flex flex-col items-start gap-0.5 leading-5!">
                    <span>{PROVIDER_LABELS[provider]}</span>
                    {!enabled && (
                      <span className="text-xs font-normal text-muted-foreground">
                        {PROVIDER_LABELS[provider]} subscription connections are not enabled here yet.
                      </span>
                    )}
                  </Label>
                </div>
              );
            })}
          </FieldSet>
          <div className="space-y-4">
            <Field data-invalid={showUrlError || undefined}>
              <FieldLabel htmlFor={urlId}>Base URL</FieldLabel>
              <Input
                id={urlId}
                type="url"
                value={baseUrl}
                autoComplete="off"
                spellCheck={false}
                placeholder="https://proxy.example.com"
                disabled={busy}
                aria-invalid={showUrlError}
                aria-describedby={showUrlError ? `${urlHintId} ${urlErrorId}` : urlHintId}
                aria-errormessage={showUrlError ? urlErrorId : undefined}
                onChange={(event) => setBaseUrl(event.target.value)}
                onInput={(event) => setBaseUrl(event.currentTarget.value)}
              />
              <FieldDescription id={urlHintId}>
                Proxy root URL, e.g. https://proxy.example.com. Codex requests go to &lt;root&gt;/v1, Claude Code
                requests to &lt;root&gt;/v1/messages.
              </FieldDescription>
              {showUrlError && (
                <FieldError id={urlErrorId}>{PROVIDER_SUBSCRIPTION_ERROR_COPY.proxy_url_invalid}</FieldError>
              )}
            </Field>
            <Field>
              <FieldLabel htmlFor={tokenId}>Token</FieldLabel>
              <Input
                id={tokenId}
                type="password"
                value={token}
                autoComplete="off"
                spellCheck={false}
                disabled={busy}
                onChange={(event) => setToken(event.target.value)}
                onInput={(event) => setToken(event.currentTarget.value)}
              />
              <FieldDescription>Sent as a bearer token to the proxy. Studio never echoes it.</FieldDescription>
            </Field>
            <Field>
              <FieldLabel htmlFor={labelId}>
                Account label <span className="font-normal text-muted-foreground">(optional)</span>
              </FieldLabel>
              <Input
                id={labelId}
                value={label}
                maxLength={80}
                placeholder="Work proxy"
                disabled={busy}
                onChange={(event) => setLabel(event.target.value)}
                onInput={(event) => setLabel(event.currentTarget.value)}
              />
              <FieldDescription>Helps you recognize this connection later.</FieldDescription>
            </Field>
          </div>
          <ul aria-label="Custom proxy summary" className="space-y-2">
            {PROVIDER_CUSTOM_PROXY_RISK_SUMMARY.map((line, index) => {
              const Icon = PROXY_SUMMARY_ICONS[index] ?? LockKeyhole;
              return (
                <li key={line} className="flex items-start gap-2 text-sm leading-5 text-foreground">
                  <Icon aria-hidden="true" className="mt-0.5 size-4 shrink-0 text-muted-foreground" />
                  <span>{line}</span>
                </li>
              );
            })}
          </ul>
        </div>
        {resultLines.length > 0 && (
          <div
            role="alert"
            className="rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-sm text-destructive"
          >
            {resultLines.map((line) => (
              <p key={line}>{line}</p>
            ))}
          </div>
        )}
        <RiskAcknowledgement acknowledged={acknowledged} disabled={busy} onAcknowledgedChange={setAcknowledged} />
        <DialogFooter>
          <Button type="button" variant="outline" disabled={busy} onClick={() => close(false)}>
            Cancel
          </Button>
          <Button type="button" disabled={connectDisabled} onClick={submit}>
            {busy ? <LoaderCircle className="animate-spin" /> : <Globe />}
            Connect proxy
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
