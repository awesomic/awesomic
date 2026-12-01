import { useEffect, useState } from "react";
import {
  bannerPriceCents,
  holdsBlackFridayPack,
  readBlackFridayCatalogOnce,
  shouldOfferBlackFriday,
} from "@/lib/black-friday-banner";
import { useBillingVisible } from "@/lib/internal-admission";
import { isNativeShell } from "@/lib/runtime-platform";
import { useAuthStore } from "@/stores/auth-store";

/** The campaign's price source: the catalog, read once per person per session. */
export interface BlackFridayOffer {
  /** The campaign is on and this person can see it: signed in, on the web, with billing visible. */
  visible: boolean;
  /** The lowest offer's price in cents, when the catalog lists offers. */
  lowestPriceCents: number | null;
  /** The account holds at least one Black Friday pack, used or not. */
  ownsPack: boolean;
}

/** One answer for the banner, the rail and Settings, so they show and hide together. */
export function useBlackFridayOffer(): BlackFridayOffer {
  const userId = useAuthStore((state) => state.user?.id ?? null);
  const billingVisible = useBillingVisible();
  const native = isNativeShell();
  const [campaign, setCampaign] = useState<{
    enabled: boolean;
    lowestPriceCents: number | null;
    ownsPack: boolean;
  } | null>(null);

  const eligible = userId !== null && !native && billingVisible;
  useEffect(() => {
    if (!eligible || userId === null) return;
    let active = true;
    readBlackFridayCatalogOnce(userId).then(
      (catalog) => {
        if (active)
          setCampaign({
            enabled: catalog.campaignEnabled,
            lowestPriceCents: bannerPriceCents(catalog),
            ownsPack: holdsBlackFridayPack(catalog),
          });
      },
      () => {
        if (active) setCampaign(null);
      },
    );
    return () => {
      active = false;
    };
  }, [eligible, userId]);

  return {
    visible: shouldOfferBlackFriday({
      signedIn: userId !== null,
      campaignEnabled: campaign?.enabled === true,
      native,
      billingVisible,
    }),
    lowestPriceCents: campaign?.lowestPriceCents ?? null,
    ownsPack: campaign?.ownsPack === true,
  };
}
