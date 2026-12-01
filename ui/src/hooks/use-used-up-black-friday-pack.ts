import * as Sentry from "@sentry/react";
import { useEffect, useState } from "react";
import { type BlackFridayCatalog, getBlackFridayCatalog } from "@/api/talent-packs";
import { hasTalentPlan } from "@/lib/billing/billing-account";
import { useOwnerAccount } from "@/lib/billing/billing-account-source";
import { usedUpBlackFridayPack } from "@/lib/billing/black-friday-pack-finish";
import { shouldReportApiError } from "@/lib/sentry-api-error";

type OwnedPack = NonNullable<BlackFridayCatalog["owned"]>[number];

/**
 * For an On hold Talent task (`task` is null otherwise): the account's Black Friday packs, read once,
 * and the pack that funds this task when its updates are all delivered. `checking` holds until that
 * read answers, so the page does not show the plan card this replaces. A failed read means no pack.
 * A client who has a Talent plan can resume on it, so a used-up pack is no pack for them: the plan card
 * and Resume stay. The plan is read only for a used-up pack; if that read fails the pack stands, because
 * Mark as done is always safe.
 */
export function useUsedUpBlackFridayPack(
  task: { id: string; statusId: number; taskHashes: readonly (string | null | undefined)[] } | null,
): { pack: OwnedPack | null; checking: boolean } {
  const taskId = task?.id ?? null;
  const [owned, setOwned] = useState<{ taskId: string; owned: BlackFridayCatalog["owned"] } | null>(null);
  useEffect(() => {
    if (!taskId) return;
    const controller = new AbortController();
    getBlackFridayCatalog(controller.signal)
      .then((catalog: BlackFridayCatalog) => setOwned({ taskId, owned: catalog.owned }))
      .catch((error: unknown) => {
        if (controller.signal.aborted) return;
        if (shouldReportApiError(error) !== false) Sentry.captureException(error);
        setOwned({ taskId, owned: [] });
      });
    return () => controller.abort();
  }, [taskId]);
  const answer = task && owned?.taskId === task.id ? owned.owned : undefined;
  const usedUp =
    task && answer !== undefined
      ? usedUpBlackFridayPack({ statusId: task.statusId, taskHashes: task.taskHashes, owned: answer })
      : null;
  const account = useOwnerAccount(usedUp !== null);
  const reloadAccount = account.reload;
  const watching = usedUp !== null;
  // A plan bought in another tab shows on return, as the resume card's own read does.
  useEffect(() => {
    if (!watching) return;
    const onVisible = () => {
      if (document.visibilityState === "visible") reloadAccount();
    };
    document.addEventListener("visibilitychange", onVisible);
    return () => document.removeEventListener("visibilitychange", onVisible);
  }, [watching, reloadAccount]);
  if (!task) return { pack: null, checking: false };
  if (answer === undefined) return { pack: null, checking: true };
  if (!usedUp) return { pack: null, checking: false };
  if (account.response === null && !account.error) return { pack: null, checking: true };
  if (account.response && hasTalentPlan(account.response)) return { pack: null, checking: false };
  return { pack: usedUp, checking: false };
}
