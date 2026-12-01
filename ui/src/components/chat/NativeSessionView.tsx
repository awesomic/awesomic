import type { ReactElement } from "react";
import { displayPaths } from "../../lib/display-paths";
import { formatNativeTranscript, type NativeLineKind } from "../../lib/native-transcript/format";
import { selectEnvelopes, selectStreamingMessages, useChatSessionStore } from "../../stores/chat-session-store";
import { cn } from "../ui/cn";

const LINE_CLASSES: Record<NativeLineKind, string> = {
  meta: "text-zinc-500",
  thinking: "text-zinc-500 italic",
  command: "text-emerald-300",
  output: "text-zinc-300",
  message: "text-zinc-100",
  user: "text-sky-300",
  error: "text-red-400",
};

export function NativeSessionView(): ReactElement {
  const envelopes = useChatSessionStore(selectEnvelopes);
  const streamingMessages = useChatSessionStore(selectStreamingMessages);
  const lines = formatNativeTranscript({ envelopes, streamingMessages });

  return (
    <section
      aria-label="Native CLI transcript"
      data-testid="native-session-view"
      className="h-full min-h-80 max-w-full overflow-auto bg-zinc-950 px-4 py-3 font-mono text-xs leading-5"
    >
      <div className="min-w-max whitespace-pre">
        <div className="text-zinc-500"># current agent session</div>
        {lines.length === 0 ? <div className="text-zinc-500">no agent activity yet</div> : null}
        {lines.map((line) => (
          <div key={line.id} data-native-line-kind={line.kind} className={cn("min-h-5", LINE_CLASSES[line.kind])}>
            {displayPaths(line.text)}
          </div>
        ))}
      </div>
    </section>
  );
}
