import { useEffect, useId, useState } from "react";
import { toast } from "sonner";
import { type ProjectSite, type SitePlatformAccess, updateSiteSearchIndexing } from "@/api/sites";
import { Switch } from "@/components/ui";
import { instanceUiDefaults } from "@/lib/instance-ui-defaults";

const SITE_LINK_NAME = instanceUiDefaults.sitesBaseDomain
  ? `${instanceUiDefaults.sitesBaseDomain} link`
  : "free site link";

interface SiteSearchIndexingControlProps {
  projectId: string;
  siteId: string;
  searchIndexing: boolean;
  platformAccess: SitePlatformAccess;
  canEdit: boolean;
  onUpdated?(site: ProjectSite): void;
}

export function SiteSearchIndexingControl({
  projectId,
  siteId,
  searchIndexing,
  platformAccess,
  canEdit,
  onUpdated,
}: SiteSearchIndexingControlProps) {
  const id = useId();
  const [value, setValue] = useState(searchIndexing);
  const [saving, setSaving] = useState(false);
  const membersOnly = platformAccess !== "public";

  useEffect(() => setValue(searchIndexing), [searchIndexing]);

  const changeIndexing = async (next: boolean) => {
    if (!canEdit || saving || membersOnly || next === value) return;
    const previous = value;
    setValue(next);
    setSaving(true);
    try {
      const updated = await updateSiteSearchIndexing(projectId, siteId, next);
      setValue(updated.searchIndexing);
      onUpdated?.(updated);
    } catch (error) {
      setValue(previous);
      toast.error(`Couldn't update search indexing: ${error instanceof Error ? error.message : "unknown"}`);
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="flex items-start justify-between gap-3 rounded-md border p-3">
      <label htmlFor={id} className="min-w-0">
        <span className="block text-sm font-medium text-foreground">Show in search engines</span>
        <span className="block text-xs text-muted-foreground">
          {membersOnly
            ? `The ${SITE_LINK_NAME} stays out of search results while it's members-only. Custom domains are always public and indexable.`
            : `Lets Google and others index the ${SITE_LINK_NAME}. Custom domains are always indexable.`}
        </span>
      </label>
      <Switch
        id={id}
        checked={!membersOnly && value}
        disabled={!canEdit || saving || membersOnly}
        onCheckedChange={(next) => void changeIndexing(next)}
      />
    </div>
  );
}
