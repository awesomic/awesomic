import { ArrowRight, KeyRound, LoaderCircle } from "lucide-react";
import { type ReactElement, useCallback, useEffect, useId, useRef, useState } from "react";
import { ApiError } from "../../api/client";
import {
  cancelCodexDeviceFlow,
  connectClaudeSubscription,
  getCodexDeviceFlow,
  PROVIDER_SUBSCRIPTION_ERROR_COPY,
  PROVIDER_SUBSCRIPTION_RISK_ACK_VERSION,
  type ProviderDeviceFlow,
  type ProviderSubscriptionAccount,
  type ProviderSubscriptionProvider,
  providerSubscriptionErrorCode,
  reconnectClaudeSubscription,
  startCodexDeviceFlow,
} from "../../api/provider-subscriptions";
import {
  Button,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  Field,
  FieldDescription,
  FieldLabel,
  Input,
} from "../ui";
import { ClaudeConnectFields } from "./ProviderSubscriptionClaudeDialog";
import { CodexDeviceStep } from "./ProviderSubscriptionCodexDialog";
import { RiskAcknowledgement, RiskDisclosure } from "./ProviderSubscriptionRiskDialogs";
import { ProviderSubscriptionSteps } from "./ProviderSubscriptionSteps";
import {
  deviceFlowPollErrorAction,
  deviceFlowSecondsRemaining,
  isValidClaudeSetupToken,
  PROVIDER_LABELS,
} from "./provider-subscription-ui";

