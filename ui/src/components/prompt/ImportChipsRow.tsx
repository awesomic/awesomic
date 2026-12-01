/**
 * ImportChipsRow — chip-only renderer for Feature 08.
 *
 * Renders nothing when the key has no chips, so the surrounding layout
 * doesn't reserve dead space. Reuses the same chip component as the
 * combined PromptBar row so styling stays consistent across composers.
 *
 * Use this when you want the chips and the menu trigger in different
 * locations (e.g. NewChatTypeCards puts chips above the action row and
 * the menu inline next to the send button).
 */

import { memo } from "react";
import { getImportPreviewUrl, useChipsForKey, useImportsStore } from "../../stores/imports-store";
import { ImportChip } from "./ImportChip";

export interface ImportChipsRowProps {
  /** Composer key — real taskId for in-flight tasks, `draft:<id>` otherwise. */
  taskKey: string;
  className?: string;
}

export const ImportChipsRow = memo(function ImportChipsRow({ taskKey, className }: ImportChipsRowProps) {
  const chips = useChipsForKey(taskKey);
  const inFlight = useImportsStore((s) => s.inFlight);
  const removeImport = useImportsStore((s) => s.removeImport);
  const unstageImport = useImportsStore((s) => s.unstageImport);

  if (chips.length === 0) return null;

  return (
    <div className={className ?? "flex flex-wrap items-center gap-1.5"}>
      {chips.map((entry) => {
        if (entry.kind === "real") {
          return (
            <ImportChip
              key={`real:${entry.row.id}`}
              row={entry.row}
              pending={inFlight[entry.row.id] === true}
              previewUrl={getImportPreviewUrl(entry.row.id)}
              onRemove={() => void removeImport(taskKey, entry.row.id)}
            />
          );
        }
        const s = entry.staged;
        const synthetic = {
          id: s.localId,
          taskId: "",
          type: s.input.type,
          label: s.input.label,
          payload: s.input.payload,
          sizeBytes: s.input.sizeBytes ?? 0,
          status: "ready" as const,
          statusMessage: null,
          createdAt: "",
        };
        return (
          <ImportChip
            key={`staged:${s.localId}`}
            row={synthetic}
            previewUrl={getImportPreviewUrl(s.localId)}
            onRemove={() => unstageImport(taskKey, s.localId)}
          />
        );
      })}
    </div>
  );
});
