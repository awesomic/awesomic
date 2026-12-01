import { useEffect, useRef, useState } from "react";
import { getTalentTaskTypes, type TalentTaskTypes } from "../api/talent-task-types";
import { useAuthStore } from "../stores/auth-store";

export interface TalentTaskTypesResult {
  /** The orderable catalog, or undefined until it arrives and whenever the read fails. */
  data: TalentTaskTypes | undefined;
  /** The read answered (with a catalog or a failure); false while it is still in flight or disabled. */
  settled: boolean;
}

/**
 * The client's orderable Talent task types, read only while `enabled` (the composer is in Human mode).
 *
 * Any error, or a client who cannot order, leaves `data` undefined — the caller reads that as "no
 * Talent badges" and never crashes.
 *
 * `data` is scoped to the team (and the enable cycle) it was read under: switching teams, or
 * leaving and re-entering Human mode, drops the previous catalog immediately instead of leaving
 * another team's orderable task types on screen while the next read is pending.
 */
export function useTalentTaskTypes(enabled: boolean, revision = 0): TalentTaskTypesResult {
  const teamId = useAuthStore((state) => state.user?.teamId ?? null);
  // Everything the hook holds is only ever valid for the read key it was fetched under.
  // `null` while disabled, so a disable also drops the previous team's catalog.
  const readKey = enabled ? teamId : null;
  const [cached, setCached] = useState<{
    readKey: string | null;
    data: TalentTaskTypes | undefined;
    settled?: boolean;
  }>({
    readKey,
    data: undefined,
  });

  // Reset during render when the key changes, so the frame that renders the switch can never
  // show the previous team's badges while the new read is still in flight.
  if (cached.readKey !== readKey) {
    setCached({ readKey, data: undefined });
  }

  // Bumped per read so a response that lands after an abort, or after the key changed, is dropped.
  const requestIdRef = useRef(0);
  const controllerRef = useRef<AbortController | null>(null);

  // biome-ignore lint/correctness/useExhaustiveDependencies: `revision` is how a caller asks the catalog again.
  useEffect(() => {
    if (!enabled) return;
    const requestId = ++requestIdRef.current;
    controllerRef.current?.abort();
    const controller = new AbortController();
    controllerRef.current = controller;
    const isStale = () => controller.signal.aborted || requestIdRef.current !== requestId;

    void getTalentTaskTypes(controller.signal).then(
      (result) => {
        if (isStale()) return;
        setCached({ readKey: teamId, data: result, settled: true });
      },
      () => {
        if (isStale()) return;
        setCached({ readKey: teamId, data: undefined, settled: true });
      },
    );

    return () => {
      controller.abort();
    };
  }, [enabled, teamId, revision]);

  // Re-derived every render: a mismatched key is never returned, even mid-reset.
  const current = cached.readKey === readKey;
  const data = current ? cached.data : undefined;

  return { data, settled: current && cached.settled === true };
}
