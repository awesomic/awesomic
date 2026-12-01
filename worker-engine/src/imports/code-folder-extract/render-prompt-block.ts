/**
 * Render `CodeFolderDesignTokens` → markdown block for the prompt.
 *
 * Header text is the load-bearing change vs the legacy inliner: opens
 * with "design language extracted", names the brief as the SPEC and the
 * reference as the STYLE GUIDE, places the anti-clone wording at peak
 * recency. Inlined source bytes are gone — the catalog is a passive
 * list of files; the agent calls `mcp-import.read_import_file` to
 * inspect any of them on demand.
 */

import type { CodeFolderDesignTokens } from "@/shared/types/code-folder-design-tokens.ts";

const HEADER = [
  "=".repeat(80),
  "USER-ATTACHED REFERENCE — design language extracted from the user's code folder",
  "",
  "The brief above is THE SPEC for what to build. The reference below is THE STYLE",
  "GUIDE for how it should look. Use these tokens for visual decisions only — do",
  "NOT copy the source app's structure, components, or behavior. If the brief says",
  '"landing page" and the reference is a mobile app, you build a landing page in',
  "the reference's visual language.",
  "=".repeat(80),
].join("\n");

const FOOTER = "=".repeat(80);

export function renderPromptBlock(tokens: CodeFolderDesignTokens): string {
  const lines: string[] = [HEADER];

  lines.push(
    `\nImport: ${tokens.source.label} (code folder, ${tokens.source.file_count} file${tokens.source.file_count === 1 ? "" : "s"}, ${tokens.source.files_scanned} scanned)`,
  );

  // Warnings BEFORE the tokens — the platform-mismatch warning lands at
  // peak position, framing how the agent reads everything below.
  if (tokens.warnings.length > 0) {
    lines.push("");
    for (const w of tokens.warnings) {
      lines.push(`⚠ ${w}`);
    }
  }

  lines.push(renderColorsSection(tokens.colors));
  lines.push(renderTypographySection(tokens.typography));
  lines.push(renderSpacingSection(tokens.spacing_px));
  lines.push(renderVocabularySection(tokens.vocabulary));
  lines.push(renderVoiceSection(tokens.voice_samples));
  lines.push(renderSourceSignalSection(tokens));
  lines.push(renderCatalogSection(tokens.catalog, tokens.source.import_id));

  lines.push(FOOTER);
  return lines.join("\n");
}

function renderColorsSection(colors: CodeFolderDesignTokens["colors"]): string {
  if (colors.length === 0) {
    return `\n## Colors\n(no color tokens extracted — folder may rely on CSS variables or styled-components themes; call \`mcp-import.read_import_file\` to inspect raw CSS)`;
  }
  const lines = [`\n## Colors (top ${colors.length}, ranked by usage)`];
  for (const c of colors) {
    lines.push(`- ${c.hex} — used ${c.usage_count}×`);
  }
  return lines.join("\n");
}

function renderTypographySection(typo: CodeFolderDesignTokens["typography"]): string {
  if (typo.families.length === 0 && typo.scale_px.length === 0 && typo.weights.length === 0) {
    return `\n## Typography\n(no typography tokens extracted)`;
  }
  const lines = [`\n## Typography`];
  if (typo.families.length > 0) {
    const fams = typo.families.map((f) => f.family).join(", ");
    lines.push(`- Families: ${fams}`);
  }
  if (typo.scale_px.length > 0) {
    lines.push(`- Scale (px): ${typo.scale_px.join(", ")}`);
  }
  if (typo.weights.length > 0) {
    lines.push(`- Weights: ${typo.weights.join(", ")}`);
  }
  return lines.join("\n");
}

function renderSpacingSection(spacing: number[]): string {
  if (spacing.length === 0) return `\n## Spacing scale (px)\n(no spacing values extracted)`;
  return `\n## Spacing scale (px)\n${spacing.join(", ")}`;
}

function renderVocabularySection(vocab: CodeFolderDesignTokens["vocabulary"]): string {
  if (vocab.length === 0) return "";
  const lines = [`\n## Domain vocabulary (preserve these labels in your output if relevant)`];
  for (const v of vocab) {
    lines.push(`- ${v.key}: ${v.values.join(", ")}`);
  }
  return lines.join("\n");
}

function renderVoiceSection(voice: string[]): string {
  if (voice.length === 0) return "";
  const lines = [`\n## Voice samples (tone match — match register, do not copy verbatim)`];
  for (const s of voice) {
    lines.push(`- "${s}"`);
  }
  return lines.join("\n");
}

function renderSourceSignalSection(tokens: CodeFolderDesignTokens): string {
  const stack = describeStack(tokens.framework_signals);
  const layout = describeLayout(tokens.layout_hints);
  const lines = [`\n## Source signal`];
  lines.push(`- Stack: ${stack}`);
  lines.push(`- Layout: ${layout}`);
  return lines.join("\n");
}

function describeStack(fs: CodeFolderDesignTokens["framework_signals"]): string {
  const parts: string[] = [];
  if (fs.react_native) parts.push("React Native");
  else if (fs.next) parts.push("Next.js");
  else if (fs.react) parts.push("React");
  if (fs.expo) parts.push("Expo");
  if (fs.vite) parts.push("Vite");
  if (fs.tailwind) parts.push("Tailwind");
  if (fs.styled_components) parts.push("styled-components");
  if (fs.css_modules) parts.push("CSS Modules");
  return parts.length > 0 ? parts.join(" + ") : "unknown";
}

function describeLayout(lh: CodeFolderDesignTokens["layout_hints"]): string {
  const parts: string[] = [];
  if (lh.max_widths_px.length > 0) {
    const narrowest = lh.max_widths_px[0];
    parts.push(`max-width ${narrowest}px`);
  }
  if (lh.has_responsive_classes) parts.push("responsive (sm/md/lg classes)");
  if (lh.breakpoints_px.length > 0) parts.push(`breakpoints ${lh.breakpoints_px.join("/")}`);
  if (lh.has_phone_frame_class) parts.push("phone-frame container");
  if (parts.length === 0) return "no explicit layout signals";
  if (lh.is_mobile_bound) parts.push("mobile-bound — extract tokens only");
  return parts.join(", ");
}

function renderCatalogSection(catalog: CodeFolderDesignTokens["catalog"], importId: string): string {
  if (catalog.length === 0) return "";
  const PREVIEW = 20;
  const lines = [
    `\n## Files in folder (use \`mcp-import.read_import_file({ import_id: "${importId}", path: "<path>" })\` to inspect any)`,
  ];
  const slice = catalog.slice(0, PREVIEW);
  for (const f of slice) {
    lines.push(`- ${f.path} (${formatBytes(f.size_bytes)}, ${f.category})`);
  }
  if (catalog.length > PREVIEW) {
    lines.push(`- … and ${catalog.length - PREVIEW} more`);
  }
  return lines.join("\n");
}

function formatBytes(n: number): string {
  if (n < 1024) return `${n}B`;
  if (n < 1024 * 1024) return `${Math.round(n / 1024)}KB`;
  return `${(n / (1024 * 1024)).toFixed(1)}MB`;
}
