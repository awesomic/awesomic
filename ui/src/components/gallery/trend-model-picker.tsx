import { Plus, X } from "lucide-react";
import { useState } from "react";
import {
  Badge,
  Button,
  Command,
  CommandEmpty,
  CommandGroup,
  CommandInput,
  CommandItem,
  CommandList,
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@/components/ui";
import { resolveTrendModel, TREND_MODEL_OPTIONS, type TrendModel, type TrendModelKind } from "@/lib/trend-models";

/** Matches the server's cap (worker-engine gallery-catalog/models.ts MAX_TREND_MODELS). */
export const MAX_TREND_MODELS = 16;

const GROUPS: ReadonlyArray<{ kind: TrendModelKind; heading: string }> = [
  { kind: "agent", heading: "Agents" },
  { kind: "chat", heading: "Chat models" },
  { kind: "image", heading: "Image models" },
  { kind: "video", heading: "Video models" },
];

/** Add `id` when absent (up to the cap), remove it when present. */
export function toggleTrendModel(models: readonly string[], id: string): string[] {
  if (models.includes(id)) return models.filter((model) => model !== id);
  return models.length >= MAX_TREND_MODELS ? [...models] : [...models, id];
}

function ModelLabel({ model }: { model: TrendModel }) {
  return (
    <>
      {model.Logo ? <model.Logo className="size-3.5" /> : null}
      <span className="truncate">{model.label}</span>
    </>
  );
}

interface TrendModelPickerProps {
  id: string;
  value: readonly string[];
  onChange: (models: string[]) => void;
  disabled?: boolean;
}

/**
 * The models and agents a trend was made with: removable chips plus a
 * searchable list of the global catalog (agents, chat, image and video models).
 */
export function TrendModelPicker({ id, value, onChange, disabled = false }: TrendModelPickerProps) {
  const [open, setOpen] = useState(false);
  const full = value.length >= MAX_TREND_MODELS;

  return (
    <div className="flex flex-wrap items-center gap-1.5" data-trend-model-picker>
      {value.map((modelId) => {
        const model = resolveTrendModel(modelId);
        return (
          <Badge key={modelId} variant="secondary" className="gap-1 pr-0.5" data-trend-model-chip={modelId}>
            <ModelLabel model={model} />
            <Button
              type="button"
              variant="ghost"
              size="icon-xs"
              aria-label={`Remove ${model.label}`}
              disabled={disabled}
              onClick={() => onChange(value.filter((entry) => entry !== modelId))}
            >
              <X />
            </Button>
          </Badge>
        );
      })}
      <Popover open={open} onOpenChange={setOpen}>
        <PopoverTrigger asChild>
          <Button id={id} type="button" variant="outline" size="sm" disabled={disabled || full}>
            <Plus />
            {value.length > 0 ? "Add another" : "Add models"}
          </Button>
        </PopoverTrigger>
        <PopoverContent className="w-72 p-0" align="start">
          <Command>
            <CommandInput placeholder="Search models and agents" />
            <CommandList>
              <CommandEmpty>No model found.</CommandEmpty>
              {GROUPS.map(({ kind, heading }) => (
                <CommandGroup key={kind} heading={heading}>
                  {TREND_MODEL_OPTIONS.filter((model) => model.kind === kind).map((model) => {
                    const selected = value.includes(model.id);
                    return (
                      <CommandItem
                        key={model.id}
                        value={`${model.label} ${model.id}`}
                        data-checked={selected}
                        disabled={!selected && full}
                        onSelect={() => onChange(toggleTrendModel(value, model.id))}
                      >
                        <ModelLabel model={model} />
                      </CommandItem>
                    );
                  })}
                </CommandGroup>
              ))}
            </CommandList>
          </Command>
        </PopoverContent>
      </Popover>
    </div>
  );
}
