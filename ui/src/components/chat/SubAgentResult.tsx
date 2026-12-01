import type { ReactElement, ReactNode } from "react";
import { useState } from "react";
import type { AgentEventEnvelope } from "../../api/agent-session";
import { isLongSubAgentReply, isShortSubAgentReply } from "../../lib/sub-agent-teaser";
import { cn } from "../../lib/utils";
import { Button } from "../ui";
import { CornerCopyButton } from "./copy-ready-block";

/**
 * A finished sub-agent's reply, drawn first in its expanded card. A short reply
 * is the whole answer and takes no heading. A long one is cut to a fixed height
 * with a fade, and "Show full result" lifts the cut; there is no scroller inside
 * the card, so a phone's page scroll is never trapped. Anything below the cut
 * grows naturally. Key it by the reply's envelope, so a new reply starts cut again.
 */
export function SubAgentResult({
  answer,
  envelope,
  renderEnvelope,
}: {
  /** The reply's markdown, for the length checks and Copy. */
  answer: string;
  envelope: AgentEventEnvelope;
  renderEnvelope: (envelope: AgentEventEnvelope) => ReactNode;
}): ReactElement {
  const [showFull, setShowFull] = useState(false);
  const short = isShortSubAgentReply(answer);
  const cut = isLongSubAgentReply(answer) && !showFull;

  return (
    <section aria-label={short ? "Result" : undefined} className="relative min-w-0" data-testid="sub-agent-result">
      {short ? null : (
        <div className="flex h-13 items-center">
          <h4 className="text-xs font-medium text-muted-foreground">Result</h4>
          <CornerCopyButton text={answer} label="Copy result" />
        </div>
      )}
      <div
        className={cn(
          "min-w-0",
          cut && "max-h-80 overflow-hidden [mask-image:linear-gradient(to_bottom,black_calc(100%-2rem),transparent)]",
        )}
        data-capped={cut ? "" : undefined}
        // A link under the cut must not take focus while hidden: reaching it shows the whole reply.
        onFocusCapture={() => setShowFull(true)}
      >
        {renderEnvelope(envelope)}
      </div>
      {cut ? (
        <Button
          type="button"
          variant="ghost"
          size="sm"
          className="mt-1 min-h-11 w-full text-muted-foreground"
          onClick={() => setShowFull(true)}
        >
          Show full result
        </Button>
      ) : null}
    </section>
  );
}
