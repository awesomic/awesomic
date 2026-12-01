import { useEffect } from "react";
import { isNativeShell, nativeExternalLinkPolicy } from "../../lib/runtime-platform";

/** Native shells leave HTTPS foreign links to L2 while blocking unsafe anchor schemes. */
export function NativeExternalLinkPolicy() {
  useEffect(() => {
    if (!isNativeShell()) return;
    const onClick = (event: MouseEvent) => {
      const anchor = event.target instanceof Element ? event.target.closest("a[href]") : null;
      if (anchor && nativeExternalLinkPolicy(anchor.getAttribute("href")) === "blocked") event.preventDefault();
    };
    document.addEventListener("click", onClick);
    return () => document.removeEventListener("click", onClick);
  }, []);
  return null;
}
