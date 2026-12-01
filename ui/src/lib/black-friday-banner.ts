import { type BlackFridayCatalog, type BlackFridayOffer, getBlackFridayCatalog } from "@/api/talent-packs";
import { BLACK_FRIDAY_APP_PATH, BLACK_FRIDAY_PATH } from "./black-friday";

export interface BlackFridayOfferInput {
  signedIn: boolean;
  campaignEnabled: boolean;
  /** Store apps sell nothing, so they never show the offer. */
  native: boolean;
  billingVisible: boolean;
}

export interface BlackFridayBannerInput extends BlackFridayOfferInput {
  pathname: string;
}

/** Whether the person can see the offer anywhere (banner, rail, Settings): every condition must hold. */
export function shouldOfferBlackFriday(input: BlackFridayOfferInput): boolean {
  return input.signedIn && input.campaignEnabled && !input.native && input.billingVisible;
}

const underPath = (pathname: string, base: string) => pathname === base || pathname.startsWith(`${base}/`);

/** The Admin workspace: an internal tool, never a place to sell the offer. */
const ADMIN_PATH = "/admin";

/** Whether the banner shows: the offer is visible and the person is neither on a Black Friday page nor in the Admin. Buying a pack does not hide it, and it cannot be dismissed. */
export function shouldShowBlackFridayBanner(input: BlackFridayBannerInput): boolean {
  return (
    shouldOfferBlackFriday(input) &&
    !underPath(input.pathname, BLACK_FRIDAY_PATH) &&
    !underPath(input.pathname, BLACK_FRIDAY_APP_PATH) &&
    !underPath(input.pathname, ADMIN_PATH)
  );
}

let catalogRead: { userId: string; promise: Promise<BlackFridayCatalog> } | null = null;

/** One catalog read per person per session; a failed read is forgotten so the next mount asks again. */
export function readBlackFridayCatalogOnce(userId: string): Promise<BlackFridayCatalog> {
  if (catalogRead?.userId !== userId) {
    const promise = getBlackFridayCatalog();
    catalogRead = { userId, promise };
    promise.catch(() => {
      if (catalogRead?.promise === promise) catalogRead = null;
    });
  }
  return catalogRead.promise;
}

/** The banner's price: the lowest offer, when the offers are known. */
export function bannerPriceCents(catalog: BlackFridayCatalog): number | null {
  const prices = catalog.offers.map((offer: BlackFridayOffer) => offer.priceCents);
  return prices.length > 0 ? Math.min(...prices) : null;
}

/** Whether the account holds a Black Friday pack, used or not. */
export function holdsBlackFridayPack(catalog: Pick<BlackFridayCatalog, "owned" | "packs">): boolean {
  return catalog.owned.length > 0 || catalog.packs.length > 0;
}

export type BlackFridayBannerVariant = "book_call" | "packs";

/**
 * A new Black Friday client (holds a pack, has no other plan) is invited to book a call; everyone else is shown the
 * packs. Without a booking link there is nothing to open, so it falls back to the packs.
 */
export function blackFridayBannerVariant(input: {
  ownsPack: boolean;
  hasOtherPlan: boolean;
  bookingUrl: string | null;
}): BlackFridayBannerVariant {
  return input.ownsPack && !input.hasOtherPlan && input.bookingUrl !== null ? "book_call" : "packs";
}
