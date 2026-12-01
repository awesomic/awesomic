import { CircleCheck, Copy, ExternalLink, LoaderCircle, RefreshCw } from "lucide-react";
import { QRCodeSVG } from "qrcode.react";
import type { MouseEvent, ReactElement } from "react";
import { toast } from "sonner";
import { copyWithToast, showManualCopyToast } from "@/components/shared/copy-toast";
import { copyText } from "@/lib/clipboard";
import { PROVIDER_SUBSCRIPTION_ERROR_COPY, type ProviderDeviceFlow } from "../../api/provider-subscriptions";
import { tryOpenExternalUrlInDesktopApp } from "../../lib/desktop-external-links";
import { Button } from "../ui";

export const CODEX_APPROVAL_POPUP_NAME = "studio-codex-approval";
export const CODEX_APPROVAL_POPUP_FEATURES = "popup=yes,width=480,height=760,resizable=yes,scrollbars=yes";

type ApprovalPopup = { focus: () => void };
type CodexApprovalActions = {
  openExternal?: (url: string) => boolean;
  open: (url: string, name: string, features: string) => ApprovalPopup | null;
  copy: (value: string) => Promise<void>;
  copied: () => void;
  copyFailed: () => void;
};

export function launchCodexApproval(
  event: { preventDefault: () => void },
  verificationUrl: string,
  userCode: string,
  actions: CodexApprovalActions,
): boolean {
  const openedExternally = actions.openExternal?.(verificationUrl) ?? false;
  const popup = openedExternally
    ? null
    : actions.open(verificationUrl, CODEX_APPROVAL_POPUP_NAME, CODEX_APPROVAL_POPUP_FEATURES);
  if (openedExternally || popup) {
    event.preventDefault();
    popup?.focus();
  }
  try {
    void actions.copy(userCode).then(actions.copied, actions.copyFailed);
  } catch {
    actions.copyFailed();
  }
  return openedExternally || popup !== null;
}

function openApproval(event: MouseEvent<HTMLAnchorElement>, flow: ProviderDeviceFlow): void {
  launchCodexApproval(event, flow.verificationUrl, flow.userCode, {
    openExternal: (url) =>
      tryOpenExternalUrlInDesktopApp(url, window, () => toast.error("Couldn't open OpenAI sign-in in your browser")),
    open: (url, name, features) => window.open(url, name, features),
    copy: async (value) => {
      if ((await copyText(value)) === "failed") throw new Error("Clipboard unavailable");
    },
    copied: () => toast.success("Device code copied"),
    // The code stays on screen next to the link, so the toast only says how to copy it.
    copyFailed: () => showManualCopyToast(null),
  });
}

export function CodexDeviceStep({
  flow,
  secondsRemaining,
  busy,
  onGenerate,
  connectedLabel,
}: {
  flow: ProviderDeviceFlow;
  secondsRemaining: number;
  busy: boolean;
  onGenerate: () => void;
  connectedLabel?: string | null;
}): ReactElement {
  const expired = secondsRemaining === 0 || flow.status === "expired";
  const interrupted = flow.status === "cancelled" || flow.status === "error";
  return (
    <div className="space-y-4 text-sm leading-5">
      {flow.status === "completed" ? (
        <div role="status" className="flex items-start gap-3 rounded-lg bg-success/10 p-3">
          <CircleCheck aria-hidden="true" className="mt-0.5 size-5 shrink-0 text-success" />
          <p className="text-sm text-foreground">
            You're all set. Awesomic will use {connectedLabel || "this account"} automatically for eligible Codex turns.
          </p>
        </div>
      ) : expired ? (
        <div className="rounded-md border border-warning/40 bg-warning/10 p-4">
          <p className="font-medium text-foreground">This code expired</p>
          <p className="mt-1 text-muted-foreground">{PROVIDER_SUBSCRIPTION_ERROR_COPY.device_flow_expired}</p>
          <Button className="mt-3" type="button" variant="outline" disabled={busy} onClick={onGenerate}>
            <RefreshCw /> Generate new code
          </Button>
        </div>
      ) : interrupted ? (
        <div className="rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2">
          <p className="font-medium text-destructive">
            {flow.status === "cancelled" ? "This sign-in was cancelled" : "This sign-in could not finish"}
          </p>
          <p className="mt-1 text-muted-foreground">
            {flow.errorCode
              ? PROVIDER_SUBSCRIPTION_ERROR_COPY[flow.errorCode]
              : "Awesomic couldn't check this OpenAI sign-in. Generate a new code to try again."}
          </p>
          <Button className="mt-3" type="button" variant="outline" disabled={busy} onClick={onGenerate}>
            <RefreshCw /> Generate new code
          </Button>
        </div>
      ) : (
        <>
          <div className="grid gap-4 rounded-md border border-border bg-muted/20 p-3 sm:grid-cols-[1fr_auto] sm:items-center">
            <div>
              <p className="font-medium text-foreground">Step 2 of 3: Open OpenAI and enter the code</p>
              <p className="mt-1 text-muted-foreground">
                Open the trusted OpenAI page, enter the code, and return here. This dialog updates automatically.
              </p>
              <Button className="mt-3" asChild>
                <a
                  href={flow.verificationUrl}
                  target="_blank"
                  rel="noreferrer"
                  onClick={(event) => openApproval(event, flow)}
                >
                  Open OpenAI <ExternalLink />
                </a>
              </Button>
              <p className="mt-2 text-xs text-muted-foreground">The code is copied when you open OpenAI.</p>
            </div>
            <div
              role="img"
              aria-label="QR code for OpenAI device sign-in"
              data-qr-value={flow.verificationUrl}
              // The QR needs a light quiet zone to stay readable in dark mode.
              className="w-fit rounded-md border border-border bg-white p-2"
            >
              <QRCodeSVG aria-hidden="true" value={flow.verificationUrl} size={112} />
            </div>
          </div>
          <div className="flex items-center justify-between gap-3 rounded-md border border-border bg-background p-3">
            <div>
              <p className="text-xs text-muted-foreground">One-time code</p>
              <code className="mt-1 block text-base font-semibold tracking-widest text-foreground">
                {flow.userCode}
              </code>
            </div>
            <Button
              type="button"
              variant="outline"
              aria-label="Copy OpenAI device code"
              onClick={() => void copyWithToast(flow.userCode, "Device code copied")}
            >
              <Copy /> Copy
            </Button>
          </div>
          <p className="flex items-center gap-2 text-xs text-muted-foreground">
            <LoaderCircle className="size-4 animate-spin" />
            Step 3 of 3: Return here. Awesomic confirms automatically. Code expires in {secondsRemaining} seconds.
          </p>
        </>
      )}
    </div>
  );
}
