import { Cable } from "lucide-react";
import { useState } from "react";
import type { VideoGraphNode } from "../../api/video-studio";
import { Button } from "../ui/button";
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from "../ui/dialog";
import { RadioGroup, RadioGroupItem } from "../ui/radio-group";
import { type KeyboardConnectionOption, videoNodeDisplayName } from "./keyboard-connections";

export function VideoStudioConnectionMenu({
  selectedNode,
  options,
  onConnect,
}: {
  selectedNode: VideoGraphNode | null;
  options: readonly KeyboardConnectionOption[];
  onConnect: (option: KeyboardConnectionOption) => void;
}) {
  const [open, setOpen] = useState(false);
  const [selectedOptionId, setSelectedOptionId] = useState(options[0]?.id ?? "");

  if (!selectedNode) return null;
  const selectedName = videoNodeDisplayName(selectedNode);
  const resolvedOptionId = options.some((option) => option.id === selectedOptionId)
    ? selectedOptionId
    : (options[0]?.id ?? "");
  const selectedOption = options.find((option) => option.id === resolvedOptionId) ?? null;

  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogTrigger asChild>
        <Button type="button" variant="secondary" size="sm" aria-label={`Connect ${selectedName}`}>
          <Cable className="size-3.5" />
          Connect
        </Button>
      </DialogTrigger>
      <DialogContent className="sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>Connect {selectedName}</DialogTitle>
          <DialogDescription>
            Choose a compatible source, destination, and port. Invalid or cyclic links are omitted.
          </DialogDescription>
        </DialogHeader>

        {options.length > 0 ? (
          <RadioGroup
            value={resolvedOptionId}
            onValueChange={setSelectedOptionId}
            aria-label={`Connections for ${selectedName}`}
            className="max-h-72 overflow-y-auto pr-1"
          >
            {options.map((option, index) => {
              const controlId = `keyboard-connection-${index}`;
              return (
                <label
                  key={option.id}
                  htmlFor={controlId}
                  className="flex cursor-pointer items-start gap-3 rounded-md border border-border p-3 text-sm text-foreground transition-colors hover:bg-muted"
                >
                  <RadioGroupItem id={controlId} value={option.id} aria-label={option.label} className="mt-0.5" />
                  <span>{option.label}</span>
                </label>
              );
            })}
          </RadioGroup>
        ) : (
          <p role="status" className="rounded-md border border-dashed border-border p-4 text-sm text-muted-foreground">
            No compatible connections are available for this node.
          </p>
        )}

        <DialogFooter>
          <DialogClose asChild>
            <Button type="button" variant="outline">
              Cancel
            </Button>
          </DialogClose>
          <Button
            type="button"
            disabled={!selectedOption}
            onClick={() => {
              if (!selectedOption) return;
              onConnect(selectedOption);
              setOpen(false);
            }}
          >
            Create connection
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
