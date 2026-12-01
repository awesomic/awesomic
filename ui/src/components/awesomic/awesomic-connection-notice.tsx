import { useEffect } from "react";
import { Link, Navigate } from "react-router-dom";
import { AWESOMIC_SETTINGS_PATH, CONNECT_AWESOMIC_PATH } from "@/lib/awesomic-paths";
import { useAuthStore } from "@/stores/auth-store";
import { useAwesomicConnectionStore } from "@/stores/awesomic-connection-store";

export const AWESOMIC_NOT_CONNECTED_COPY = "Not connected to Awesomic — Awesomic skills, apps and trends are off.";

/**
 * Inside the signed-in shell: sends the admin to the first-run Connect step until they connect
 * or continue without Awesomic, and shows one banner while this Studio is not connected.
 * Renders nothing on Awesomic itself (`enabled: false`) or before the first read answers.
 */
export function AwesomicConnectionNotice() {
  const userId = useAuthStore((s) => s.user?.id ?? null);
  const connection = useAwesomicConnectionStore((s) => s.connection);
  const load = useAwesomicConnectionStore((s) => s.load);

  useEffect(() => {
    if (userId) void load();
  }, [userId, load]);

  if (!connection?.enabled || connection.status === "connected") return null;
  if (connection.stepRequired) return <Navigate to={CONNECT_AWESOMIC_PATH} replace />;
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
