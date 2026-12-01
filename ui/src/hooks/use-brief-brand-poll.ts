import { type Dispatch, type SetStateAction, useEffect } from "react";
import { type BriefPlan, fetchBriefPlan } from "../api/brief-planner";
import { pollsForBrand } from "../lib/brief-planner/brand";

/** How often the plan is read again while its brand is being looked up. */
const BRAND_POLL_MS = 2_500;
/**
 * How many times the plan is read for its brand before the page stops asking:
 * the server gives a lookup 30 s, so 45 s of polling covers it with slack. A
 * lookup a worker restart left `looking` never polls an open tab forever; the
 * next answer or a reload reads the brand anyway.
 */
const BRAND_POLL_MAX_ATTEMPTS = Math.ceil(45_000 / BRAND_POLL_MS);

/**
 * The brand lands in the background (AWE-244): read the plan again while it
 * says `looking`, a bounded number of times. Only the brand is taken from the
 * poll — a poll is not a page load: a response computed before an answer landed
 * must not roll the round back, and a brand that already left `looking` is
 * never put back by a late poll.
 */
export function useBriefBrandPoll(
  taskId: string | null,
  plan: BriefPlan | null,
  setPlan: Dispatch<SetStateAction<BriefPlan | null>>,
  currentTaskId: { current: string | null },
): void {
  const brandLooking = pollsForBrand(plan);
  useEffect(() => {
    if (!taskId || !brandLooking) return;
    let attempts = 0;
    const timer = setInterval(() => {
      attempts += 1;
      if (attempts >= BRAND_POLL_MAX_ATTEMPTS) clearInterval(timer);
      void fetchBriefPlan(taskId)
        .then((loaded) => {
          if (currentTaskId.current !== taskId) return;
          setPlan((current) =>
            // A poll answered for an earlier site must not undo a newer choice:
            // only the lookup's result is taken, the sites stay as they are now.
            current?.brand &&
            loaded.brand &&
            current.taskId === loaded.taskId &&
            current.brand.status === "looking" &&
            current.brand.lookupUrl === loaded.brand.lookupUrl
              ? { ...current, brand: { ...loaded.brand, sites: current.brand.sites } }
              : current,
          );
        })
        .catch(() => undefined);
    }, BRAND_POLL_MS);
    return () => clearInterval(timer);
  }, [taskId, brandLooking, setPlan, currentTaskId]);
}
