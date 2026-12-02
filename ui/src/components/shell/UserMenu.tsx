import { useEffect, useRef, useState } from "react";
import { useNavigate } from "react-router-dom";
import { ADMIN_DEFAULT_PATH, ADMIN_SECTIONS } from "@/lib/admin-sections";
import { displayEmail, personLabel } from "@/lib/display-email";
import { useBillingVisible } from "@/lib/internal-admission";
import { isNativeShell } from "@/lib/runtime-platform";
import { canManageTeamSettings } from "@/lib/settings-nav";
import { useAuthStore } from "@/stores/auth-store";
import { useBillingStore } from "@/stores/billing-store";

interface UserMenuPanelProps {
  onClose: () => void;
  /** Caller owns the modal so it survives the panel unmounting on menu close. */
}

function BalanceBlock({
  status,
  loading,
  onUpgrade,
}: {
  status: ReturnType<typeof useBillingStore.getState>["status"];
  loading: boolean;
  onUpgrade?: (() => void) | undefined;
}) {
  if (loading && !status) {
    return <div className="px-2 py-1.5 text-xs text-muted-foreground">Loading balance…</div>;
  }
  if (!status || status.limit <= 0) {
    if (!onUpgrade)
      return (
        <div className="px-2 py-1.5 text-xs text-muted-foreground">
          {status?.planName ?? "Free plan"} — account balance
        </div>
      );
    return (
      <button
        type="button"
        onClick={onUpgrade}
        className="w-full rounded-md px-2 py-1.5 text-left text-xs text-muted-foreground transition-colors hover:bg-muted/50 hover:text-foreground"
      >
        <span className="block font-medium text-foreground">{status?.planName ?? "Free plan"}</span>
        <span className="block text-muted-foreground">Upgrade to top up</span>
      </button>
    );
  }
  const credits = Math.max(0, status.creditBalance);
  const limit = status.limit;
  const ratio = limit > 0 ? Math.min(1, credits / limit) : 0;
  return (
    <div className="space-y-1.5 px-2 py-1.5">
      <div className="flex items-center justify-between text-xs">
        <span className="text-muted-foreground">Credits</span>
        <span className="font-mono tabular-nums text-foreground">
          ${credits.toFixed(2)} <span className="text-muted-foreground">/ ${limit.toFixed(2)}</span>
        </span>
      </div>
      {limit > 0 && (
        <div className="h-1 w-full overflow-hidden rounded-full bg-muted/50">
          <div
            aria-hidden="true"
            className={
              ratio <= 0.1 ? "h-full bg-destructive" : ratio <= 0.3 ? "h-full bg-warning" : "h-full bg-foreground"
            }
            style={{ width: `${ratio * 100}%` }}
          />
        </div>
      )}
    </div>
  );
}

export function UserMenuPanel({ onClose }: UserMenuPanelProps) {
  const navigate = useNavigate();
  const user = useAuthStore((s) => s.user);
  const logout = useAuthStore((s) => s.logout);
  const billingStatus = useBillingStore((s) => s.status);
  const billingLoading = useBillingStore((s) => s.isLoading);
  const billingError = useBillingStore((s) => s.error);
  const fetchBillingStatus = useBillingStore((s) => s.fetchStatus);
  const billingVisible = useBillingVisible();

  useEffect(() => {
    if (billingVisible && !billingStatus && !billingLoading && !billingError) void fetchBillingStatus();
  }, [billingStatus, billingLoading, billingError, billingVisible, fetchBillingStatus]);

  if (!user) return null;
  return (
    <div className="bg-card border rounded-lg shadow-sm rounded-lg p-2 min-w-[220px] animate-scale-in">
      <div className="px-2 py-1.5">
        <p className="text-sm font-medium text-foreground">{user.name}</p>
        <p className="text-xs text-muted-foreground">{displayEmail(user.email)}</p>
        {user.teamName && <p className="text-xs text-muted-foreground mt-0.5">{user.teamName}</p>}
      </div>
      <div className="border-t border-white/10 my-1" />
      {billingVisible && (
        <BalanceBlock
          status={billingStatus}
          loading={billingLoading}
          onUpgrade={
            isNativeShell()
              ? undefined
              : () => {
                  onClose();
                  navigate("/settings/billing");
                }
          }
        />
      )}
      {billingVisible && <div className="border-t border-white/10 my-1" />}
      {user.role === "admin" && ADMIN_SECTIONS.length > 0 && (
        <button
          onClick={() => {
            onClose();
            navigate(ADMIN_DEFAULT_PATH);
          }}
          className="text-muted-foreground text-sm hover:bg-muted/50 hover:text-foreground rounded px-2 py-1 w-full text-left cursor-pointer transition-colors"
        >
          Admin
        </button>
      )}
      <button
        onClick={() => {
          onClose();
          navigate("/settings/account");
        }}
        className="text-muted-foreground text-sm hover:bg-muted/50 hover:text-foreground rounded px-2 py-1 w-full text-left cursor-pointer transition-colors"
      >
        Edit profile
      </button>
      <button
        onClick={() => {
          onClose();
          navigate(`/u/${user.id}`);
        }}
        className="text-muted-foreground text-sm hover:bg-muted/50 hover:text-foreground rounded px-2 py-1 w-full text-left cursor-pointer transition-colors"
      >
        Public profile
      </button>
      {billingVisible && !isNativeShell() && (
        <button
          onClick={() => {
            onClose();
            navigate("/settings/billing");
          }}
          className="text-muted-foreground text-sm hover:bg-muted/50 hover:text-foreground rounded px-2 py-1 w-full text-left cursor-pointer transition-colors"
        >
          Plans &amp; pricing
        </button>
      )}
      <button
        onClick={() => {
          onClose();
          navigate("/settings/usage");
        }}
        className="text-muted-foreground text-sm hover:bg-muted/50 hover:text-foreground rounded px-2 py-1 w-full text-left cursor-pointer transition-colors"
      >
        Usage
      </button>
      {canManageTeamSettings(user) && (
        <button
          onClick={() => {
            onClose();
            navigate("/settings/team");
          }}
          className="text-muted-foreground text-sm hover:bg-muted/50 hover:text-foreground rounded px-2 py-1 w-full text-left cursor-pointer transition-colors"
        >
          Team Settings
        </button>
      )}
      <button
        onClick={async () => {
          onClose();
          await logout();
        }}
        className="text-red-400 text-sm hover:bg-white/5 rounded px-2 py-1 w-full text-left cursor-pointer transition-colors"
      >
        Sign Out
      </button>
    </div>
  );
}

