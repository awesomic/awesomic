import { useMemo } from "react";
import { useSearchParams } from "react-router-dom";
import { LinkFrame } from "@/components/tabs/LinkFrame";
import { Button } from "@/components/ui";
import { openExternalUrl } from "@/lib/desktop-external-links";
import { linkTabPath, linkUrlFromSearch } from "@/lib/external-link-url";
import { useTabsStore } from "@/stores/tabs-store";

export function LinkTabPage() {
  const [params] = useSearchParams();
  const url = useMemo(() => linkUrlFromSearch(params), [params]);
  const tabs = useTabsStore((state) => state.tabs);
  // Fail closed: only URLs the user opened as a tab from inside the app are
  // framed. A foreign deep-link (valid URL, no matching descriptor) never
  // renders attacker content inside trusted chrome.
  const admitted = url && tabs.some((tab) => tab.kind === "link" && tab.path === linkTabPath(url)) ? url : null;
  if (!admitted)
    return (
      <div className="flex h-full min-h-0 flex-col items-center justify-center gap-3 bg-background px-6 text-center">
        <p className="text-sm font-medium">This link can't be opened here</p>
        <p className="max-w-sm text-xs text-muted-foreground">
          External sites open as tabs only when you open them from inside Awesomic.
        </p>
        {url && (
          <Button size="sm" variant="outline" onClick={() => openExternalUrl(url)}>
            Open in browser
          </Button>
        )}
      </div>
    );
  return <LinkFrame url={admitted} />;
}
