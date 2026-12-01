import { type ReactNode, useEffect, useState } from "react";
import { Navigate } from "react-router-dom";
import { ApiError } from "../../api/client";
import { workItemsApi } from "../../api/work-items";
import { isChatV1Enabled } from "../../lib/chat-v1";
import { isUuid } from "../../lib/uuid";
import { useAuthStore } from "../../stores/auth-store";
import { Button } from "../ui";
import { type PrimaryRoute, primaryLookupFailure, resolvePrimaryRoute } from "./primary-route";
export function TaskPrimaryResolver({
  taskId,
  children,
  loading,
  renderChat,
}: {
  taskId: string | undefined;
  children: ReactNode;
  loading: ReactNode;
  renderChat: (chatId: string) => ReactNode;
}) {
  const enabled = useAuthStore((s) => isChatV1Enabled(s.user));
  const generation = useAuthStore((s) => s.accessGeneration);
  const [retry, setRetry] = useState(0);
  const key = `${taskId}:${generation}:${retry}`;
  const [snapshot, setSnapshot] = useState<{ key: string; route: PrimaryRoute } | null>(null);
  const applicable = enabled && !!taskId && isUuid(taskId);
  useEffect(() => {
    if (!applicable || !taskId) {
      setSnapshot(null);
      return;
    }
    let active = true;
    void workItemsApi.get(taskId).then(
      (detail) => {
        if (active) setSnapshot({ key, route: resolvePrimaryRoute(taskId, detail.chats) });
      },
      (error) => {
        if (active)
          setSnapshot({
            key,
            route: primaryLookupFailure(error instanceof ApiError ? error.status : undefined),
          });
      },
    );
    return () => {
      active = false;
    };
  }, [applicable, taskId, key]);
  if (!applicable) return children;
  if (snapshot?.key !== key) return loading;
  if (snapshot.route.kind === "legacy") return children;
  if (snapshot.route.kind === "chat") return renderChat(snapshot.route.chatId);
  if (snapshot.route.kind === "redirect") return <Navigate replace to={`/tasks/${snapshot.route.chatId}`} />;
  return (
    <main className="space-y-3 p-6">
      <p role="alert">This task's primary conversation is unavailable or you no longer have access.</p>
      <Button
        variant="outline"
        onClick={() => {
          setSnapshot(null);
          setRetry((value) => value + 1);
        }}
      >
        Retry
      </Button>
    </main>
  );
}
