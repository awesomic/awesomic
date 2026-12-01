import type { ReactElement } from "react";
import { IMAGE_MODELS } from "@/lib/image-models";
import {
  allowedMediaCatalogIds,
  type MediaModelKind,
  mediaAllowlistAfterToggle,
  retiredAllowedMediaIds,
  type TeamMediaAllowlist,
} from "@/lib/team-media-allowlist";
import { VIDEO_MODELS } from "@/lib/video-models";
// Relative import on purpose, matching GuardedSwitch's own note: other test
// files register `@/` alias mocks and bun module mocks persist across files.
import { GuardedSwitch } from "./GuardedSwitch";

const LAST_MODEL_TOOLTIP = "At least one model has to stay allowed";

/**
 * One media category's switches inside the Model Availability panel.
 *
 * Its own component rather than more branches in the panel because the
 * "last one on" floor MUST be computed per category. The three allowlists are
 * independent columns: if one shared floor counted them together, the last
 * image model could be switched off while a text model kept the count above
 * one. That list would save as empty, the server would store NULL, and NULL
 * reads back as "no restriction" — the control would silently disarm itself
 * for images while looking restricted. Each category owning its own count is
 * what makes that impossible.
 */
export function TeamMediaAllowlistSection({
  kind,
  title,
  allowlist,
  saving,
  onSave,
}: {
  kind: MediaModelKind;
  title: string;
  allowlist: TeamMediaAllowlist;
  saving: boolean;
  onSave(next: string[] | null): void;
}): ReactElement {
  const models = kind === "image" ? IMAGE_MODELS : VIDEO_MODELS;
  const restricted = allowlist !== null;
  const allowedIds = allowedMediaCatalogIds(allowlist, kind);
  const retiredCount = retiredAllowedMediaIds(allowlist, kind).length;
  const atMinimum = restricted && allowedIds.length <= 1;

  function handleToggle(modelId: string, allowed: boolean) {
    const next = mediaAllowlistAfterToggle(allowlist, kind, modelId, allowed);
    onSave(next === null ? null : [...next]);
  }

  return (
    <div>
      <div className="flex items-baseline justify-between gap-4 mb-2">
        <p className="text-xs font-medium text-muted-foreground">{title}</p>
        <p className="text-xs text-muted-foreground" data-testid={`team-${kind}-allowlist-state`}>
          {restricted ? (
            <span className="text-foreground">
              {allowedIds.length} of {models.length} allowed
              {retiredCount > 0 && `, ${retiredCount} retired kept`}
            </span>
          ) : (
            "All allowed"
          )}
        </p>
      </div>
      <div className="flex flex-col gap-2">
        {models.map((model) => {
          const allowed = allowedIds.includes(model.id);
          const lastOneOn = allowed && atMinimum;
          return (
            <div key={model.id} className="flex items-center justify-between gap-4">
              <div className="min-w-0">
                <p className="text-sm text-foreground truncate">{model.name}</p>
              </div>
              <GuardedSwitch
                ariaLabel={`Allow ${model.name}`}
                checked={allowed}
                guarded={lastOneOn}
                tooltip={LAST_MODEL_TOOLTIP}
                disabled={saving}
                onCheckedChange={(next: boolean) => handleToggle(model.id, next)}
              />
            </div>
          );
        })}
      </div>
    </div>
  );
}
