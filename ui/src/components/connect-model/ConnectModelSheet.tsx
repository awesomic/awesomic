import { ArrowRight, Check, KeyRound, Zap } from "lucide-react";
import { type ReactElement, useEffect, useState } from "react";
import { SERVER_KEY_LABELS, type ServerKeyProvider } from "@/api/model-access";
import { AgentLogo } from "@/components/prompt/composer-agent-chip/AgentChip";
import {
  Button,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  ItemGroup,
} from "@/components/ui";
import type { ConnectSheetState } from "@/hooks/use-connect-before-send";
import { AGENT_MODEL_IDS } from "@/lib/agent-models";
import { canRunOfferedModel } from "@/lib/connect-before-send";
import { type DetectedProviderKey, PROVIDER_KEY_READY_COPY } from "@/lib/provider-key-detect";
import { useModelAccessStore } from "@/stores/model-access-store";
import { AskAdminStep } from "./AskAdminStep";
import { ChatGptPlanStep } from "./ChatGptPlanStep";
import { ClaudePlanStep } from "./ClaudePlanStep";
import { BackToOptions, PathStrip, PinnedPrompt, PowerOption } from "./connect-model-parts";
import { PasteKeyField } from "./PasteKeyField";
import { saveDetectedKey } from "./save-detected-key";

/** How long "You're powered up" stays before the prompt runs. */
/**
 * The "My ChatGPT plan" row stays off until a real ChatGPT-plan turn is proven on a self-hosted
 * install (#5493). The step itself is kept so turning this on is a one-line change.
 */
const CHATGPT_PLAN_OFFERED = false;
const POWERED_HOLD_MS = 1_600;
const NOT_READY_AFTER_PLAN_COPY = "That connected, but no chat model can run yet. Try another way.";

type Step =
  | { name: "choose" }
  | { name: "verified"; provider: ServerKeyProvider; ready: boolean }
  | { name: "claude" }
  | { name: "chatgpt" }
  | { name: "powered"; label: string };

const PROVIDER_LOGO: Record<ServerKeyProvider, string | null> = {
  anthropic: "claude",
  openai: "codex",
  openrouter: null,
};

/** "Claude is on." — what the person just connected, in the name they know it by. */
const POWERED_LABEL: Record<ServerKeyProvider, string> = {
  anthropic: "Claude",
  openai: "OpenAI",
  openrouter: "OpenRouter",
};

/**
 * The first-Send sheet: Prompt ✓ · Power · Go. One time only — the person picks how to power
 * the AI (their Claude plan or any pasted key), the prompt waits pinned,
 * and once a model runs it says so for a beat and the prompt goes.
 */
