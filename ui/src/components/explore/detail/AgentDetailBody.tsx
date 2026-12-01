import { Bot, Brain } from "lucide-react";
import type { ReactNode } from "react";
import { useNavigate } from "react-router-dom";
import { toast } from "sonner";
import { Badge, Button } from "@/components/ui";
import { AGENT_MODEL_OPTIONS, MODELS, reasoningControlFor } from "@/lib/agent-models";
import { EXPLORE_PATH } from "@/lib/new-task-path";
import { dispatchNewTaskModelPick } from "@/lib/new-task-prompt-events";
import { ExploreDetailLayout } from "./ExploreDetailLayout";
import { TrustColumn } from "./TrustColumn";

export function AgentDetailBody({ modelId, madeWith }: { modelId: string; madeWith?: ReactNode }) {
  const navigate = useNavigate();
  const model = MODELS.find((candidate) => candidate.id === modelId);
  const option = AGENT_MODEL_OPTIONS.find((candidate) => candidate.id === modelId);
  if (!model) {
    return <p className="py-12 text-center text-sm text-muted-foreground">This agent isn't available.</p>;
  }
  const reasoning = reasoningControlFor(model.id);
  const useModel = () => {
    dispatchNewTaskModelPick({ provider: model.provider, model: model.id });
    toast.success(`${model.name} selected for your message`);
    navigate(EXPLORE_PATH);
  };
  return (
    <ExploreDetailLayout
      title={
        <div className="flex items-center gap-3">
          <span className="flex size-12 items-center justify-center rounded-xl border border-border bg-muted">
            <Bot className="size-6" />
          </span>
          <div>
            <h1 className="font-heading text-2xl font-semibold text-foreground">{model.name}</h1>
            <p className="text-sm text-muted-foreground">{model.group}</p>
          </div>
        </div>
      }
      description={option?.hint.bestFor ?? "A Studio agent for focused, high-quality work."}
      body={
        madeWith ? (
          <section className="space-y-3">
            <h2 className="font-heading text-base font-semibold text-foreground">Made with {model.name}</h2>
            {madeWith}
          </section>
        ) : null
      }
      actions={
        <Button size="lg" className="w-full" onClick={useModel}>
          Use for this message
        </Button>
      }
      trust={
        <TrustColumn
          facts={[
            { label: "Provider", value: model.group },
            {
              label: "Reasoning",
              value: reasoning === "none" ? "Standard" : reasoning === "fixed" ? "Built in" : "Adjustable",
            },
            {
              label: "Good for",
              value: option?.hint.bestFor ?? "General Studio work",
            },
          ]}
          footer={
            <Badge variant="secondary">
              <Brain className="size-3" />
              {model.maxContextTokens.toLocaleString()} context
            </Badge>
          }
        />
      }
    />
  );
}
