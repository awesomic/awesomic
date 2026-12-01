import { type Dispatch, type SetStateAction, useEffect, useState } from "react";
import { useLocation, useNavigate } from "react-router-dom";

import { readInstantReadSubmissionState, shouldClearInstantReadSubmission } from "../lib/instant-read-boot";

export type InstantReadSubmissionState = [
  sessionId: string | null,
  setSessionId: Dispatch<SetStateAction<string | null>>,
];

/**
 * Owns the one-shot navigation provenance that distinguishes a locally
 * submitted session from replayed session history.
 */
export function useInstantReadSubmission(activeSessionId: string | null): InstantReadSubmissionState {
  const location = useLocation();
  const navigate = useNavigate();
  const submittedSessionId = readInstantReadSubmissionState(location.state);
  const [locallySubmittedSessionId, setLocallySubmittedSessionId] = useState<string | null>(submittedSessionId);

  useEffect(() => {
    if (!submittedSessionId) return;
    setLocallySubmittedSessionId(submittedSessionId);
    navigate({ pathname: location.pathname, search: location.search }, { replace: true, state: null });
  }, [location.pathname, location.search, navigate, submittedSessionId]);

  useEffect(() => {
    if (submittedSessionId) return;
    if (shouldClearInstantReadSubmission(activeSessionId, locallySubmittedSessionId)) {
      setLocallySubmittedSessionId(null);
    }
  }, [activeSessionId, locallySubmittedSessionId, submittedSessionId]);

  return [locallySubmittedSessionId, setLocallySubmittedSessionId];
}
