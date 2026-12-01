/**
 * Framework signals — detect what stack the user attached. Drives renderer
 * framing ("React + Tailwind, single-page app") so the agent has the right
 * mental model before reading the tokens.
 *
 * Sources:
 *   - `package.json` dependency keys (top-level + dev/peer)
 *   - File presence (`tailwind.config.*`, `next.config.*`, `*.module.css`)
 */

import type { FrameworkSignals } from "@/shared/types/code-folder-design-tokens.ts";
import type { ScannedFile } from "./types.ts";

export function extractFrameworkSignals(files: ScannedFile[]): FrameworkSignals {
  const out: FrameworkSignals = {
    react: false,
    react_native: false,
    expo: false,
    next: false,
    vite: false,
    tailwind: false,
    styled_components: false,
    css_modules: false,
  };

  for (const file of files) {
    const lower = file.path.toLowerCase();
    const base = lower.split("/").pop() ?? "";

    // File-presence signals
    if (base.startsWith("tailwind.config.")) out.tailwind = true;
    if (base.startsWith("next.config.")) out.next = true;
    if (base.startsWith("vite.config.")) out.vite = true;
    if (lower.endsWith(".module.css") || lower.endsWith(".module.scss")) out.css_modules = true;

    // package.json dep scan
    if (base === "package.json" && file.body) {
      const body = file.body;
      if (/"react"\s*:/i.test(body)) out.react = true;
      if (/"react-native[\w/-]*"\s*:/i.test(body)) {
        out.react_native = true;
        out.react = true; // react-native always carries react
      }
      if (/"@react-native\/[^"]+"\s*:/i.test(body)) out.react_native = true;
      if (/"expo(?:-[\w-]+)?"\s*:/i.test(body)) out.expo = true;
      if (/"next"\s*:/i.test(body)) out.next = true;
      if (/"vite"\s*:/i.test(body)) out.vite = true;
      if (/"tailwindcss"\s*:/i.test(body)) out.tailwind = true;
      if (/"styled-components"\s*:/i.test(body)) out.styled_components = true;
    }
  }

  return out;
}
