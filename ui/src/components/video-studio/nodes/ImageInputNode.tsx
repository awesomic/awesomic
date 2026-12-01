import { type Node, type NodeProps, Position } from "@xyflow/react";
import { memo, useRef } from "react";
import { videoAssetUrl } from "../../../api/video-studio";
import { ImageInputIcon, UploadIcon } from "../../icons";
import { Button } from "../../ui/button";
import { NodeCard } from "./NodeCard";

export interface ImageInputNodeData {
  projectId: string;
  title?: string;
  assetId: string | null;
  assetLabel?: string | null;
  outputConnected: boolean;
  uploading?: boolean;
  error?: string | null;
  onUpload?: (file: File) => void;
  onRetryUpload?: () => void;
  [key: string]: unknown;
}

type ImageInputNodeKind = Node<ImageInputNodeData, "image_input">;

function ImageInputNodeImpl({ data: d, selected }: NodeProps<ImageInputNodeKind>) {
  const fileRef = useRef<HTMLInputElement>(null);

  const openFilePicker = () => {
    d.onRetryUpload?.();
    fileRef.current?.click();
  };

  return (
    <NodeCard
      Icon={ImageInputIcon}
      title={d.title || "Image input"}
      selected={selected}
      running={d.uploading}
      error={d.error}
      onRetry={d.error ? openFilePicker : undefined}
      sources={[{ id: "out", position: Position.Right, connected: d.outputConnected, label: "Image output" }]}
    >
      {d.assetId ? (
        <figure className="overflow-hidden rounded-md border border-border bg-surface">
          <img
            src={videoAssetUrl(d.projectId, d.assetId)}
            alt={d.assetLabel ?? "Uploaded reference"}
            className="block aspect-video w-full object-cover"
          />
          {d.assetLabel && (
            <figcaption className="truncate border-t border-border bg-white px-2 py-1 text-[11px] text-text-secondary">
              {d.assetLabel}
            </figcaption>
          )}
        </figure>
      ) : (
        <div className="flex aspect-video w-full items-center justify-center rounded-md border border-dashed border-border bg-surface text-[11px] text-text-muted">
          {d.uploading ? "Uploading…" : "No image yet"}
        </div>
      )}

      <div className="nodrag">
        <Button
          variant="secondary"
          size="sm"
          className="w-full"
          onClick={openFilePicker}
          disabled={d.uploading}
          title={d.uploading ? "Upload in progress…" : undefined}
        >
          <UploadIcon className="size-3.5" />
          {d.uploading ? "Uploading…" : d.assetId ? "Replace" : "Upload"}
        </Button>
      </div>

      <input
        ref={fileRef}
        type="file"
        accept="image/png,image/jpeg,image/webp"
        className="hidden"
        onChange={(e) => {
          const file = e.target.files?.[0];
          if (file) d.onUpload?.(file);
          e.target.value = "";
        }}
      />
    </NodeCard>
  );
}

export const ImageInputNode = memo(ImageInputNodeImpl);
