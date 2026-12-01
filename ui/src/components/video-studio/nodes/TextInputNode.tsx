import { type Node, type NodeProps, Position } from "@xyflow/react";
import { memo } from "react";
import { TextInputIcon } from "../../icons";
import { Textarea } from "../../ui/textarea";
import { NodeCard } from "./NodeCard";

export interface TextInputNodeData {
  title?: string;
  prompt: string;
  outputConnected: boolean;
  onPromptChange?: (next: string) => void;
  // Index signature required by @xyflow/react's `Node<TData>` constraint.
  [key: string]: unknown;
}

type TextInputNodeKind = Node<TextInputNodeData, "text_input">;

function TextInputNodeImpl({ data, selected }: NodeProps<TextInputNodeKind>) {
  return (
    <NodeCard
      Icon={TextInputIcon}
      title={data.title || "Text input"}
      selected={selected}
      sources={[{ id: "out", position: Position.Right, connected: data.outputConnected, label: "Text output" }]}
    >
      <Textarea
        rows={3}
        value={data.prompt}
        onChange={(e) => data.onPromptChange?.(e.target.value)}
        placeholder="Describe what you want…"
        className="nodrag resize-none"
      />
    </NodeCard>
  );
}

export const TextInputNode = memo(TextInputNodeImpl);