export function ProviderConnectDialog({
  open,
  provider,
  account,
  onOpenChange,
  onConnected,
}: {
  open: boolean;
  provider: ProviderSubscriptionProvider;
  account: ProviderSubscriptionAccount | null;
  onOpenChange: (open: boolean) => void;
  onConnected: () => Promise<void>;
}): ReactElement {
  const labelId = useId();
  const riskCurrent = account ? account.riskAckVersion >= PROVIDER_SUBSCRIPTION_RISK_ACK_VERSION : false;
  const [acknowledged, setAcknowledged] = useState(riskCurrent);
  const [label, setLabel] = useState(account?.label ?? "");
  const [setupToken, setSetupToken] = useState("");
  const [flow, setFlow] = useState<ProviderDeviceFlow | null>(null);
  const [secondsRemaining, setSecondsRemaining] = useState(0);
  const [busy, setBusy] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [connectedLabel, setConnectedLabel] = useState<string | null>(null);
  const pendingCodexLabelRef = useRef("Codex subscription");

  const clearAndClose = useCallback(() => {
    setSetupToken("");
    setFlow(null);
    setErrorMessage(null);
    setConnectedLabel(null);
    onOpenChange(false);
  }, [onOpenChange]);

  const close = useCallback(
    async (next: boolean) => {
      if (next) {
        onOpenChange(true);
        return;
      }
      if (busy) return;
      if (flow?.status !== "pending") {
        clearAndClose();
        return;
      }
      setBusy(true);
      setErrorMessage(null);
      try {
        const cancelled = await cancelCodexDeviceFlow(flow.flowId);
        if (cancelled.status === "cancelled") {
          clearAndClose();
          return;
        }
        if (cancelled.status === "completed") {
          await onConnected();
          setConnectedLabel(pendingCodexLabelRef.current);
          setFlow(cancelled);
          return;
        }
        const code = cancelled.errorCode;
        setFlow(cancelled);
        setErrorMessage(
          code ? PROVIDER_SUBSCRIPTION_ERROR_COPY[code] : "Awesomic couldn't confirm that this OpenAI sign-in stopped.",
        );
      } catch (error) {
        const code = providerSubscriptionErrorCode(error);
        setErrorMessage(
          code ? PROVIDER_SUBSCRIPTION_ERROR_COPY[code] : "Awesomic couldn't confirm that this OpenAI sign-in stopped.",
        );
      } finally {
        setBusy(false);
      }
    },
    [busy, clearAndClose, flow, onConnected, onOpenChange],
  );

  const completeConnection = useCallback(() => {
    clearAndClose();
  }, [clearAndClose]);

  const startCodex = async () => {
    setBusy(true);
    setErrorMessage(null);
    setConnectedLabel(null);
    pendingCodexLabelRef.current = account?.label || label.trim() || "Codex subscription";
    try {
      const result = await startCodexDeviceFlow({
        ...(label.trim() ? { label: label.trim() } : {}),
        riskAckVersion: PROVIDER_SUBSCRIPTION_RISK_ACK_VERSION,
        ...(account ? { accountId: account.id } : {}),
      });
      setFlow(result.flow);
      setSecondsRemaining(deviceFlowSecondsRemaining(result.flow.expiresAt));
    } catch (error) {
      const code = providerSubscriptionErrorCode(error);
      setErrorMessage(
        code ? PROVIDER_SUBSCRIPTION_ERROR_COPY[code] : "Awesomic couldn't start this secure OpenAI sign-in.",
      );
    } finally {
      setBusy(false);
    }
  };

  const submit = async () => {
    if (provider === "codex") return startCodex();
    setBusy(true);
    setErrorMessage(null);
    try {
      const input = {
        setupToken: setupToken.trim(),
        riskAckVersion: PROVIDER_SUBSCRIPTION_RISK_ACK_VERSION,
        ...(label.trim() ? { label: label.trim() } : {}),
      };
      if (account) await reconnectClaudeSubscription(account.id, input);
      else await connectClaudeSubscription(input);
      setSetupToken("");
      await onConnected();
      completeConnection();
    } catch (error) {
      const code = providerSubscriptionErrorCode(error);
      setErrorMessage(code ? PROVIDER_SUBSCRIPTION_ERROR_COPY[code] : "Awesomic couldn't connect this account.");
    } finally {
      setBusy(false);
    }
  };

  useEffect(() => {
    if (!open) return;
    setAcknowledged(riskCurrent);
    setLabel(account?.label ?? "");
  }, [account, open, riskCurrent]);

  useEffect(() => {
    if (!open || !flow || flow.status !== "pending" || busy) return;
    let stopped = false;
    let pollTimeoutId: number | undefined;
    let consecutiveFailures = 0;
    const pollIntervalMs = Math.max(1_000, Math.min(flow.pollIntervalMs, 5_000));

    const countdownId = window.setInterval(() => {
      const remaining = deviceFlowSecondsRemaining(flow.expiresAt);
      setSecondsRemaining(remaining);
      if (remaining === 0) {
        setFlow((current) => (current?.status === "pending" ? { ...current, status: "expired" } : current));
      }
    }, 1_000);

    const schedulePoll = () => {
      if (!stopped) pollTimeoutId = window.setTimeout(poll, pollIntervalMs);
    };
    const poll = async () => {
      try {
        const next = await getCodexDeviceFlow(flow.flowId);
        if (stopped) return;
        consecutiveFailures = 0;
        if (next.status === "pending") {
          schedulePoll();
          return;
        }
        if (next.status === "completed") {
          await onConnected();
          if (!stopped) {
            setConnectedLabel(pendingCodexLabelRef.current);
            setFlow(next);
            setErrorMessage(null);
          }
          return;
        }
        setFlow(next);
        if (next.status === "expired") {
          setSecondsRemaining(0);
          setErrorMessage(null);
          return;
        }
        if (next.status === "cancelled") {
          setErrorMessage(null);
          return;
        }
        setErrorMessage(next.errorCode ? PROVIDER_SUBSCRIPTION_ERROR_COPY[next.errorCode] : null);
      } catch (error) {
        if (stopped) return;
        const code = providerSubscriptionErrorCode(error);
        const action = deviceFlowPollErrorAction(
          code,
          error instanceof ApiError ? error.status : null,
          consecutiveFailures,
        );
        if (action === "retry") {
          consecutiveFailures += 1;
          schedulePoll();
          return;
        }
        if (action === "expired") {
          setSecondsRemaining(0);
          setFlow((current) => (current ? { ...current, status: "expired" } : current));
        } else if (action === "cancelled") {
          setFlow((current) => (current ? { ...current, status: "cancelled" } : current));
        } else {
          const errorCode = action === "unavailable" ? ("device_flow_unavailable" as const) : null;
          setFlow((current) => (current ? { ...current, status: "error", errorCode } : current));
        }
        setErrorMessage(action === "unavailable" ? PROVIDER_SUBSCRIPTION_ERROR_COPY.device_flow_unavailable : null);
      }
    };
    schedulePoll();

    return () => {
      stopped = true;
      window.clearInterval(countdownId);
      if (pollTimeoutId !== undefined) window.clearTimeout(pollTimeoutId);
    };
  }, [busy, flow, onConnected, open]);

  const connectDisabled =
    busy ||
    !acknowledged ||
    (provider === "claude" && !isValidClaudeSetupToken(setupToken)) ||
    (provider === "codex" && flow?.status === "pending");
  const connected = flow?.status === "completed";
  const providerLabel = PROVIDER_LABELS[provider];
  return (
    <Dialog open={open} onOpenChange={(next) => void close(next)}>
      <DialogContent
        className="top-2 max-h-[calc(100dvh-1rem)] translate-y-0 overflow-y-auto text-sm sm:top-1/2 sm:-translate-y-1/2 sm:!max-w-lg"
        showCloseButton={!busy}
      >
        <DialogHeader>
          <DialogTitle>
            {connected
              ? `${providerLabel} connected`
              : flow
                ? `Finish connecting ${providerLabel}`
                : `${account ? "Reconnect" : "Connect"} ${providerLabel}`}
          </DialogTitle>
          <DialogDescription>
            {connected
              ? `${connectedLabel || "This account"} is ready for agent turns.`
              : flow
                ? "Approve the one-time sign-in with OpenAI. This screen updates automatically."
                : `Use your ${providerLabel} subscription for agent turns you start in Awesomic.`}
          </DialogDescription>
        </DialogHeader>
        {flow ? (
          <CodexDeviceStep
            flow={flow}
            secondsRemaining={secondsRemaining}
            busy={busy}
            onGenerate={startCodex}
            connectedLabel={connectedLabel}
          />
        ) : (
          <div className="space-y-5">
            {provider === "claude" ? (
              <ClaudeConnectFields
                label={label}
                setupToken={setupToken}
                onLabelChange={setLabel}
                onSetupTokenChange={setSetupToken}
              />
            ) : (
              <div className="space-y-4">
                <ProviderSubscriptionSteps
                  ariaLabel="How to connect Codex"
                  steps={[
                    {
                      title: "Create a one-time code",
                      description: "Select Create one-time code. Awesomic will show it here.",
                    },
                    {
                      title: "Open OpenAI and enter the code",
                      description: "Awesomic copies the code when you open the official OpenAI sign-in page.",
                    },
                    {
                      title: "Return to Awesomic",
                      description: "Come back to this dialog after entering the code. Awesomic confirms automatically.",
                    },
                  ]}
                />
                <Field>
                  <FieldLabel htmlFor={labelId}>
                    Account label <span className="font-normal text-muted-foreground">(optional)</span>
                  </FieldLabel>
                  <Input
                    id={labelId}
                    value={label}
                    maxLength={80}
                    placeholder="Work or Personal"
                    disabled={busy}
                    onChange={(event) => setLabel(event.target.value)}
                  />
                  <FieldDescription>Helps you recognize this account later.</FieldDescription>
                </Field>
              </div>
            )}
            {!riskCurrent && <RiskDisclosure />}
          </div>
        )}
        {errorMessage && (
          <div
            role="alert"
            className="rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-sm text-destructive"
          >
            <p>{errorMessage}</p>
          </div>
        )}
        {!flow && !riskCurrent && (
          <RiskAcknowledgement acknowledged={acknowledged} disabled={busy} onAcknowledgedChange={setAcknowledged} />
        )}
        <DialogFooter>
          {flow?.status === "completed" ? (
            <Button type="button" onClick={() => void close(false)}>
              Done
            </Button>
          ) : (
            <Button type="button" variant="outline" disabled={busy} onClick={() => void close(false)}>
              {busy && flow?.status === "pending" ? <LoaderCircle className="animate-spin" /> : null}
              Cancel
            </Button>
          )}
          {!flow && (
            <Button type="button" disabled={connectDisabled} onClick={submit}>
              {busy ? <LoaderCircle className="animate-spin" /> : provider === "claude" ? <KeyRound /> : <ArrowRight />}
              {provider === "claude" ? "Connect Claude" : "Create one-time code"}
            </Button>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
