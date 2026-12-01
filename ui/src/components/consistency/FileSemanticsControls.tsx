/**
 * FileSemanticsControls — three-axis editor for a single project file's
 * `(asset_class, authority, reuse_policy)` row in `project_file_semantics`.
 *
 * Two modes:
 *  - `fileId` present → component owns the PUT to
 *    `/api/project-files/:fileId/semantics` via `usePutSemantics`. Emits
 *    `onChange` only after the server confirms. Used in project-file detail
 *    rows, where each control change is its own committed override.
 *  - `fileId` absent → pure controlled mode: parent debounces / batches and
 *    commits in a separate flow (e.g. FolderHeuristicPreview which holds the
 *    classification before upload commit, then writes it once after the
 *    file row exists).
 */

import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "../ui";
import { assetClassLabel, authorityLabel, reusePolicyLabel } from "./labels";
import {
  ASSET_AUTHORITIES,
  ASSET_CLASSES,
  type AssetAuthority,
  type AssetClass,
  REUSE_POLICIES,
  type ReusePolicy,
} from "./types";
import { usePutSemantics } from "./use-consistency-mutations";

interface LocalOption<T extends string> {
  value: T;
  label: string;
}

interface Props {
  assetClass: AssetClass;
  authority: AssetAuthority;
  reusePolicy: ReusePolicy;
  /** When provided, control changes PUT to the backend; onChange fires after the server returns. */
  fileId?: string;
  onChange: (patch: Partial<{ assetClass: AssetClass; authority: AssetAuthority; reusePolicy: ReusePolicy }>) => void;
  disabled?: boolean;
}

const ASSET_CLASS_OPTIONS: LocalOption<AssetClass>[] = ASSET_CLASSES.map((value) => ({
  value,
  label: assetClassLabel(value),
}));

const AUTHORITY_OPTIONS: LocalOption<AssetAuthority>[] = ASSET_AUTHORITIES.map((value) => ({
  value,
  label: authorityLabel(value),
}));

const REUSE_POLICY_OPTIONS: LocalOption<ReusePolicy>[] = REUSE_POLICIES.map((value) => ({
  value,
  label: reusePolicyLabel(value),
}));

export function FileSemanticsControls({ assetClass, authority, reusePolicy, fileId, onChange, disabled }: Props) {
  const { state, putSemantics } = usePutSemantics();
  const pending = fileId !== undefined && state.pendingId === fileId;
  const error = fileId !== undefined && state.error?.id === fileId ? state.error : null;

  const apply = async (
    patch: Partial<{ assetClass: AssetClass; authority: AssetAuthority; reusePolicy: ReusePolicy }>,
  ) => {
    if (!fileId) {
      onChange(patch);
      return;
    }
    const next = {
      assetClass: patch.assetClass ?? assetClass,
      authority: patch.authority ?? authority,
      reusePolicy: patch.reusePolicy ?? reusePolicy,
    };
    const semantics = await putSemantics(fileId, next);
    if (semantics) onChange(patch);
  };

  return (
    <div className="flex flex-col gap-1.5">
      <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
        <Field label="Class">
          <Select
            value={assetClass}
            onValueChange={(value) => apply({ assetClass: value as AssetClass })}
            disabled={disabled || pending}
          >
            <SelectTrigger size="sm" className="w-full" aria-label="Asset class">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {ASSET_CLASS_OPTIONS.map((opt) => (
                <SelectItem key={opt.value} value={opt.value}>
                  {opt.label}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </Field>
        <Field label="Authority">
          <Select
            value={authority}
            onValueChange={(value) => apply({ authority: value as AssetAuthority })}
            disabled={disabled || pending}
          >
            <SelectTrigger size="sm" className="w-full" aria-label="Asset authority">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {AUTHORITY_OPTIONS.map((opt) => (
                <SelectItem key={opt.value} value={opt.value}>
                  {opt.label}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </Field>
        <Field label="Reuse policy">
          <Select
            value={reusePolicy}
            onValueChange={(value) => apply({ reusePolicy: value as ReusePolicy })}
            disabled={disabled || pending}
          >
            <SelectTrigger size="sm" className="w-full" aria-label="Reuse policy">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {REUSE_POLICY_OPTIONS.map((opt) => (
                <SelectItem key={opt.value} value={opt.value}>
                  {opt.label}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </Field>
      </div>
      {error && <p className="text-xs text-destructive">{error.message}</p>}
    </div>
  );
}

function Field({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <label className="flex flex-col gap-1">
      <span className="text-xs font-medium uppercase tracking-wide text-muted-foreground">{label}</span>
      {children}
    </label>
  );
}