export function UserMenu({ connectionStatus }: { connectionStatus?: string | undefined }) {
  const user = useAuthStore((s) => s.user);
  const [open, setOpen] = useState(false);
  // Local fallback flag — flips true when the avatar <img> 404s/errors so we
  // re-render with the initials. Resets when avatarUrl changes (user uploads
  // a new one) so a successful upload after a missed fetch recovers without
  // a remount. Keyed by the URL itself.
  const [avatarBroken, setAvatarBroken] = useState(false);
  const menuRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    function handleClickOutside(e: MouseEvent) {
      if (menuRef.current && !menuRef.current.contains(e.target as Node)) {
        setOpen(false);
      }
    }

    if (open) {
      document.addEventListener("click", handleClickOutside);
      return () => document.removeEventListener("click", handleClickOutside);
    }
  }, [open]);

  // Reset the broken flag whenever the user uploads a new avatar — the URL
  // changes (cache-bust) and the new bytes deserve a fresh fetch attempt.
  // biome-ignore lint/correctness/useExhaustiveDependencies: avatarBroken intentionally not depended on
  useEffect(() => {
    setAvatarBroken(false);
  }, [user?.avatarUrl]);

  if (!user) return null;

  const initials = personLabel(user).charAt(0).toUpperCase();
  const showAvatarImg = !!user.avatarUrl && !avatarBroken;

  return (
    <div ref={menuRef} className="relative">
      <button
        data-testid="user-menu-trigger"
        onClick={() => setOpen(!open)}
        className="relative w-8 h-8 rounded-full overflow-hidden bg-foreground text-white flex items-center justify-center text-sm font-medium cursor-pointer hover:opacity-90 transition-opacity"
      >
        {showAvatarImg ? (
          <img
            src={user.avatarUrl ?? ""}
            alt=""
            className="w-full h-full object-cover"
            onError={() => setAvatarBroken(true)}
          />
        ) : (
          initials
        )}
        {connectionStatus && connectionStatus !== "idle" && connectionStatus !== "disconnected" && (
          <span
            title={
              connectionStatus === "connected"
                ? "Connected"
                : connectionStatus === "connecting"
                  ? "Connecting..."
                  : connectionStatus === "reconnecting"
                    ? "Reconnecting..."
                    : connectionStatus
            }
            className={`absolute -top-0.5 -right-0.5 w-2.5 h-2.5 rounded-full border-2 border-primary ${
              connectionStatus === "connected"
                ? "bg-success"
                : connectionStatus === "connecting" || connectionStatus === "reconnecting"
                  ? "bg-warning animate-pulse"
                  : "bg-white/30"
            }`}
          />
        )}
      </button>

      {open && (
        <div className="absolute top-10 right-0 z-50">
          <UserMenuPanel onClose={() => setOpen(false)} />
        </div>
      )}
    </div>
  );
}
