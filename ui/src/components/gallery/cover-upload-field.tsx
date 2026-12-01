import { ImagePlus, Trash2, Video } from "lucide-react";
import { type DragEvent, useId, useRef, useState } from "react";
import { Button, Field, FieldDescription, FieldError, FieldLabel } from "@/components/ui";
import { cn } from "@/components/ui/cn";

interface CoverUploadFieldProps {
  label: string;
  description: string;
  accept: string;
  kind: "image" | "video";
  file: File | null;
  previewUrl: string | null;
  error: string | null;
  onSelect: (file: File | null) => void;
  optional?: boolean;
  id?: string;
  currentUrl?: string | null;
}

export function CoverUploadField({
  label,
  description,
  accept,
  kind,
  file,
  previewUrl,
  error,
  onSelect,
  optional = false,
  id,
  currentUrl = null,
}: CoverUploadFieldProps) {
  const generatedId = useId();
  const inputId = id ?? generatedId;
  const errorId = `${inputId}-error`;
  const inputRef = useRef<HTMLInputElement>(null);
  const [dragging, setDragging] = useState(false);
  const Icon = kind === "image" ? ImagePlus : Video;

  function handleDrop(event: DragEvent<HTMLButtonElement>) {
    event.preventDefault();
    setDragging(false);
    onSelect(event.dataTransfer.files?.[0] ?? null);
  }

  return (
    <Field className="flex-1">
      <FieldLabel htmlFor={inputId}>
        {label}
        {optional ? <span className="ml-1 font-normal text-muted-foreground">(optional)</span> : null}
      </FieldLabel>
      <input
        ref={inputRef}
        id={inputId}
        type="file"
        accept={accept}
        hidden
        aria-invalid={Boolean(error)}
        aria-describedby={error ? errorId : undefined}
        onChange={(event) => onSelect(event.target.files?.[0] ?? null)}
      />

      {file && previewUrl ? (
        <MediaPreview
          kind={kind}
          url={previewUrl}
          alt={`${label} preview`}
          caption={file.name}
          onReplace={() => inputRef.current?.click()}
          onRemove={() => {
            onSelect(null);
            if (inputRef.current) inputRef.current.value = "";
          }}
          removeLabel={currentUrl ? `Keep the current ${label.toLowerCase()}` : `Remove ${label.toLowerCase()}`}
        />
      ) : currentUrl ? (
        <MediaPreview
          kind={kind}
          url={currentUrl}
          alt={`Current ${label.toLowerCase()}`}
          caption="Current"
          onReplace={() => inputRef.current?.click()}
        />
      ) : (
        <Button
          type="button"
          variant="outline"
          onClick={() => inputRef.current?.click()}
          onDragOver={(event) => {
            event.preventDefault();
            setDragging(true);
          }}
          onDragLeave={() => setDragging(false)}
          onDrop={handleDrop}
          className={cn(
            "h-auto w-full flex-1 flex-col gap-2 rounded-lg border-dashed bg-muted/40 px-4 py-5 font-normal whitespace-normal",
            "hover:border-foreground/30 hover:bg-muted",
            dragging && "border-foreground/40 bg-muted",
            error && "border-destructive/50",
          )}
        >
          <Icon className="size-4 text-muted-foreground" />
          <span className="text-xs text-muted-foreground">
            Drop a {kind === "image" ? "picture" : "video"} here, or click to choose
          </span>
        </Button>
      )}

      <FieldDescription>{description}</FieldDescription>
      {error ? <FieldError id={errorId}>{error}</FieldError> : null}
    </Field>
  );
}

function MediaPreview({
  kind,
  url,
  alt,
  caption,
  onReplace,
  onRemove,
  removeLabel,
}: {
  kind: "image" | "video";
  url: string;
  alt: string;
  caption: string;
  onReplace: () => void;
  onRemove?: () => void;
  removeLabel?: string;
}) {
  return (
    <div className="overflow-hidden rounded-lg border border-border bg-muted">
      {kind === "image" ? (
        <img src={url} alt={alt} className="aspect-video w-full object-cover" />
      ) : (
        <video
          src={`${url}#t=0.5`}
          controls
          muted
          playsInline
          className="aspect-video w-full bg-background object-cover"
        />
      )}
      <div className="flex items-center gap-2 border-t border-border bg-background px-3 py-2">
        <span className="min-w-0 flex-1 truncate text-xs text-muted-foreground">{caption}</span>
        <Button type="button" variant="outline" size="sm" onClick={onReplace}>
          Replace
        </Button>
        {onRemove ? (
          <Button type="button" variant="ghost" size="sm" aria-label={removeLabel} onClick={onRemove}>
            <Trash2 className="size-3.5" />
          </Button>
        ) : null}
      </div>
    </div>
  );
}
