import { isPresentationSlidePath, presentationBundleRootFromSlidePath } from "./preview-navigation";

type SlideOrderSidecar = {
  version: 1;
  order: string[];
};

export const SLIDE_ORDER_SIDECAR_PATH = ".somic/slide-order.json";
export type SlideReorderResult = "saved" | "reverted" | "ignored";

function isSlideOrderSidecar(value: unknown): value is SlideOrderSidecar {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const candidate = value as Record<string, unknown>;
  return (
    candidate.version === 1 &&
    Array.isArray(candidate.order) &&
    candidate.order.every((path) => typeof path === "string")
  );
}

/** Parse UI-owned order state without touching the agent-authored artifact manifest. */
export function parseSlideOrderSidecar(source: string, available: readonly string[], bundleRoot = ""): string[] {
  const parsed: unknown = JSON.parse(source);
  if (!isSlideOrderSidecar(parsed))
    throw new Error("Slide order sidecar must contain version 1 and a string order array");

  const unique = new Set<string>();
  for (const path of parsed.order) {
    if (!isPresentationSlidePath(path)) throw new Error(`Not a presentation slide path: ${path}`);
    if (presentationBundleRootFromSlidePath(path) !== bundleRoot) {
      throw new Error(`Slide path is outside bundle ${bundleRoot || "<root>"}: ${path}`);
    }
    if (unique.has(path)) throw new Error(`Duplicate slide path: ${path}`);
    unique.add(path);
  }
  return reconcileSlideOrder(parsed.order, available);
}

export function serializeSlideOrderSidecar(order: readonly string[], bundleRoot = ""): string {
  const unique = new Set<string>();
  for (const path of order) {
    if (!isPresentationSlidePath(path)) throw new Error(`Not a presentation slide path: ${path}`);
    if (presentationBundleRootFromSlidePath(path) !== bundleRoot) {
      throw new Error(`Slide path is outside bundle ${bundleRoot || "<root>"}: ${path}`);
    }
    if (unique.has(path)) throw new Error(`Duplicate slide path: ${path}`);
    unique.add(path);
  }
  return `${JSON.stringify({ version: 1, order }, null, 2)}\n`;
}

export function slideOrderSidecarPath(bundleRoot: string): string {
  return bundleRoot ? `${bundleRoot}/${SLIDE_ORDER_SIDECAR_PATH}` : SLIDE_ORDER_SIDECAR_PATH;
}

/** Keep the user's surviving order while discovery adds or removes slides. */
export function reconcileSlideOrder(current: readonly string[], available: readonly string[]): string[] {
  const availableSet = new Set(available);
  const reconciled = current.filter((path) => availableSet.has(path));
  const seen = new Set(reconciled);
  for (const path of available) {
    if (!seen.has(path)) {
      reconciled.push(path);
      seen.add(path);
    }
  }
  return reconciled;
}
