// Not in the open-source edition. Private source: same path.
//
// A group's Codex route is an Awesomic Cloud setting: in this edition every group is on the standard
// route, so there is no badge and no picker.
import type { CodexRoute } from "@/lib/company-codex-route";

export function TeamGroupCodexRouteBadge(_props: { route: CodexRoute }) {
  return null;
}

export function TeamGroupCodexRouteField(_props: {
  value: CodexRoute;
  onChange: (route: CodexRoute) => void;
  disabled: boolean;
}) {
  return null;
}
