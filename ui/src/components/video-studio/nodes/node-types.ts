import type { NodeTypes } from "@xyflow/react";
import { ClipSequenceNode } from "./ClipSequenceNode";
import { ImageGenerationNode } from "./ImageGenerationNode";
import { ImageInputNode } from "./ImageInputNode";
import { TextInputNode } from "./TextInputNode";
import { VideoGenerationNode } from "./VideoGenerationNode";

// Module-scope object identity is load-bearing (AGENTS.md / spec R-11):
// defining `nodeTypes` inside a render closure remounts every node each render.
// `NodeTypes` cast widens per-type `NodeProps<Node<X, "y">>` components to the
// generic surface ReactFlow dispatches at runtime.
export const nodeTypes: NodeTypes = {
  text_input: TextInputNode,
  image_input: ImageInputNode,
  image_generation: ImageGenerationNode,
  video_generation: VideoGenerationNode,
  clip_sequence: ClipSequenceNode,
};
