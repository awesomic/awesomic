import { lazy } from "react";
import { ProtectedRoute } from "@/components/shell/ProtectedRoute";

const ConnectAwesomicPage = lazy(() =>
  import("@/pages/ConnectAwesomicPage").then((m) => ({ default: m.ConnectAwesomicPage })),
);
const AwesomicSettingsPage = lazy(() =>
  import("@/pages/AwesomicSettingsPage").then((m) => ({ default: m.AwesomicSettingsPage })),
);

/** The full-screen first-run step, outside the Studio shell. */
export function ConnectAwesomicRoute() {
  return (
    <ProtectedRoute>
      <ConnectAwesomicPage />
    </ProtectedRoute>
  );
}

/** Settings → Awesomic, inside the settings layout (already behind `ProtectedRoute`). */
export function AwesomicSettingsRoute() {
  return <AwesomicSettingsPage />;
}
