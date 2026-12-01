import { useEffect } from "react";
import { appUpdateSafetyRegistry } from "../lib/app-update";

export function useAppUpdateAutoReloadScope(active = true): void {
  useEffect(() => {
    if (!active) return;
    return appUpdateSafetyRegistry.registerSafeScope();
  }, [active]);
}

export function useAppUpdateBlocker(blocked: boolean): void {
  useEffect(() => {
    if (!blocked) return;
    return appUpdateSafetyRegistry.registerBlocker();
  }, [blocked]);
}
