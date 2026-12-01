import { useEffect } from "react";
import { useSidebar } from "@/components/ui";

/**
 * While the phone sheet or tablet drawer is open, fetches the lazy chunks of the destinations it lists most
 * (Chats and a chat), so a tap lands on a page that is already loaded.
 */
export function SidebarRoutePreloader() {
  const { openMobile } = useSidebar();
  useEffect(() => {
    if (!openMobile) return;
    void import("@/pages/MessagesPage").catch(() => {});
    void import("@/pages/ChatPage").catch(() => {});
  }, [openMobile]);
  return null;
}
