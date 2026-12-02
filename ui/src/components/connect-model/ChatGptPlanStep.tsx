import { ArrowRight, Loader2, RotateCw } from "lucide-react";
import { QRCodeSVG } from "qrcode.react";
import { type MouseEvent, type ReactElement, useCallback, useEffect, useRef, useState } from "react";
import { toast } from "sonner";
import { ApiError } from "@/api/client";
import {
  cancelCodexDeviceFlow,
  getCodexDeviceFlow,
  PROVIDER_SUBSCRIPTION_ERROR_COPY,
  PROVIDER_SUBSCRIPTION_RISK_ACK_VERSION,
  type ProviderDeviceFlow,
  providerSubscriptionErrorCode,
  startCodexDeviceFlow,
} from "@/api/provider-subscriptions";
import { AgentLogo } from "@/components/prompt/composer-agent-chip/AgentChip";
import { launchCodexApproval } from "@/components/settings/ProviderSubscriptionCodexDialog";
import { deviceFlowPollErrorAction, deviceFlowSecondsRemaining } from "@/components/settings/provider-subscription-ui";
import { showManualCopyToast } from "@/components/shared/copy-toast";
import { Button, DialogDescription, DialogHeader, DialogTitle, Skeleton } from "@/components/ui";
import { cn } from "@/components/ui/cn";
import { copyText } from "@/lib/clipboard";
import { tryOpenExternalUrlInDesktopApp } from "@/lib/desktop-external-links";
import { BackToOptions } from "./connect-model-parts";
import { PlanConsentNote } from "./PlanConsentNote";

const CHATGPT_PLAN_LABEL = "ChatGPT plan";
const START_FAILED_COPY = "OpenAI sign-in didn't start. No problem.";

type FlowState =
  | { kind: "starting" }
  | { kind: "pending"; flow: ProviderDeviceFlow }
  | { kind: "expired"; flow: ProviderDeviceFlow | null }
  | { kind: "failed"; message: string };

function formatRemaining(seconds: number): string {
  const minutes = Math.floor(seconds / 60);
  return `${minutes}:${String(seconds % 60).padStart(2, "0")}`;
}

function openApproval(event: MouseEvent<HTMLAnchorElement>, flow: ProviderDeviceFlow): void {
  launchCodexApproval(event, flow.verificationUrl, flow.userCode, {
    openExternal: (url) =>
      tryOpenExternalUrlInDesktopApp(url, window, () => toast.error("Couldn't open OpenAI in your browser")),
    open: (url, name, features) => window.open(url, name, features),
    copy: async (value) => {
      if ((await copyText(value)) === "failed") throw new Error("Clipboard unavailable");
    },
    copied: () => toast.success("Code copied"),
    copyFailed: () => showManualCopyToast(null),
  });
}

