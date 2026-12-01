import { ArrowRight, CalendarDaysIcon, X } from "lucide-react";
import { type ReactElement, useEffect, useState } from "react";
import { Link, useLocation } from "react-router-dom";
import { getBlackFridayBookingUrl } from "@/api/black-friday-activation";
import { Button } from "@/components/ui";
import { useBlackFridayOffer } from "@/hooks/use-black-friday-offer";
import { formatUsd } from "@/lib/billing/plan-catalog";
import { BLACK_FRIDAY_APP_PATH } from "@/lib/black-friday";
import { blackFridayBannerVariant, shouldShowBlackFridayBanner } from "@/lib/black-friday-banner";
import { withBookingUtm } from "@/lib/black-friday-journey";
import { useBlackFridayFlag } from "@/lib/black-friday-ui-state";
import { useAuthStore } from "@/stores/auth-store";
import { useBillingStore } from "@/stores/billing-store";
import { useProjectStore } from "@/stores/project-store";

const FALLBACK_PRICE = "$499";
/** The hook already answered the shared conditions; only the path rule is left to the banner. */
const OFFER_VISIBLE = { signedIn: true, campaignEnabled: true, native: false, billingVisible: true } as const;

/** One slim row at the top of the app for every signed-in client while the Black Friday campaign is on; the person can close the offer banner for good. */
export function BlackFridayBanner(): ReactElement | null {
  const { pathname } = useLocation();
  const { visible, lowestPriceCents, ownsPack } = useBlackFridayOffer();
  const billingPlan = useBillingStore((s) => s.status?.plan ?? null);
  // A talent plan is a project linked to the Marketplace, the same signal the composer uses.
  const projectsKnown = useProjectStore((s) => s.hasFetched);
  const hasTalentPlan = useProjectStore((s) => s.projects.some((p) => Boolean(p.marketplaceProjectId)));
  // Unknown billing or projects read as "has another plan": the packs banner is the safe default.
  const hasOtherPlan = billingPlan !== "none" || !projectsKnown || hasTalentPlan;
  const userId = useAuthStore((s) => s.user?.id ?? null);
  const [dismissed, dismiss] = useBlackFridayFlag("banner", userId);
  const [bookingUrl, setBookingUrl] = useState<string | null>(null);
  const wantsCall = visible && ownsPack && !hasOtherPlan;
  useEffect(() => {
    if (!wantsCall) return;
    const controller = new AbortController();
    getBlackFridayBookingUrl(controller.signal).then((url: string | null) => {
      if (!controller.signal.aborted) setBookingUrl(withBookingUtm(url));
    });
    return () => controller.abort();
  }, [wantsCall]);
  const variant = blackFridayBannerVariant({ ownsPack, hasOtherPlan, bookingUrl });
  const price = lowestPriceCents === null ? FALLBACK_PRICE : formatUsd(lowestPriceCents);

  const showsCall = variant === "book_call" && bookingUrl !== null;
  // Closing the packs banner must not hide the one-time "Book a call" welcome that follows a purchase.
  const show = visible && (showsCall || !dismissed) && shouldShowBlackFridayBanner({ ...OFFER_VISIBLE, pathname });
  if (!show) return null;

  return (
    <section
      aria-label="Black Friday"
      className="flex w-full shrink-0 items-center gap-3 bg-foreground px-4 py-2 text-sm text-background sm:px-6"
    >
      <span className="hidden whitespace-nowrap rounded-full border border-background/30 px-2 py-0.5 font-mono text-xs uppercase tracking-wider sm:inline">
        Black Friday
      </span>
      {variant === "book_call" && bookingUrl !== null ? (
        <>
          <p className="min-w-0 flex-1">
            <strong className="font-semibold">Welcome to Awesomic.</strong>{" "}
            <span className="hidden text-background/70 sm:inline">
              Book a call with our team to talk through your brief and make the most of your pack.
            </span>
          </p>
          <Button asChild size="sm" className="rounded-full bg-background text-foreground hover:bg-background/90">
            <a href={bookingUrl} target="_blank" rel="noopener noreferrer">
              <CalendarDaysIcon aria-hidden="true" />
              Book a call
            </a>
          </Button>
        </>
      ) : (
        <>
          <p className="min-w-0 flex-1">
            <strong className="font-semibold">Talent packs, {price} each.</strong>{" "}
            <span className="hidden text-background/70 sm:inline">
              A vetted expert does one landing page, ad set, launch video or email kit, with 3 revisions. Until Nov 27.
            </span>
          </p>
          <Button asChild size="sm" className="rounded-full bg-background text-foreground hover:bg-background/90">
            <Link to={BLACK_FRIDAY_APP_PATH}>
              See packs
              <ArrowRight aria-hidden="true" />
            </Link>
          </Button>
        </>
      )}
      {showsCall ? null : (
        <Button
          type="button"
          variant="ghost"
          size="icon-sm"
          aria-label="Close Black Friday banner"
          onClick={dismiss}
          className="-mr-1 shrink-0 rounded-full text-background/70 hover:bg-background/15 hover:text-background"
        >
          <X aria-hidden="true" />
        </Button>
      )}
    </section>
  );
}
