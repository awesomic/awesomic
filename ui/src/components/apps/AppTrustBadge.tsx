import { Check } from "lucide-react";
import type { AppTrust } from "@/api/apps";
import { Badge } from "@/components/ui";

/**
 * "Verified" means one thing on the Apps page: Awesomic tested sign-in, reading
 * and writing end to end. "Beta" apps work but are untested by us.
 */
export function AppTrustBadge({ trust, label }: { trust: AppTrust; label?: string }) {
  if (trust === "verified") {
    return (
      <Badge variant="success" className="gap-1">
        <Check className="size-2.5" />
        {label ?? "Verified"}
      </Badge>
    );
  }
  return <Badge variant="neutral">{label ?? "Beta"}</Badge>;
}
