import { type MutableRefObject, useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import type { AgentModelPickerGroup } from "@/lib/agent-model-toggles";
import { getDefaultAgentModelForProvider } from "@/lib/agent-models";
import { type BeforeSendDecision, decideBeforeSend, isRouteRefusal, switchCandidates } from "@/lib/connect-before-send";
import { useAuthStore } from "@/stores/auth-store";
import { useAwesomicConnectionStore } from "@/stores/awesomic-connection-store";
import { useModelAccessStore } from "@/stores/model-access-store";

type Submit = (...args: never[]) => Promise<void>;
type AnySubmit = (...args: unknown[]) => Promise<void>;

export type ConnectSheetMode = "connect" | "ask_admin";

/** Everything `ConnectModelSheet` needs; `open: false` renders nothing. */
export interface ConnectSheetState {
  open: boolean;
  mode: ConnectSheetMode;
  /** The prompt that waits, pinned in the sheet. It stays in the composer the whole time. */
  prompt: string;
  onOpenChange: (open: boolean) => void;
  /** The sheet confirmed a model is ready: run the prompt that waited. */
  onPowered: () => void;
}

export interface ConnectGate {
  /** The gate, then the bound submit. Stable for the composer's lifetime. */
  run: AnySubmit;
  /**
   * A send that came back refused before any provider ran: re-reads model access and opens the
   * sheet (or switches to a model that runs and sends again) instead of the error toast. Returns
   * true when it took the error; `onUnhandled` is called later if it turns out to be another refusal.
   */
  catchRefusal: (error: unknown, args: readonly unknown[], onUnhandled: () => void) => boolean;
  sheet: ConnectSheetState;
  submitRef: MutableRefObject<AnySubmit | null>;
}

interface ConnectBeforeSendOptions {
  /** False for a send that needs no model (a Talent or teammate task): the gate stays out of the way. */
  enabled: boolean;
  /** The model the send would run on (after any trial mapping). */
  selectedModel: string;
  /** The composer's picker groups: what a switch may land on. */
  modelGroups: readonly AgentModelPickerGroup[];
  switchModel: (model: string) => void;
  prompt: string;
  /** The project the send goes into: readiness is judged there (its runtime can run more). */
  projectId: string | null;
}

/**
 * The first-Send gate for the new-chat composer. Before the first message goes out it checks
 * `GET /model-access`: nothing runnable → the Connect model sheet with the prompt pinned, then the
 * original submit once a model is powered; the picked model can't run but another can → switch
 * the composer to it and send. Unknown access sends as before: the server stays the authority.
 *
 * Wire it in two steps so the submit can report refusals back: call this before the submit is
 * defined (its catch uses `catchRefusal`), then `useGatedSubmit(gate, submit)` after it.
 */
export function useConnectBeforeSend(options: ConnectBeforeSendOptions): ConnectGate {
  const optionsRef = useRef(options);
  optionsRef.current = options;
  const submitRef = useRef<AnySubmit | null>(null);
  const pendingArgsRef = useRef<readonly unknown[] | null>(null);
  const queuedRunRef = useRef<readonly unknown[] | null>(null);
  const [runToken, setRunToken] = useState(0);
  const [sheet, setSheet] = useState<{ mode: ConnectSheetMode; prompt: string } | null>(null);
  const userId = useAuthStore((state) => state.user?.id ?? null);
  const loadAccess = useModelAccessStore((state) => state.load);
  const selfHosted = useAwesomicConnectionStore((state) => state.connection?.enabled === true);

  // Read early so the first Send rarely waits on it.
  useEffect(() => {
    if (options.enabled && userId && selfHosted) void loadAccess(options.projectId);
  }, [options.enabled, options.projectId, userId, selfHosted, loadAccess]);

  // A model switch re-renders the composer: the queued submit runs with the new pick.
  useEffect(() => {
    if (runToken === 0) return;
    const args = queuedRunRef.current;
    queuedRunRef.current = null;
    if (args) void submitRef.current?.(...args);
  }, [runToken]);

  const queueRun = useCallback((args: readonly unknown[]) => {
    queuedRunRef.current = args;
    setRunToken((token) => token + 1);
  }, []);

  const act = useCallback(
    async (decision: BeforeSendDecision, args: readonly unknown[]): Promise<void> => {
      if (decision.kind === "send") return submitRef.current?.(...args);
      if (decision.kind === "switch") {
        optionsRef.current.switchModel(decision.model);
        queueRun(args);
        return;
      }
      pendingArgsRef.current = args;
      setSheet({ mode: decision.kind, prompt: optionsRef.current.prompt.trim() });
    },
    [queueRun],
  );

  const decide = useCallback(async (fresh: boolean): Promise<BeforeSendDecision> => {
    // Awesomic's own cloud runs every model on Studio keys: the gate is a self-hosted first-run tool
    // only. The shell reads the connection on mount; until it answers, the send goes as before.
    if (useAwesomicConnectionStore.getState().connection?.enabled !== true) return { kind: "send" };
    const store = useModelAccessStore.getState();
    const projectId = optionsRef.current.projectId;
    let access = store.projectId === projectId ? store.access : null;
    // "None" is re-read: a key may have been added in another tab or on the server since.
    if (fresh || !access || access.status === "none") access = await store.refresh(projectId);
    const { selectedModel, modelGroups } = optionsRef.current;
    const candidateModels = switchCandidates(modelGroups, (provider) =>
      getDefaultAgentModelForProvider(provider as AgentModelPickerGroup["provider"]),
    );
    return decideBeforeSend({ access, selectedModel, candidateModels });
  }, []);

  // A second Send while the check is still answering would decide (and send) twice.
  const checkingRef = useRef(false);
  const run = useCallback<AnySubmit>(
    async (...args) => {
      if (!optionsRef.current.enabled || !useAuthStore.getState().user) return submitRef.current?.(...args);
      if (checkingRef.current) return;
      checkingRef.current = true;
      // The composer stays editable while the check answers, and the submit reads the composer as it
      // is when it runs: a prompt edited meanwhile is not the one Send was pressed for, so nothing goes.
      const promptAtSend = optionsRef.current.prompt;
      let decision: BeforeSendDecision;
      try {
        decision = await decide(false);
      } finally {
        checkingRef.current = false;
      }
      if (optionsRef.current.prompt !== promptAtSend) return;
      return act(decision, args);
    },
    [act, decide],
  );

  const catchRefusal = useCallback(
    (error: unknown, args: readonly unknown[], onUnhandled: () => void): boolean => {
      if (!optionsRef.current.enabled || !isRouteRefusal(error)) return false;
      void (async () => {
        const decision = await decide(true);
        if (decision.kind === "send") onUnhandled();
        else await act(decision, args);
      })();
      return true;
    },
    [act, decide],
  );

  const onOpenChange = useCallback((open: boolean) => {
    if (open) return;
    pendingArgsRef.current = null;
    setSheet(null);
  }, []);

  const onPowered = useCallback(() => {
    const args = pendingArgsRef.current;
    pendingArgsRef.current = null;
    setSheet(null);
    if (!args) return;
    void (async () => {
      const decision = await decide(true);
      if (decision.kind === "switch") optionsRef.current.switchModel(decision.model);
      // Powered means something runs now: send, and never loop back into the sheet from here.
      queueRun(args);
    })();
  }, [decide, queueRun]);

  return {
    run,
    catchRefusal,
    submitRef,
    sheet: {
      open: sheet !== null,
      mode: sheet?.mode ?? "connect",
      prompt: sheet?.prompt ?? "",
      onOpenChange,
      onPowered,
    },
  };
}

/** Binds the composer's submit to the gate and returns the gated version, typed like the submit. */
export function useGatedSubmit<S extends Submit>(gate: ConnectGate, submit: S): S {
  useLayoutEffect(() => {
    gate.submitRef.current = submit as unknown as AnySubmit;
  });
  return gate.run as unknown as S;
}
