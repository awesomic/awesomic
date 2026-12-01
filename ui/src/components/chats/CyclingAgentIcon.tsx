import { useEffect, useState } from "react";
import { usePrefersReducedMotion } from "@/components/new-task/use-prefers-reduced-motion";
import { AgentModelBrandIcon } from "@/components/task-settings/agent-model-brand-icon";
import { isAgentProviderOffered, KIMI_K3_MODEL_ID } from "@/lib/agent-models";

/** The marks the model picker shows for each offered agent: Claude, then Codex, then Kimi. */
const AGENT_MARKS = (
  [
    { id: "claude-opus-5-5", provider: "claude" },
    { id: "gpt-6.1-sol", provider: "codex" },
    { id: KIMI_K3_MODEL_ID, provider: "opencode" },
  ] as const
).filter((mark) => isAgentProviderOffered(mark.provider));

const CYCLE_MS = 500;

/**
 * A small agent mark that steps through Claude, Codex and Kimi (each where offered) twice a second, in the slot a menu
 * item's icon takes. It holds still on Claude when the person prefers reduced motion.
 */
export function CyclingAgentIcon() {
  const [index, setIndex] = useState(0);
  const reducedMotion = usePrefersReducedMotion();
  useEffect(() => {
    if (reducedMotion) {
      setIndex(0);
      return;
    }
    const timer = window.setInterval(() => setIndex((i) => (i + 1) % AGENT_MARKS.length), CYCLE_MS);
    return () => window.clearInterval(timer);
  }, [reducedMotion]);
  const mark = AGENT_MARKS[index] ?? AGENT_MARKS[0];
  return (
    // The hidden sizer carries no size class, so the menu's own icon size (it differs by theme and by phone)
    // sets this slot's width and the label lines up with the other items.
    <span aria-hidden className="relative flex shrink-0 items-center justify-center">
      <svg className="invisible" viewBox="0 0 1 1" />
      <span className="absolute inset-0 flex items-center justify-center">
        {mark ? <AgentModelBrandIcon model={mark} /> : null}
      </span>
    </span>
  );
}
