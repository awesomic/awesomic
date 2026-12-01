import { useEffect, useState } from "react";
import { toast } from "sonner";
import { type ProjectSite, type SitePlatformAccess, updateSitePlatformAccess } from "@/api/sites";
import { RadioGroup, RadioGroupItem } from "@/components/ui";

interface SitePlatformAccessControlProps {
  projectId: string;
  siteId: string;
  platformAccess: SitePlatformAccess;
  canEdit: boolean;
  onUpdated?(site: ProjectSite): void;
}

export function SitePlatformAccessControl({
  projectId,
  siteId,
  platformAccess,
  canEdit,
  onUpdated,
}: SitePlatformAccessControlProps) {
  const [value, setValue] = useState(platformAccess);
  const [saving, setSaving] = useState(false);

  useEffect(() => setValue(platformAccess), [platformAccess]);

  const changeAccess = async (nextValue: string) => {
    if (!canEdit || saving || nextValue === value) return;
    const next = nextValue as SitePlatformAccess;
    const previous = value;
    setValue(next);
    setSaving(true);
    try {
      const updated = await updateSitePlatformAccess(projectId, siteId, next);
      setValue(updated.platformAccess);
      onUpdated?.(updated);
    } catch (error) {
      setValue(previous);
      toast.error(`Couldn't update who can open this site: ${error instanceof Error ? error.message : "unknown"}`);
    } finally {
      setSaving(false);
    }
  };

  return (
    <fieldset className="space-y-3">
      <legend className="text-sm font-medium text-foreground">Who can open</legend>
      <RadioGroup value={value} disabled={!canEdit || saving} onValueChange={(next) => void changeAccess(next)}>
        <label className="flex items-start gap-3 rounded-md border p-3">
          <RadioGroupItem value="project" aria-label="Project members" />
          <span>
            <span className="block text-sm font-medium text-foreground">Project members</span>
            <span className="block text-xs text-muted-foreground">
              People this project is shared with. Others see a private page.
            </span>
          </span>
        </label>
        <label className="flex items-start gap-3 rounded-md border p-3">
          <RadioGroupItem value="public" aria-label="Anyone with the link" />
          <span>
            <span className="block text-sm font-medium text-foreground">Anyone with the link</span>
            <span className="block text-xs text-muted-foreground">
              Anyone with the link can open it. Search engines index it only if you turn that on below.
            </span>
          </span>
        </label>
      </RadioGroup>
      {!canEdit ? <p className="text-xs text-muted-foreground">Only project editors can change this.</p> : null}
    </fieldset>
  );
}
