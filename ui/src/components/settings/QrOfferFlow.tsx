import { type ReactNode, useCallback, useEffect, useMemo, useState } from "react";
import { createQrOffer, getQrOfferStatus, isQrCodeGone, type QrOffer } from "@/api/qr-login";
import { QrApproveForm, type QrApproveOutcome, QrApproveOutcomeView } from "@/components/qr-login/QrApproveForm";
import { QrCodeBox, QrCountdown } from "@/components/qr-login/qr-login-parts";
import { Button } from "@/components/ui";
import { QR_POLL_INTERVAL_MS, useRenewingQrCode, useVisibleInterval } from "@/hooks/use-qr-login";
import { buildQrLoginUrl, localQrDeadline } from "@/lib/qr-login-code";

interface Claim {
  code: string;
  deviceLabel: string;
}

type Title = { heading: string; description: string };

function useTitle(onTitle: (title: Title) => void, heading: string, description: string): void {
  useEffect(() => {
    onTitle({ heading, description });
  }, [onTitle, heading, description]);
}

/**
 * Show a code → wait for a device to claim it → type its number → done. An
 * unclaimed code renews itself for up to 10 minutes.
 */
export function QrOfferFlow({ onTitle, onClose }: { onTitle: (title: Title) => void; onClose: () => void }) {
  const { code: offer, failure, exhausted, onExpired, restart } = useRenewingQrCode<QrOffer>(createQrOffer);
  const [claim, setClaim] = useState<Claim | null>(null);
  const [outcome, setOutcome] = useState<QrApproveOutcome | null>(null);
  // Claimed, but this window never got the one-time approve code (another tab or a lost reply).
  const [handledElsewhere, setHandledElsewhere] = useState(false);
  const deadline = useMemo(() => (offer ? localQrDeadline(offer.expiresAt, Date.now()) : 0), [offer]);

  const tick = useCallback(async (): Promise<boolean> => {
    if (!offer) return false;
    try {
      const status = await getQrOfferStatus(offer.offerId);
      // The server hands the approve code out once: use it, or say this window can't approve.
      if (status.status === "claimed") {
        if (status.approveCode) {
          setClaim({ code: status.approveCode, deviceLabel: status.deviceLabel || "A new device" });
        } else {
          setHandledElsewhere(true);
        }
        return false;
      }
      if (status.status === "waiting") return true;
    } catch (error) {
      if (!isQrCodeGone(error)) return true;
    }
    onExpired();
    return false;
  }, [offer, onExpired]);
  useVisibleInterval(tick, QR_POLL_INTERVAL_MS, offer !== null && claim === null && !handledElsewhere);

  const deciding = claim !== null && outcome === null;
  const heading = deciding ? `${claim.deviceLabel} wants to sign in` : "Sign in on another device";
  const description = deciding
    ? "Type the number shown on that device."
    : outcome
      ? ""
      : "Scan this with the Awesomic app on the device you want to sign in.";
  useTitle(onTitle, heading, description);

  if (outcome && claim) {
    return (
      <Stack>
        <QrApproveOutcomeView outcome={outcome} deviceLabel={claim.deviceLabel} />
        <Button type="button" className="!h-11 w-full" onClick={onClose}>
          Done
        </Button>
      </Stack>
    );
  }
  if (claim) return <QrApproveForm code={claim.code} onDone={setOutcome} />;

  const stopped =
    failure === "rate-limited"
      ? "Too many codes — try again in a few minutes."
      : failure === "error"
        ? "Couldn't make a code. Check your connection and try again."
        : handledElsewhere
          ? "A device scanned this code, but it can be approved only in the window that got it first. Start again here."
          : exhausted
            ? "This code expired."
            : null;
  if (stopped) {
    return (
      <Stack>
        <p className="text-center text-sm text-muted-foreground" role="status">
          {stopped}
        </p>
        <Button
          type="button"
          variant="outline"
          className="!h-11 w-full"
          onClick={() => {
            setHandledElsewhere(false);
            restart();
          }}
        >
          New code
        </Button>
      </Stack>
    );
  }
  return (
    <Stack>
      <QrCodeBox
        value={offer ? buildQrLoginUrl(window.location.origin, "offer", offer.code) : null}
        label="QR code to sign in on another device"
      />
      {offer ? <QrCountdown deadline={deadline} /> : null}
    </Stack>
  );
}

function Stack({ children }: { children: ReactNode }) {
  return <div className="flex flex-col items-center gap-4 py-2">{children}</div>;
}
