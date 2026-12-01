import { Monitor, QrCode, ScanLine, Smartphone } from "lucide-react";
import { useCallback, useEffect, useState } from "react";
import { useNavigate } from "react-router-dom";
import { toast } from "sonner";
import {
  type AccountSession,
  listAccountSessions,
  signOutAccountSession,
  signOutOtherAccountSessions,
} from "@/api/account-sessions";
import { ApiError } from "@/api/client";
import { WebQrScanDialog } from "@/components/qr-login/WebQrScanDialog";
import { Badge, Button, ConfirmDialog, Skeleton } from "@/components/ui";
import { routeScannedQrValue, useQrScan } from "@/hooks/use-qr-scan";
import { canScanWithWebCamera } from "@/lib/web-qr-camera";
import { useAuthStore } from "@/stores/auth-store";
import { QrOfferDialog } from "./QrOfferDialog";

const PHONE_LABEL = /iPhone|iPad|Android/i;

/** "today", "yesterday", or a short date — when a session was signed in. */
function signedInWhen(createdAt: number, now = Date.now()): string {
  const day = (value: number) => new Date(value).toDateString();
  if (day(createdAt) === day(now)) return "Signed in today";
  if (day(createdAt) === day(now - 86_400_000)) return "Signed in yesterday";
  const sameYear = new Date(createdAt).getFullYear() === new Date(now).getFullYear();
  const date = new Date(createdAt).toLocaleDateString(undefined, {
    month: "short",
    day: "numeric",
    ...(sameYear ? {} : { year: "numeric" }),
  });
  return `Signed in ${date}`;
}

/**
 * Settings › Account › Devices: where this account is signed in on this Studio
 * host, signing any other device out, and signing a new one in with a QR code.
 */
export function DevicesSection() {
  const isImpersonating = useAuthStore((state) => state.isImpersonating);
  const navigate = useNavigate();
  // The app scans with its native camera; a browser with a camera scans in the page.
  const nativeScan = useQrScan();
  const [webScanAvailable] = useState(() => nativeScan === null && canScanWithWebCamera());
  const [webScanOpen, setWebScanOpen] = useState(false);
  const [sessions, setSessions] = useState<AccountSession[] | null>(null);
  const [failed, setFailed] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const [confirmOthers, setConfirmOthers] = useState(false);
  const [qrOpen, setQrOpen] = useState(false);

  const load = useCallback(async () => {
    setFailed(false);
    try {
      setSessions(await listAccountSessions());
    } catch {
      setFailed(true);
    }
  }, []);

  useEffect(() => {
    if (!isImpersonating) void load();
  }, [isImpersonating, load]);

  async function signOut(session: AccountSession) {
    setBusy(session.id);
    try {
      await signOutAccountSession(session.id);
      setSessions((list) => list?.filter((item) => item.id !== session.id) ?? null);
      toast.success(`Signed out ${session.deviceLabel ?? "that device"}`);
    } catch (error) {
      if (error instanceof ApiError && error.status === 404) {
        // Already signed out elsewhere: the list was stale.
        setSessions((list) => list?.filter((item) => item.id !== session.id) ?? null);
      } else {
        toast.error("Couldn't sign that device out. Try again.");
      }
    } finally {
      setBusy(null);
    }
  }

  async function signOutOthers() {
    setBusy("others");
    try {
      const revoked = await signOutOtherAccountSessions();
      setSessions((list) => list?.filter((item) => item.current) ?? null);
      toast.success(revoked === 1 ? "Signed out 1 other device" : `Signed out ${revoked} other devices`);
    } catch {
      toast.error("Couldn't sign the other devices out. Try again.");
    } finally {
      setBusy(null);
    }
  }

  const others = sessions?.filter((session) => !session.current).length ?? 0;

  return (
    <section
      className="style-mira mt-5 rounded-lg border border-border bg-background p-3 phone:p-4"
      aria-label="Devices"
    >
      <p className="text-sm font-medium text-foreground phone:text-base">Devices</p>
      <p className="mt-1 text-xs leading-5 text-muted-foreground phone:text-sm">
        Where you're signed in. Sign out anything you don't recognize.
      </p>

      {isImpersonating ? (
        <p className="mt-3 text-xs text-muted-foreground">
          Stop impersonating to see or change this account's devices.
        </p>
      ) : (
        <>
          <div className="mt-3 divide-y divide-border overflow-hidden rounded-md border border-border">
            {sessions === null && !failed ? (
              <div className="flex flex-col gap-2 p-3" aria-busy="true">
                <Skeleton className="h-5 w-2/3" />
                <Skeleton className="h-5 w-1/2" />
              </div>
            ) : failed ? (
              <div className="flex items-center justify-between gap-2 p-3 text-xs text-muted-foreground">
                Couldn't load your devices.
                <Button type="button" variant="ghost" size="sm" onClick={() => void load()}>
                  Try again
                </Button>
              </div>
            ) : (
              sessions?.map((session) => {
                const Icon = PHONE_LABEL.test(session.deviceLabel ?? "") ? Smartphone : Monitor;
                return (
                  <div key={session.id} className="flex min-h-12 items-center gap-3 px-3 py-2" data-session-row>
                    <Icon aria-hidden="true" className="size-4 shrink-0 text-muted-foreground" />
                    <div className="grid min-w-0 flex-1">
                      <span className="flex min-w-0 items-center gap-2">
                        <span className="truncate text-sm text-foreground">
                          {session.deviceLabel ?? "Unknown device"}
                        </span>
                        {session.current ? (
                          <Badge variant="success" className="shrink-0">
                            This device
                          </Badge>
                        ) : null}
                      </span>
                      <span className="text-xs text-muted-foreground">{signedInWhen(session.createdAt)}</span>
                    </div>
                    {session.current ? null : (
                      <Button
                        type="button"
                        variant="ghost"
                        size="sm"
                        className="text-muted-foreground hover:text-destructive"
                        disabled={busy !== null}
                        onClick={() => void signOut(session)}
                      >
                        {busy === session.id ? "Signing out…" : "Sign out"}
                      </Button>
                    )}
                  </div>
                );
              })
            )}
          </div>

          <div className="mt-3 flex flex-wrap items-center gap-2">
            <Button type="button" variant="secondary" className="phone:w-full" onClick={() => setQrOpen(true)}>
              <QrCode />
              Sign in another device
            </Button>
            {nativeScan || webScanAvailable ? (
              <Button
                type="button"
                variant="outline"
                className="phone:w-full"
                onClick={() => (nativeScan ? void nativeScan() : setWebScanOpen(true))}
              >
                <ScanLine />
                Scan QR code
              </Button>
            ) : null}
            {others > 1 ? (
              <Button
                type="button"
                variant="ghost"
                className="text-destructive hover:text-destructive phone:w-full sm:ml-auto"
                disabled={busy !== null}
                onClick={() => setConfirmOthers(true)}
              >
                Sign out all other devices
              </Button>
            ) : null}
          </div>
        </>
      )}

      <QrOfferDialog
        open={qrOpen}
        onOpenChange={(open) => {
          setQrOpen(open);
          if (!open) void load();
        }}
      />
      <WebQrScanDialog
        open={webScanOpen}
        onOpenChange={setWebScanOpen}
        onScanned={(value) => void routeScannedQrValue(value, navigate, true)}
      />
      <ConfirmDialog
        open={confirmOthers}
        onOpenChange={setConfirmOthers}
        title="Sign out all other devices?"
        description="They'll need to sign in again. This device stays signed in."
        confirmLabel="Sign out"
        destructive
        onConfirm={() => void signOutOthers()}
      />
    </section>
  );
}