export function ConnectModelSheet({ open, mode, prompt, onOpenChange, onPowered }: ConnectSheetState): ReactElement {
  const subscriptions = useModelAccessStore((state) => state.access?.subscriptions);
  const [step, setStep] = useState<Step>({ name: "choose" });
  const [busy, setBusy] = useState(false);
  const [pasteError, setPasteError] = useState<string | null>(null);

  useEffect(() => {
    if (!open) return;
    setStep({ name: "choose" });
    setBusy(false);
    setPasteError(null);
  }, [open]);

  useEffect(() => {
    if (step.name !== "powered") return;
    const timer = window.setTimeout(onPowered, POWERED_HOLD_MS);
    return () => window.clearTimeout(timer);
  }, [step.name, onPowered]);

  async function connectDetected(detected: DetectedProviderKey) {
    setStep({ name: "choose" });
    setBusy(true);
    setPasteError(null);
    const result = await saveDetectedKey(detected);
    setBusy(false);
    if (!result.ok) {
      setPasteError(result.message);
      return;
    }
    const ready = canRunOfferedModel(result.access ?? null, AGENT_MODEL_IDS);
    if (detected.kind === "claude_plan") {
      if (ready) setStep({ name: "powered", label: "Claude" });
      else setPasteError(NOT_READY_AFTER_PLAN_COPY);
      return;
    }
    setStep({ name: "verified", provider: detected.provider, ready });
  }

  async function planConnected(label: string) {
    const access = await useModelAccessStore.getState().refresh();
    if (canRunOfferedModel(access, AGENT_MODEL_IDS)) setStep({ name: "powered", label });
    else {
      setStep({ name: "choose" });
      setPasteError(NOT_READY_AFTER_PLAN_COPY);
    }
  }

  const back = () => setStep({ name: "choose" });
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        className="grid-cols-1 gap-5 sm:max-w-xl!"
        showCloseButton={step.name !== "powered"}
        onOpenAutoFocus={(event) => event.preventDefault()}
      >
        {mode === "ask_admin" ? (
          <AskAdminStep prompt={prompt} />
        ) : step.name === "claude" ? (
          <ClaudePlanStep
            onBack={back}
            onConnected={() => void planConnected("Claude")}
            onUseAsApiKey={(detected) => void connectDetected(detected)}
          />
        ) : step.name === "chatgpt" ? (
          <ChatGptPlanStep onBack={back} onConnected={() => void planConnected("ChatGPT")} />
        ) : step.name === "powered" ? (
          <PoweredStep label={step.label} />
        ) : (
          <>
            <DialogHeader>
              <PathStrip stage={2} />
              <DialogTitle className="text-xl!">Pick your AI power</DialogTitle>
              <DialogDescription>One time only. Your prompt waits right here.</DialogDescription>
            </DialogHeader>
            <PinnedPrompt prompt={prompt} />
            {step.name === "verified" ? (
              <VerifiedKey
                provider={step.provider}
                ready={step.ready}
                onBack={back}
                onRun={() => setStep({ name: "powered", label: POWERED_LABEL[step.provider] })}
              />
            ) : (
              <>
                {subscriptions?.claude || (CHATGPT_PLAN_OFFERED && subscriptions?.codex) ? (
                  <ItemGroup className="gap-2">
                    {subscriptions.claude ? (
                      <PowerOption
                        media={<AgentLogo provider="claude" className="size-4" />}
                        title="My Claude plan"
                        line="Pro or Max. Use what you already pay for."
                        time="30 sec"
                        onClick={() => setStep({ name: "claude" })}
                      />
                    ) : null}
                    {CHATGPT_PLAN_OFFERED && subscriptions.codex ? (
                      <PowerOption
                        media={<AgentLogo provider="codex" className="size-4" />}
                        title="My ChatGPT plan"
                        line="Plus or Pro. Approve it on OpenAI."
                        time="30 sec"
                        onClick={() => setStep({ name: "chatgpt" })}
                      />
                    ) : null}
                  </ItemGroup>
                ) : null}
                <PasteKeyField
                  busy={busy}
                  error={pasteError}
                  onDetected={(detected) => void connectDetected(detected)}
                />
              </>
            )}
          </>
        )}
      </DialogContent>
    </Dialog>
  );
}

function VerifiedKey({
  provider,
  ready,
  onBack,
  onRun,
}: {
  provider: ServerKeyProvider;
  ready: boolean;
  onBack: () => void;
  onRun: () => void;
}): ReactElement {
  const logo = PROVIDER_LOGO[provider];
  return (
    <>
      <div className="grid gap-2 rounded-xl border p-3" role="status">
        <div className="flex flex-wrap items-center gap-2 text-sm">
          <span className="flex size-5 items-center justify-center rounded-full bg-foreground text-background">
            <Check className="size-3" aria-hidden />
          </span>
          {logo ? <AgentLogo provider={logo} className="size-4" /> : <KeyRound className="size-4" aria-hidden />}
          <span className="font-medium">{SERVER_KEY_LABELS[provider]} key works.</span>
          <span className="text-muted-foreground">{PROVIDER_KEY_READY_COPY[provider]}</span>
        </div>
        {ready ? null : (
          <p className="text-sm text-muted-foreground">
            To run prompts too, add your Claude plan, or an Anthropic or OpenAI key.
          </p>
        )}
      </div>
      <DialogFooter className="flex-col-reverse gap-2 sm:flex-row sm:items-center sm:justify-between">
        <BackToOptions onClick={onBack} />
        {ready ? (
          <Button size="lg" onClick={onRun}>
            Run my prompt
            <ArrowRight />
          </Button>
        ) : null}
      </DialogFooter>
    </>
  );
}

function PoweredStep({ label }: { label: string }): ReactElement {
  return (
    <div className="grid place-items-center gap-4 py-6 text-center" role="status">
      <PathStrip stage={3} />
      <span className="grid size-14 place-items-center rounded-full bg-foreground text-background motion-safe:animate-in motion-safe:zoom-in-50">
        <Zap className="size-7" aria-hidden />
      </span>
      <div className="grid gap-1">
        <DialogTitle className="text-2xl!">You're powered up</DialogTitle>
        <DialogDescription>{label} is on. Running your prompt…</DialogDescription>
      </div>
    </div>
  );
}
