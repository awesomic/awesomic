import { useEffect, useState } from "react";
import { getInstallRequiredApi } from "@/api/auth";

/**
 * Whether this Studio still needs its first account. Read fresh on each mount
 * (never cached for the page's lifetime): it flips to false the moment the
 * owner finishes /install. `null` while unknown; a failed read counts as
 * installed, so an unreachable worker never traps a visitor on /install.
 */
export function useInstallRequired(): boolean | null {
  const [required, setRequired] = useState<boolean | null>(null);
  useEffect(() => {
    let active = true;
    getInstallRequiredApi()
      .then((value) => active && setRequired(value))
      .catch(() => active && setRequired(false));
    return () => {
      active = false;
    };
  }, []);
  return required;
}
