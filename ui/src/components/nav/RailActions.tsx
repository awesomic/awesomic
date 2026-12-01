import { Download, LifeBuoy } from "lucide-react";
import { useState } from "react";
import { SUPPORT_CHAT_INSTALLED, showSupportMessenger } from "../../lib/support-messenger";
import { useSupportMessengerStore } from "../../stores/support-messenger-store";
import { DownloadAppsDialog } from "../shell/DownloadAppsDialog";
import { shouldShowDownloadApps } from "../shell/download-apps-visibility";
import { NavRailAction } from "./NavRailItem";

/**
 * The rail items that are not sections, each working as it did in the old sidebar footer: Help opens the
 * support messenger beside the page, Download opens the apps dialog.
 */
export function RailActions() {
  const [downloadOpen, setDownloadOpen] = useState(false);
  // Shown only once the support Messenger is booted for this user, so it always opens.
  const supportReady = useSupportMessengerStore((state) => state.ready);
  // Inside the ToDesktop or iOS shells the visitor already has the app (and editions without app downloads never offer it).
  const showDownload = shouldShowDownloadApps();
  return (
    <>
      {SUPPORT_CHAT_INSTALLED && (
        <li className="w-full">
          {/* Always listed where the build has a support messenger. Where the support messenger is not booted (yet, or at all) it is disabled, with the reason. */}
          <NavRailAction
            label="Help"
            icon={LifeBuoy}
            onClick={() => showSupportMessenger()}
            disabled={!supportReady}
            hint={supportReady ? "Help & support" : "Support chat is not available yet"}
          />
        </li>
      )}
      {showDownload && (
        <li className="w-full">
          <NavRailAction
            label="Download apps"
            railLabel="Get app"
            icon={Download}
            onClick={() => setDownloadOpen(true)}
          />
          <DownloadAppsDialog open={downloadOpen} onOpenChange={setDownloadOpen} />
        </li>
      )}
    </>
  );
}
