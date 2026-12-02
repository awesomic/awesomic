import { Loader2 } from "lucide-react";
import { type ReactElement, useId, useState } from "react";
import { AgentLogo } from "@/components/prompt/composer-agent-chip/AgentChip";
import { CLAUDE_SETUP_COMMAND, isValidClaudeSetupToken } from "@/components/settings/provider-subscription-ui";
import { Button, DialogDescription, DialogHeader, DialogTitle, Input } from "@/components/ui";
import { type DetectedProviderKey, detectProviderKey } from "@/lib/provider-key-detect";
import { BackToOptions, CopyCommand, MicroStep } from "./connect-model-parts";
import { PlanConsentNote } from "./PlanConsentNote";
import { saveDetectedKey } from "./save-detected-key";

type TokenState =
  | { kind: "waiting" }
  | { kind: "connecting" }
  | { kind: "wrong_kind"; detected: Extract<DetectedProviderKey, { kind: "api_key" }> }
  | { kind: "error"; message: string };

const NOT_A_TOKEN_COPY = "Plan tokens start with sk-ant-oat01-. Copy the whole line it printed.";
const NOT_READY_COPY =
  "Your Claude plan is connected, but Claude can't run on this Studio yet. Try an API key instead.";

/** "Connect your Claude plan": copy `claude setup-token`, paste what it prints, done — no Connect button. */
export function ClaudePlanStep({
  onBack,
  onConnected,
  onUseAsApiKey,
}: {
  onBack: () => void;
  onConnected: () => void;
  onUseAsApiKey: (detected: Extract<DetectedProviderKey, { kind: "api_key" }>) => void;
}): ReactElement {
  const tokenId = useId();
  const [token, setToken] = useState("");
  const [state, setState] = useState<TokenState>({ kind: "waiting" });

  async function check(value: string) {
    setToken(value);
    const trimmed = value.trim();
    if (!trimmed) {
      setState({ kind: "waiting" });
      return;
    }
    const detected = detectProviderKey(trimmed);
    if (detected?.kind === "api_key") {
      setState({ kind: "wrong_kind", detected });
      return;
    }
    if (!detected || !isValidClaudeSetupToken(detected.key)) {
      setState({ kind: "error", message: NOT_A_TOKEN_COPY });
      return;
    }
    setState({ kind: "connecting" });
    const result = await saveDetectedKey(detected);
    if (!result.ok) {
      setState({ kind: "error", message: result.message });
      return;
    }
    if (result.access?.status !== "ready") {
      setState({ kind: "error", message: NOT_READY_COPY });
      return;
    }
    setToken("");
    onConnected();
  }

  const invalid = state.kind === "wrong_kind" || state.kind === "error";
  return (
    <>
      <DialogHeader>
        <BackToOptions onClick={onBack} />
        <DialogTitle className="flex items-center gap-2 text-xl!">
          <AgentLogo provider="claude" className="size-5" /> Connect your Claude plan
        </DialogTitle>
        <DialogDescription>Two moves. About 30 seconds.</DialogDescription>
      </DialogHeader>
      <ol className="grid gap-4">
        <MicroStep n={1} title="Run this in any terminal" done={token.length > 0}>
          <CopyCommand command={CLAUDE_SETUP_COMMAND} label="Copy the Claude setup command" />
        </MicroStep>
        <MicroStep n={2} title="Paste the token it prints">
          <Input
            id={tokenId}
            type="password"
            aria-label="Claude plan token"
            aria-invalid={invalid || undefined}
            autoComplete="off"
            spellCheck={false}
            className="h-10 font-mono"
            placeholder="sk-ant-oat01-…"
            value={token}
            disabled={state.kind === "connecting"}
            onChange={(event) => void check(event.target.value)}
          />
          <TokenStatus state={state} onUseAsApiKey={onUseAsApiKey} />
        </MicroStep>
      </ol>
      <PlanConsentNote />
    </>
  );
}

function TokenStatus({
  state,
  onUseAsApiKey,
}: {
  state: TokenState;
  onUseAsApiKey: (detected: Extract<DetectedProviderKey, { kind: "api_key" }>) => void;
}): ReactElement {
  if (state.kind === "wrong_kind") {
    return (
      <p role="alert" className="mt-1.5 text-sm text-destructive">
        That's an API key, not a plan token. Plan tokens start with <code>sk-ant-oat01</code>.{" "}
        <Button type="button" variant="link-inline" onClick={() => onUseAsApiKey(state.detected)}>
          Use it as an API key
        </Button>
      </p>
    );
  }
  if (state.kind === "error") {
    return (
      <p role="alert" className="mt-1.5 text-sm text-destructive">
        {state.message}
      </p>
    );
  }
  return (
    <p className="mt-1.5 flex items-center gap-1.5 text-xs text-muted-foreground" aria-live="polite">
      <Loader2 className="size-3 animate-spin" aria-hidden />
      {state.kind === "connecting"
        ? "Connecting your Claude plan…"
        : "Waiting for your paste. We'll carry on by ourselves."}
    </p>
  );
}
