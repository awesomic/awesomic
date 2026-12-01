import { useEffect, useRef } from "react";
// Relative imports (not @/) so `bun test` resolves this hook's static
// dependency chain — see AGENTS.md § Conditional gotchas.
import type { AgentSessionStatus } from "../api/agent-session";
import { playCompletionChime } from "../lib/completion-sound";
import { haptic } from "../lib/haptics";
import { useUserPreferencesStore } from "../stores/user-preferences-store";

/**
 * True when the session just transitioned from actively working
 * (`queued`/`running`) to a resting state where the agent handed control
 * back to the user — either it finished its turn (`idle`) or it paused to
 * ask a question (`awaiting_user`). `error`, `interrupted`, and `archived`
 * are deliberately excluded: those are not "work finished" and a celebratory
 * chime there would read wrong.
 *
 * Pure so the audible decision is unit-testable without a DOM or Web Audio.
 */
export function isAgentFinishedTransition(prev: AgentSessionStatus | null, next: AgentSessionStatus | null): boolean {
  if (prev === null || next === null) return false;
  const wasBusy = prev === "queued" || prev === "running";
  const handedBack = next === "idle" || next === "awaiting_user";
  return wasBusy && handedBack;
}

export function shouldPlayCompletionSound(
  prev: AgentSessionStatus | null,
  next: AgentSessionStatus | null,
  canPlayCompletionSound: boolean,
): boolean {
  return canPlayCompletionSound && isAgentFinishedTransition(prev, next);
}

/**
 * Plays a soft completion chime when `sessionStatus` leaves a busy state.
 * No-ops while the user's sound preference is off. Glue only — the decision
 * lives in `shouldPlayCompletionSound` (tested) and the sound in
 * `playCompletionChime` (Web Audio synth).
 *
 * `prevStatusRef` seeds from the first observed status so an already-idle
 * session (e.g. reopening a finished chat) never chimes on mount.
 * `canPlayCompletionSound` stays false for persisted SSE history on reload,
 * but can be true for a turn the user submitted in this tab.
 */
export function useCompletionSound(sessionStatus: AgentSessionStatus | null, canPlayCompletionSound: boolean): void {
  const soundEnabled = useUserPreferencesStore((s) => s.soundEnabled);
  const prevStatusRef = useRef<AgentSessionStatus | null>(sessionStatus);

  useEffect(() => {
    const prev = prevStatusRef.current;
    prevStatusRef.current = sessionStatus;
    // Phones feel the agent hand back control even with sound off.
    if (canPlayCompletionSound && isAgentFinishedTransition(prev, sessionStatus)) haptic("success", { echo: true });
    else if (canPlayCompletionSound && (prev === "queued" || prev === "running") && sessionStatus === "error")
      haptic("error", { echo: true });
    if (!soundEnabled) return;
    if (shouldPlayCompletionSound(prev, sessionStatus, canPlayCompletionSound)) {
      playCompletionChime();
    }
  }, [sessionStatus, soundEnabled, canPlayCompletionSound]);
}
