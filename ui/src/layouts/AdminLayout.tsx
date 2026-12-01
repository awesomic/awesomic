// Not in the open-source edition. Private source: same path.
import { Navigate } from "react-router-dom";

/** No admin area in this edition: an admin who opens /admin lands on home. */
export function AdminLayout() {
  return <Navigate to="/" replace />;
}
