// Not in the open-source edition. Private source: same path.
// No free trial in this edition: the provider passes its children through and the note renders nothing.
import type { ReactNode } from "react";

export function TrialStartedNoticeProvider({ children }: { notice: unknown; children: ReactNode }) {
  return <>{children}</>;
}

export function TrialStartedNote(_props: { messageId: string }): null {
  return null;
}
