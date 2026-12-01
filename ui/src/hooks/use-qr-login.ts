import { useCallback, useEffect, useRef, useState } from "react";
import {
  completeQrRequest,
  getQrRequestStatus,
  isQrApproverSignedOut,
  isQrCodeGone,
  isQrRateLimited,
  isQrSignInRefused,
  type QrRequesterTicket,
} from "../api/qr-login";
import { localQrDeadline, QR_RENEW_CAP_MS } from "../lib/qr-login-code";
import { useAuthStore } from "../stores/auth-store";

export const QR_POLL_INTERVAL_MS = 2000;

function documentVisible(): boolean {
  return typeof document === "undefined" || document.visibilityState !== "hidden";
}

/**
 * Runs `tick` every `intervalMs` while the page is visible, and once right away
 * when it comes back into view. `tick` returns false to stop.
 */
export function useVisibleInterval(tick: () => Promise<boolean>, intervalMs: number, enabled: boolean): void {
  const tickRef = useRef(tick);
  tickRef.current = tick;
  useEffect(() => {
    if (!enabled) return;
    let stopped = false;
    let running = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const schedule = () => {
      clearTimeout(timer);
      if (!stopped && documentVisible()) timer = setTimeout(run, intervalMs);
    };
    const run = () => {
      if (stopped || running) return;
      running = true;
      void tickRef
        .current()
        .catch(() => true)
        .then((keepGoing) => {
          running = false;
          if (keepGoing === false) stopped = true;
          else schedule();
        });
    };
    const onVisibility = () => {
      if (documentVisible()) run();
    };
    schedule();
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      stopped = true;
      clearTimeout(timer);
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [enabled, intervalMs]);
}

/** A clock that ticks once a second while `enabled`, for countdowns and "12 s ago". */
export function useNow(enabled: boolean): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!enabled) return;
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [enabled]);
  return now;
}

export type QrRequesterStatus =
  | "pending"
  | "confirm"
  | "not-me"
  | "signing-in"
  | "signed-in"
  | "denied"
  | "expired"
  | "approver-signed-out"
  | "confirm-expired"
  | "refused"
  | "error";

export interface QrRequesterSignIn {
  status: QrRequesterStatus;
  /** While `confirm`: the account the approval would sign this device into. */
  account: { email: string; name: string } | null;
  confirm: () => void;
  reject: () => void;
}

/**
 * The device waiting to be signed in: polls its request while visible and, once
 * the signed-in device approves, exchanges it for a session through the same
 * `adoptLoginResponse` a password sign-in uses. Starts over for each new ticket.
 *
 * `confirmAccount`: anyone who can see this screen could approve it from their own
 * account, so the device names that account (from the approved status) and completes
 * only on "Continue"; until then no session exists, and "Not me" just walks away.
 * The offer flow names the account up front.
 */
