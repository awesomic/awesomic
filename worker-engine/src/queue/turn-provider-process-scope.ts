import type { WorkspaceIgnoreRules } from "@/agent/workspace-ignore-rules.ts";
import type { AgentFilesystemPolicy } from "@/runtime/agent-filesystem-policy.ts";
import { hostEndChatTurn } from "@/runtime/host-chat-end.ts";
import type { ProviderProcessGeneration, ProviderProcessGenerationReceipt, SandboxHandle } from "@/sandbox/backend.ts";

/**
 * One turn's provider processes: the personal-provider process generation with
 * its completion receipt, and the chat's leftover processes at turn end.
 *
 * The generation is adopted once the personal credential is materialized. It is
 * drained at most once: the drain promise is memoized, so the post-attempt drain
 * and the cleanup drain share one result. A failed drain yields no receipt,
 * which callers treat as "process emptiness is not attested".
 */
interface TurnProviderProcessScope {
  readonly generation: ProviderProcessGeneration | null;
  readonly receipt: ProviderProcessGenerationReceipt | null;
  /** True while a generation is adopted and no receipt has been accepted. */
  readonly drainPending: boolean;
  adopt(generation: ProviderProcessGeneration | null): void;
  /** Provider execution options that route launches through the generation. */
  launchOptions(): { providerProcessGeneration?: ProviderProcessGeneration };
  /** Drain once; returns the receipt, or null when none exists or the drain failed. */
  drain(): Promise<ProviderProcessGenerationReceipt | null>;
  /**
   * Kill whatever the turn's chat still runs (background children of any
   * provider), on every ending: done, failed or paused. A completed kill is
   * shared by later calls. A failure goes to `onError` (before the returned
   * promise settles) and is not kept, so the next call tries again; the turn's
   * own outcome stands. `policy` (the turn's) also shares the chat's own
   * project files with the project group, skipping what `ignore` keeps out of Files.
   */
  endChatProcesses(
    sandbox: Pick<SandboxHandle, "endChatTurn"> | null | undefined,
    sessionId: string,
    policy: AgentFilesystemPolicy | undefined,
    ignore: WorkspaceIgnoreRules,
    onError: (error: unknown) => void,
  ): Promise<void>;
}

export function createTurnProviderProcessScope(): TurnProviderProcessScope {
  let generation: ProviderProcessGeneration | null = null;
  let receipt: ProviderProcessGenerationReceipt | null = null;
  let drainPromise: Promise<ProviderProcessGenerationReceipt | null> | null = null;
  let chatEnd: Promise<void> | null = null;
  return {
    get generation() {
      return generation;
    },
    get receipt() {
      return receipt;
    },
    get drainPending() {
      return generation !== null && receipt === null;
    },
    adopt(next) {
      generation = next;
    },
    launchOptions() {
      return generation ? { providerProcessGeneration: generation } : {};
    },
    async drain() {
      if (!generation || receipt) return receipt;
      const active = generation;
      drainPromise ??= active.drain().catch(() => null);
      receipt = await drainPromise;
      return receipt;
    },
    endChatProcesses(sandbox, sessionId, policy, ignore, onError) {
      if (chatEnd) return chatEnd;
      // A remote runtime ends its own chats; a host turn (no sandbox) ends here by Linux user.
      const end = sandbox
        ? sandbox.endChatTurn?.(sessionId, policy, ignore)
        : policy && hostEndChatTurn(sessionId, policy);
      if (!end) return Promise.resolve();
      const ending: Promise<void> = end.catch((error: unknown) => {
        chatEnd = null;
        onError(error);
      });
      chatEnd = ending;
      return ending;
    },
  };
}
