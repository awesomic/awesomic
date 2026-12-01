import { useMemo } from "react";
import { useSearchParams } from "react-router-dom";
import { exploreTalentReturnTo } from "@/lib/explore-talent-intent";

/** Where a sign-up started on this page lands so a Match Now link's picks survive it; null without any. */
export function useExploreTalentReturnTo(): string | null {
  const [searchParams] = useSearchParams();
  return useMemo(() => exploreTalentReturnTo(searchParams), [searchParams]);
}