export function useQrRequesterSignIn(
  ticket: QrRequesterTicket | null,
  { confirmAccount = false }: { confirmAccount?: boolean } = {},
): QrRequesterSignIn {
  const adoptLoginResponse = useAuthStore((state) => state.adoptLoginResponse);
  const [state, setState] = useState<{ ticket: QrRequesterTicket | null; status: QrRequesterStatus }>({
    ticket,
    status: "pending",
  });
  const [named, setNamed] = useState<{ ticket: QrRequesterTicket; account: { email: string; name: string } } | null>(
    null,
  );
  const deadline = useRef(0);
  const completing = useRef<QrRequesterTicket | null>(null);
  if (state.ticket !== ticket) setState({ ticket, status: "pending" });
  const status = state.ticket === ticket ? state.status : "pending";

  useEffect(() => {
    if (ticket) deadline.current = localQrDeadline(ticket.expiresAt, Date.now());
  }, [ticket]);

  const settle = useCallback(
    (forTicket: QrRequesterTicket, next: QrRequesterStatus) =>
      setState((current) => (current.ticket === forTicket ? { ticket: forTicket, status: next } : current)),
    [],
  );

  const completeSignIn = useCallback(
    async (forTicket: QrRequesterTicket, afterConfirm = false): Promise<boolean> => {
      if (completing.current === forTicket) return false;
      completing.current = forTicket;
      settle(forTicket, "signing-in");
      try {
        await adoptLoginResponse(await completeQrRequest(forTicket));
        settle(forTicket, "signed-in");
      } catch (error) {
        settle(
          forTicket,
          isQrCodeGone(error)
            ? afterConfirm
              ? "confirm-expired"
              : "expired"
            : isQrApproverSignedOut(error)
              ? "approver-signed-out"
              : isQrSignInRefused(error)
                ? "refused"
                : "error",
        );
      }
      return false;
    },
    [adoptLoginResponse, settle],
  );

  const tick = useCallback(async (): Promise<boolean> => {
    if (!ticket) return false;
    if (Date.now() > deadline.current + 5000) {
      settle(ticket, "expired");
      return false;
    }
    let remote: Awaited<ReturnType<typeof getQrRequestStatus>>;
    try {
      remote = await getQrRequestStatus(ticket);
    } catch (error) {
      if (!isQrCodeGone(error)) return true; // A blip: keep asking until the code expires.
      settle(ticket, "expired");
      return false;
    }
    if (remote.status === "pending") return true;
    if (remote.status !== "approved") {
      settle(ticket, remote.status);
      return false;
    }
    // Ask first: no session exists until Continue calls complete. No name, no sign-in.
    if (confirmAccount) {
      if (remote.account) {
        setNamed({ ticket, account: remote.account });
        settle(ticket, "confirm");
      } else {
        settle(ticket, "error");
      }
      return false;
    }
    return completeSignIn(ticket);
  }, [completeSignIn, confirmAccount, settle, ticket]);

  useVisibleInterval(tick, QR_POLL_INTERVAL_MS, ticket !== null && status === "pending");

  const account = named && named.ticket === ticket ? named.account : null;
  const confirm = useCallback(() => {
    if (ticket && status === "confirm") void completeSignIn(ticket, true);
  }, [completeSignIn, status, ticket]);
  // "Not me": nothing to undo, no session was issued; the approval expires on its own.
  const reject = useCallback(() => {
    if (ticket && status === "confirm") settle(ticket, "not-me");
  }, [settle, status, ticket]);

  return { status, account: status === "confirm" ? account : null, confirm, reject };
}

export type QrCodeFailure = "rate-limited" | "error" | null;

/**
 * A short-lived code, minted on mount, that renews itself when it expires for up
 * to 10 minutes from when it was first shown; after that the person asks for a new one.
 */
export function useRenewingQrCode<T>(create: () => Promise<T>) {
  const [code, setCode] = useState<T | null>(null);
  const [failure, setFailure] = useState<QrCodeFailure>(null);
  const [exhausted, setExhausted] = useState(false);
  const startedAt = useRef(0);
  const generation = useRef(0);
  const mounted = useRef(true);
  const createRef = useRef(create);
  createRef.current = create;

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  const load = useCallback(async (fresh: boolean) => {
    const current = ++generation.current;
    if (fresh) startedAt.current = Date.now();
    setCode(null);
    setFailure(null);
    setExhausted(false);
    try {
      const next = await createRef.current();
      if (mounted.current && current === generation.current) setCode(next);
    } catch (error) {
      if (mounted.current && current === generation.current)
        setFailure(isQrRateLimited(error) ? "rate-limited" : "error");
    }
  }, []);

  // Once per mount (a StrictMode re-run must not mint a second code).
  const requested = useRef(false);
  useEffect(() => {
    if (requested.current) return;
    requested.current = true;
    void load(true);
  }, [load]);

  /** The shown code expired or was used up: renew it, unless 10 minutes have passed. */
  const onExpired = useCallback(() => {
    if (Date.now() - startedAt.current < QR_RENEW_CAP_MS) void load(false);
    else {
      generation.current += 1;
      setCode(null);
      setExhausted(true);
    }
  }, [load]);

  const restart = useCallback(() => void load(true), [load]);

  return { code, failure, exhausted, onExpired, restart };
}
