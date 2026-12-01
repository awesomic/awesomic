import { useEffect } from "react";

export function useBlockBrowserZoom(): void {
  useEffect(() => {
    function blockWheelZoom(event: WheelEvent) {
      if (event.ctrlKey || event.metaKey) event.preventDefault();
    }
    document.addEventListener("wheel", blockWheelZoom, { passive: false });
    return () => {
      document.removeEventListener("wheel", blockWheelZoom);
    };
  }, []);
}
