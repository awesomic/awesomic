import { useEffect, useState } from "react";
import { useIsMobile } from "@/components/ui/use-mobile";

/**
 * Shared viewport breakpoint hook. `isMobile` defers to the one phone
 * predicate so the rail shell and product pages keep agreeing on what
 * "mobile" means — divergent answers are what render the mobile sheet and
 * the desktop rail at the same time. `isTablet` stays a pure width band,
 * because that is what it has always described.
 */
export function useBreakpoint() {
  const isMobile = useIsMobile();
  const [width, setWidth] = useState(typeof window !== "undefined" ? window.innerWidth : 1440);

  useEffect(() => {
    function handleResize() {
      setWidth(window.innerWidth);
    }
    window.addEventListener("resize", handleResize);
    return () => window.removeEventListener("resize", handleResize);
  }, []);

  return { isMobile, isTablet: !isMobile && width >= 768 && width < 1024 };
}
