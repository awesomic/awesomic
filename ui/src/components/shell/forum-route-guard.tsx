import type { ReactNode } from "react";
import { Navigate } from "react-router-dom";
import { HOME_PATH } from "@/lib/new-task-draft";
import { isNativeShell } from "@/lib/runtime-platform";
import { ProtectedRoute } from "./ProtectedRoute";

export function ForumRouteGuard({
  children,
  legacyFeedback = false,
}: {
  children?: ReactNode;
  legacyFeedback?: boolean;
}) {
  return (
    <ProtectedRoute>
      {isNativeShell() ? (
        <Navigate to={HOME_PATH} replace />
      ) : legacyFeedback ? (
        <Navigate to="/forum" replace />
      ) : (
        children
      )}
    </ProtectedRoute>
  );
}
