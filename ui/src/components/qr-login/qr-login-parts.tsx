import { QRCodeSVG } from "qrcode.react";
import { Link } from "react-router-dom";
import { Skeleton } from "@/components/ui";
import { useNow } from "@/hooks/use-qr-login";
import { mobileAppHref } from "@/lib/download-apps";
import { formatCountdown } from "@/lib/qr-login-code";

/**
 * A scannable code on a white card (QR readers need the contrast in dark mode too).
 * `data-sentry-block` keeps it out of session replays.
 */
export function QrCodeBox({ value, label }: { value: string | null; label: string }) {
  if (!value) return <Skeleton className="mx-auto size-54 rounded-2xl" aria-label="Loading QR code" />;
  return (
    <div
      role="img"
      aria-label={label}
      data-sentry-block
      className="mx-auto w-fit rounded-2xl border border-border bg-white p-3 shadow-sm"
    >
      <QRCodeSVG aria-hidden="true" value={value} size={192} marginSize={0} />
    </div>
  );
}

/** The 2-digit number a person reads here and types on the other device. */
export function QrMatchNumber({ number, label }: { number: string; label: string }) {
  return (
    <div className="flex flex-col items-center gap-1.5">
      <p className="font-heading text-6xl font-semibold tabular-nums tracking-[0.2em] text-foreground" data-qr-number>
        {number}
      </p>
      <p className="text-center text-sm text-muted-foreground">{label}</p>
    </div>
  );
}

/** "Expires in 1:42", quiet. */
export function QrCountdown({ deadline }: { deadline: number }) {
  const now = useNow(true);
  return (
    <p className="text-center text-xs tabular-nums text-muted-foreground" aria-live="off">
      Expires in {formatCountdown(deadline - now)}
    </p>
  );
}

/** "Don't have the app? iPhone · Android" — store links, or the download page until they exist. */
export function GetTheAppLinks() {
  return (
    <p className="text-center text-xs text-muted-foreground">
      Don't have the app? <AppLink platform="ios" label="iPhone" /> · <AppLink platform="android" label="Android" />
    </p>
  );
}

function AppLink({ platform, label }: { platform: "ios" | "android"; label: string }) {
  const href = mobileAppHref(platform);
  const className = "font-medium text-foreground underline-offset-4 hover:underline";
  return href.startsWith("/") ? (
    <Link to={href} className={className}>
      {label}
    </Link>
  ) : (
    <a href={href} target="_blank" rel="noreferrer" className={className}>
      {label}
    </a>
  );
}
