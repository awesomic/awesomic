import { useEffect } from "react";
import { Link, useLocation } from "react-router-dom";
import { AWESOMIC_SETTINGS_PATH } from "@/lib/awesomic-paths";
import { EXPLORE_PATH } from "@/lib/new-task-path";
import { useAuthStore } from "@/stores/auth-store";
import { useAwesomicConnectionStore } from "@/stores/awesomic-connection-store";

export const AWESOMIC_NOT_CONNECTED_COPY = "Not connected to Awesomic — Awesomic skills, apps and trends are off.";

/**
 * Inside the signed-in shell: one banner while this Studio is not connected. Connecting is never
 * forced: the owner lands in the app and can connect from this banner or Settings → Awesomic.
 * Renders nothing on Awesomic itself (`enabled: false`) or before the first read answers, and
 * nothing on Explore, where the native unlock blocks (`AwesomicUnlock`) already make the offer.
 */
export function AwesomicConnectionNotice() {
  const userId = useAuthStore((s) => s.user?.id ?? null);
  const connection = useAwesomicConnectionStore((s) => s.connection);
  const load = useAwesomicConnectionStore((s) => s.load);
  const onExplore = useLocation().pathname.replace(/\/+$/, "") === EXPLORE_PATH;

  useEffect(() => {
    if (userId) void load();
  }, [userId, load]);

  if (!connection?.enabled || connection.status === "connected" || onExplore) return null;
  return (
    <div role="status" className="flex shrink-0 items-center gap-3 border-b bg-muted/50 px-4 py-2 text-sm">
      <span className="min-w-0 flex-1 text-muted-foreground">{AWESOMIC_NOT_CONNECTED_COPY}</span>
      {connection.canManage ? (
        <Link
          to={AWESOMIC_SETTINGS_PATH}
          className="shrink-0 font-medium text-foreground underline-offset-4 hover:underline"
        >
          Connect
        </Link>
      ) : null}
    </div>
  );
}