/** "Connect your ChatGPT plan": a device code to approve on OpenAI (or by phone via the QR), polled here. */
export function ChatGptPlanStep({
  onBack,
  onConnected,
}: {
  onBack: () => void;
  onConnected: () => void;
}): ReactElement {
  const [state, setState] = useState<FlowState>({ kind: "starting" });
  const [secondsLeft, setSecondsLeft] = useState(0);
  const pendingFlowIdRef = useRef<string | null>(null);
  const onConnectedRef = useRef(onConnected);
  onConnectedRef.current = onConnected;

  // One start at a time: the server holds one pending sign-in per person, so a second start while
  // the first is answering (an effect run twice, a double tap) would be refused with a 409.
  const startingRef = useRef<Promise<void> | null>(null);
  const start = useCallback((): Promise<void> => {
    startingRef.current ??= (async () => {
      setState({ kind: "starting" });
      try {
        const { flow } = await startCodexDeviceFlow({
          label: CHATGPT_PLAN_LABEL,
          riskAckVersion: PROVIDER_SUBSCRIPTION_RISK_ACK_VERSION,
        });
        pendingFlowIdRef.current = flow.flowId;
        setSecondsLeft(deviceFlowSecondsRemaining(flow.expiresAt));
        setState({ kind: "pending", flow });
      } catch (error) {
        const code = providerSubscriptionErrorCode(error);
        setState({ kind: "failed", message: code ? PROVIDER_SUBSCRIPTION_ERROR_COPY[code] : START_FAILED_COPY });
      } finally {
        startingRef.current = null;
      }
    })();
    return startingRef.current;
  }, []);

  useEffect(() => {
    void start();
  }, [start]);

  // Leaving the step mid-approval stops the sign-in, so no stray code stays valid.
  useEffect(
    () => () => {
      const flowId = pendingFlowIdRef.current;
      if (flowId) void cancelCodexDeviceFlow(flowId).catch(() => undefined);
    },
    [],
  );

  const pendingFlow = state.kind === "pending" ? state.flow : null;
  useEffect(() => {
    if (!pendingFlow) return;
    let stopped = false;
    let pollTimeout: number | undefined;
    let failures = 0;
    const pollEveryMs = Math.max(1_000, Math.min(pendingFlow.pollIntervalMs, 5_000));
    const expire = () => {
      pendingFlowIdRef.current = null;
      setSecondsLeft(0);
      setState({ kind: "expired", flow: pendingFlow });
    };
    const countdown = window.setInterval(() => {
      const remaining = deviceFlowSecondsRemaining(pendingFlow.expiresAt);
      setSecondsLeft(remaining);
      if (remaining === 0) expire();
    }, 1_000);
    const poll = async () => {
      try {
        const next = await getCodexDeviceFlow(pendingFlow.flowId);
        if (stopped) return;
        failures = 0;
        if (next.status === "pending") {
          pollTimeout = window.setTimeout(poll, pollEveryMs);
          return;
        }
        pendingFlowIdRef.current = null;
        if (next.status === "completed") onConnectedRef.current();
        else if (next.status === "expired") expire();
        else
          setState({
            kind: "failed",
            message: next.errorCode ? PROVIDER_SUBSCRIPTION_ERROR_COPY[next.errorCode] : START_FAILED_COPY,
          });
      } catch (error) {
        if (stopped) return;
        const action = deviceFlowPollErrorAction(
          providerSubscriptionErrorCode(error),
          error instanceof ApiError ? error.status : null,
          failures,
        );
        if (action === "retry") {
          failures += 1;
          pollTimeout = window.setTimeout(poll, pollEveryMs);
        } else if (action === "expired") expire();
        else setState({ kind: "failed", message: START_FAILED_COPY });
      }
    };
    pollTimeout = window.setTimeout(poll, pollEveryMs);
    return () => {
      stopped = true;
      window.clearInterval(countdown);
      window.clearTimeout(pollTimeout);
    };
  }, [pendingFlow]);

  const code = state.kind === "pending" ? state.flow.userCode : state.kind === "expired" ? state.flow?.userCode : null;
  return (
    <>
      <DialogHeader>
        <BackToOptions onClick={onBack} />
        <DialogTitle className="flex items-center gap-2 text-xl!">
          <AgentLogo provider="codex" className="size-5" /> Connect your ChatGPT plan
        </DialogTitle>
        <DialogDescription>Approve this code on OpenAI. Your phone works too.</DialogDescription>
      </DialogHeader>
      <div className="grid items-center gap-4 rounded-xl border p-4 sm:grid-cols-[1fr_auto]">
        <div className="grid gap-3">
          {code ? (
            <span
              className={cn(
                "font-mono text-3xl font-semibold tracking-widest",
                state.kind === "expired" && "text-muted-foreground line-through",
              )}
            >
              {code}
            </span>
          ) : state.kind === "starting" ? (
            <Skeleton className="h-9 w-40" />
          ) : null}
          {state.kind === "pending" ? (
            <>
              <Button className="w-fit" asChild>
                <a
                  href={state.flow.verificationUrl}
                  target="_blank"
                  rel="noreferrer"
                  onClick={(event) => openApproval(event, state.flow)}
                >
                  Open OpenAI
                  <ArrowRight />
                </a>
              </Button>
              <span className="flex items-center gap-1.5 text-xs text-muted-foreground" aria-live="polite">
                <Loader2 className="size-3 animate-spin" aria-hidden /> Waiting for you · {formatRemaining(secondsLeft)}{" "}
                left
              </span>
            </>
          ) : null}
          {state.kind === "expired" || state.kind === "failed" ? (
            <div className="grid gap-2">
              <p className="text-sm">{state.kind === "expired" ? "That code timed out. No problem." : state.message}</p>
              <Button className="w-fit" onClick={() => void start()}>
                <RotateCw /> Get a fresh code
              </Button>
            </div>
          ) : null}
        </div>
        {state.kind === "pending" ? (
          <div className="hidden place-items-center gap-1 text-center sm:grid">
            {/* The QR needs a light quiet zone to stay readable in dark mode (same as Settings → Models). */}
            <div
              role="img"
              aria-label="QR code to approve on your phone"
              className="w-fit rounded-lg border border-border bg-white p-2"
            >
              <QRCodeSVG aria-hidden="true" value={state.flow.verificationUrl} size={96} />
            </div>
            <span className="text-xs text-muted-foreground">Scan to approve</span>
          </div>
        ) : null}
      </div>
      <PlanConsentNote />
    </>
  );
}
