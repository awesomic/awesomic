/**
 * React hooks that wire the consistency UI components to the v2 routes
 * (commit fd2821f2): PATCH /consistency-facts/:id and PUT/DELETE
 * /project-files/:file_id/semantics.
 *
 * Each hook owns its own pending/error state per (target id) so a parent
 * rendering many rows doesn't need to thread loading state through props.
 * Keys are scoped to the row id (factId / fileId), not to the parent
 * component, per AGENTS.md § Conditional gotchas — bare booleans across many instances
 * caused the multi-page iframe regression.
 */

import { useCallback, useState } from "react";
import { ApiError } from "../../api/client";
import {
  type ConsistencyFact,
  isFactInvalidTransitionError,
  type ReviewFactStatus,
  reviewConsistencyFact,
} from "../../api/consistency-facts";
import {
  clearProjectFileSemantics,
  type ProjectFileSemantics,
  type PutSemanticsInput,
  putProjectFileSemantics,
} from "../../api/project-file-semantics";

export interface MutationState {
  pendingId: string | null;
  error: { id: string; message: string; code?: "invalid_transition" } | null;
}

const INITIAL_STATE: MutationState = { pendingId: null, error: null };

export function useReviewFact(): {
  state: MutationState;
  reviewFact: (factId: string, status: ReviewFactStatus) => Promise<ConsistencyFact | null>;
  reset: () => void;
} {
  const [state, setState] = useState<MutationState>(INITIAL_STATE);

  const reviewFact = useCallback(async (factId: string, status: ReviewFactStatus): Promise<ConsistencyFact | null> => {
    setState({ pendingId: factId, error: null });
    try {
      const fact = await reviewConsistencyFact(factId, status);
      setState(INITIAL_STATE);
      return fact;
    } catch (err) {
      const message = err instanceof Error ? err.message : "Review failed";
      const errorState = isFactInvalidTransitionError(err)
        ? { id: factId, message, code: "invalid_transition" as const }
        : { id: factId, message };
      setState({ pendingId: null, error: errorState });
      return null;
    }
  }, []);

  const reset = useCallback(() => setState(INITIAL_STATE), []);
  return { state, reviewFact, reset };
}

export function usePutSemantics(): {
  state: MutationState;
  putSemantics: (fileId: string, input: PutSemanticsInput) => Promise<ProjectFileSemantics | null>;
  clearSemantics: (fileId: string) => Promise<boolean>;
  reset: () => void;
} {
  const [state, setState] = useState<MutationState>(INITIAL_STATE);

  const putSemantics = useCallback(
    async (fileId: string, input: PutSemanticsInput): Promise<ProjectFileSemantics | null> => {
      setState({ pendingId: fileId, error: null });
      try {
        const semantics = await putProjectFileSemantics(fileId, input);
        setState(INITIAL_STATE);
        return semantics;
      } catch (err) {
        setState({
          pendingId: null,
          error: { id: fileId, message: messageOf(err) },
        });
        return null;
      }
    },
    [],
  );

  const clearSemantics = useCallback(async (fileId: string): Promise<boolean> => {
    setState({ pendingId: fileId, error: null });
    try {
      await clearProjectFileSemantics(fileId);
      setState(INITIAL_STATE);
      return true;
    } catch (err) {
      setState({ pendingId: null, error: { id: fileId, message: messageOf(err) } });
      return false;
    }
  }, []);

  const reset = useCallback(() => setState(INITIAL_STATE), []);
  return { state, putSemantics, clearSemantics, reset };
}

function messageOf(err: unknown): string {
  if (err instanceof ApiError) return err.message;
  if (err instanceof Error) return err.message;
  return "Request failed";
}
