/**
 * JavaScript module resolution for the preview: the module graph and the import
 * maps that resolve its bare specifiers.
 *
 * Split from `agent-preview-assets.ts`, which owns HTML, CSS, and media, so that
 * module resolution — the part that has to mirror a browser's own rules — reads
 * as one piece.
 */

import {
  AgentPreviewAssetUnavailableError,
  type AssetInlineConfig,
  escapeScriptRawText,
  fetchPreviewAssetText,
  isOptionalAssetUnavailable,
  isRequiredPrivateReference,
  resolvePreviewAssetUrl,
  SAFE_EMBED_URL,
  sanitizePreviewRequestUrl,
  sanitizeUrlValue,
} from "./agent-preview-resource-policy";
import { collectJavaScriptModuleSpecifiers } from "./agent-preview-source-parsers";
import { blobToDataUrl } from "./blob-to-data-url";

export interface ParsedPreviewImportMap {
  script: HTMLScriptElement;
  map: Record<string, unknown>;
}

/**
 * Parse every import map before any module is fetched. Resolving a bare
 * specifier needs the map, and discovering which bare specifiers a trailing
 * slash prefix actually covers needs the module graph, so the two passes cannot
 * share one traversal.
 */
export function parseAgentPreviewImportMaps(scripts: HTMLScriptElement[]): ParsedPreviewImportMap[] {
  const parsedMaps: ParsedPreviewImportMap[] = [];
  for (const script of scripts) {
    if (script.getAttribute("type")?.trim().toLowerCase() !== "importmap") continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(script.textContent ?? "{}");
    } catch {
      throw new AgentPreviewAssetUnavailableError("malformed_or_unsafe");
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed))
      throw new AgentPreviewAssetUnavailableError("malformed_or_unsafe");
    parsedMaps.push({ script, map: parsed as Record<string, unknown> });
  }
  return parsedMaps;
}

export async function inlineAgentPreviewImportMaps(
  parsedMaps: ParsedPreviewImportMap[],
  previewUrl: string,
  cfg: AssetInlineConfig,
  bareSpecifiers: ReadonlySet<string>,
): Promise<void> {
  for (const { script, map } of parsedMaps) {
    for (const field of ["imports", "scopes"] as const) {
      const section = map[field];
      if (section === undefined) continue;
      if (!section || typeof section !== "object" || Array.isArray(section))
        throw new AgentPreviewAssetUnavailableError("malformed_or_unsafe");
      if (field === "imports")
        await rewriteImportMapEntries(section as Record<string, unknown>, previewUrl, cfg, bareSpecifiers, false);
      else {
        for (const [scopePrefix, value] of Object.entries(section as Record<string, unknown>)) {
          const safeScope = sanitizeUrlValue(scopePrefix, SAFE_EMBED_URL, previewUrl, false);
          if (isRequiredPrivateReference(scopePrefix, previewUrl) || safeScope === SAFE_EMBED_URL) {
            // A scope the preview cannot express is dropped, so the browser
            // resolves those specifiers with the rest of the map — what it
            // already does for a scope the page never declared.
            delete (section as Record<string, unknown>)[scopePrefix];
            cfg.budget.recordDegradation("script_unavailable");
            continue;
          }
          if (!value || typeof value !== "object" || Array.isArray(value))
            throw new AgentPreviewAssetUnavailableError("malformed_or_unsafe");
          await rewriteImportMapEntries(value as Record<string, unknown>, previewUrl, cfg, bareSpecifiers, true);
        }
      }
    }
    script.textContent = escapeScriptRawText(JSON.stringify(map));
  }
}

async function rewriteImportMapEntries(
  entries: Record<string, unknown>,
  baseUrl: string,
  cfg: AssetInlineConfig,
  bareSpecifiers: ReadonlySet<string>,
  scoped: boolean,
): Promise<void> {
  const prefixKeys: string[] = [];
  for (const [key, value] of Object.entries(entries)) {
    // A key ending in "/" maps a specifier PREFIX, not a module. Settled below,
    // once every exact key in this table is known.
    if (key.endsWith("/")) {
      prefixKeys.push(key);
      continue;
    }
    if (!isBareModuleSpecifier(key) && isRequiredPrivateReference(key, baseUrl)) {
      dropImportMapEntry(entries, key, cfg);
      continue;
    }
    if (typeof value !== "string") throw new AgentPreviewAssetUnavailableError("malformed_or_unsafe");
    const privateUrl = resolvePreviewAssetUrl(value, baseUrl, cfg);
    if (privateUrl) entries[key] = await moduleDataUrl(privateUrl, cfg, new Set());
    else if (isRequiredPrivateReference(value, baseUrl)) dropImportMapEntry(entries, key, cfg);
    else entries[key] = sanitizeUrlValue(value, SAFE_EMBED_URL, baseUrl, false);
  }
  await settleImportMapPrefixes(entries, prefixKeys, baseUrl, cfg, bareSpecifiers, scoped);
}

/** The rule that wins for a specifier: the longest prefix key that covers it. */
function longestCoveringPrefix(specifier: string, prefixKeys: readonly string[]): string | null {
  let winner: string | null = null;
  for (const key of prefixKeys)
    if (specifier !== key && specifier.startsWith(key) && (winner === null || key.length > winner.length)) winner = key;
  return winner;
}

/**
 * `"three/addons/": "./assets/addons/"` maps a specifier prefix onto a path
 * prefix, so `three/addons/loaders/GLTFLoader.js` resolves to
 * `./assets/addons/loaders/GLTFLoader.js`. The value is a directory, and
 * fetching it as if it were a module asked the file route for a directory: 401
 * for a share visitor, 404 for the owner, and either took the whole document
 * down over a page that loads correctly everywhere else.
 *
 * Only a prefix pointing into the workspace needs replacing, because only those
 * modules become data: URLs and a data: URL can never be a resolution base. Any
 * other prefix keeps its mapping: nothing under it is inlined, so the browser
 * goes on resolving through it as it always did, including from an importer
 * this walk never sees, such as a CDN module importing its own siblings.
 *
 * Which prefix covers a specifier is decided once, over every prefix in the
 * table, before anything is replaced. A longer prefix wins over a shorter one
 * whether or not it survives, so a CDN `pkg/deep/` still beats a workspace
 * `pkg/`: writing an exact entry from the shorter rule would silently outrank
 * the longer one the browser was supposed to follow.
 */
async function settleImportMapPrefixes(
  entries: Record<string, unknown>,
  prefixKeys: readonly string[],
  baseUrl: string,
  cfg: AssetInlineConfig,
  bareSpecifiers: ReadonlySet<string>,
  scoped: boolean,
): Promise<void> {
  const workspacePrefixes = new Set<string>();
  for (const key of prefixKeys) {
    const value = entries[key];
    if (typeof value !== "string") throw new AgentPreviewAssetUnavailableError("malformed_or_unsafe");
    if (resolvePreviewAssetUrl(value, baseUrl, cfg)) {
      // A URL-like prefix key is never a bare specifier, so no import resolves
      // through it here; it drops the way an inexpressible entry already does.
      if (isBareModuleSpecifier(key)) workspacePrefixes.add(key);
      else {
        delete entries[key];
        cfg.budget.recordDegradation("script_unavailable");
      }
      continue;
    }
    if (isRequiredPrivateReference(value, baseUrl)) dropImportMapEntry(entries, key, cfg);
    else entries[key] = sanitizeUrlValue(value, SAFE_EMBED_URL, baseUrl, false);
  }
  if (workspacePrefixes.size === 0) return;

  // A scope applies to importers whose own URL sits under it. Every module this
  // walk can see is a workspace module, and inlining turns each one into a data:
  // URL, which sits under no scope — and a scope keyed inside the workspace is
  // already dropped before this runs. So no specifier this document imports can
  // resolve through a scoped workspace prefix, and expanding one against the
  // document-wide specifier set would eagerly fetch a file nothing asked for,
  // failing the whole page when it is missing.
  if (scoped) {
    for (const key of workspacePrefixes) {
      delete entries[key];
      cfg.budget.recordDegradation("script_unavailable");
    }
    return;
  }

  for (const specifier of bareSpecifiers) {
    if (specifier in entries) continue;
    const winner = longestCoveringPrefix(specifier, prefixKeys);
    if (winner === null || !workspacePrefixes.has(winner)) continue;
    const target = `${entries[winner] as string}${specifier.slice(winner.length)}`;
    const privateUrl = resolvePreviewAssetUrl(target, baseUrl, cfg);
    if (privateUrl) {
      entries[specifier] = await moduleDataUrl(privateUrl, cfg, new Set());
      continue;
    }
    if (isRequiredPrivateReference(target, baseUrl)) {
      cfg.budget.recordDegradation("script_unavailable");
      continue;
    }
    entries[specifier] = sanitizeUrlValue(target, SAFE_EMBED_URL, baseUrl, false);
  }
  for (const key of workspacePrefixes) delete entries[key];
}

function collectImportMapTables(parsedMaps: ParsedPreviewImportMap[]): Array<Record<string, string>> {
  const tables: Array<Record<string, string>> = [];
  for (const { map } of parsedMaps) {
    const imports = map.imports;
    if (!imports || typeof imports !== "object" || Array.isArray(imports)) continue;
    const table: Record<string, string> = {};
    for (const [key, value] of Object.entries(imports as Record<string, unknown>))
      if (typeof value === "string") table[key] = value;
    tables.push(table);
  }
  return tables;
}

function resolveBareSpecifierTarget(specifier: string, tables: Array<Record<string, string>>): string | null {
  for (const table of tables) {
    const exact = table[specifier];
    if (exact !== undefined) return exact;
    let longest: string | null = null;
    for (const key of Object.keys(table))
      if (key.endsWith("/") && specifier.startsWith(key) && (longest === null || key.length > longest.length))
        longest = key;
    if (longest !== null) return `${table[longest]}${specifier.slice(longest.length)}`;
  }
  return null;
}

/**
 * Every bare specifier the document's module graph imports, found by walking it
 * from the `<script type="module">` roots through relative imports and through
 * the targets the import maps name — a module reached through a prefix can
 * import more specifiers through that same prefix.
 *
 * Discovery only, and only when some prefix points into the workspace: nothing
 * else can be expanded, so a document whose prefixes are all external is not
 * walked at all. Each level of the graph is read in one batch, because this runs
 * inside the preview's shared deadline and reading independent modules one after
 * another would spend it on waiting. Fetches are shared through `cfg.resources`,
 * so the walk adds no bytes the inlining pass would not fetch anyway, and a
 * resource that fails in transport here is left to that pass, which owns
 * degrade-or-fail.
 */
export async function collectUsedBareModuleSpecifiers(
  scripts: HTMLScriptElement[],
  previewUrl: string,
  cfg: AssetInlineConfig,
  parsedMaps: ParsedPreviewImportMap[],
): Promise<ReadonlySet<string>> {
  const tables = collectImportMapTables(parsedMaps);
  const expandable = tables.some((table) =>
    Object.entries(table).some(([key, value]) => key.endsWith("/") && resolvePreviewAssetUrl(value, previewUrl, cfg)),
  );
  if (!expandable) return new Set();

  const bare = new Set<string>();
  const visited = new Set<string>();
  const read = async (reference: string, base: string): Promise<{ source: string; baseUrl: string } | null> => {
    const url = resolvePreviewAssetUrl(reference, base, cfg);
    // Claimed before the first await so a module reachable twice in one level is
    // still read once.
    if (!url || visited.has(url)) return null;
    visited.add(url);
    const source = await readModuleSourceForDiscovery(url, cfg);
    return source === null ? null : { source, baseUrl: url };
  };
  const settled = (items: Array<{ source: string; baseUrl: string } | null>) =>
    items.filter((item): item is { source: string; baseUrl: string } => item !== null);

  const roots: Array<Promise<{ source: string; baseUrl: string } | null>> = [];
  for (const script of scripts) {
    if (script.getAttribute("type")?.trim().toLowerCase() !== "module") continue;
    const source = script.getAttribute("src");
    if (source) roots.push(read(source, previewUrl));
    else roots.push(Promise.resolve({ source: script.textContent ?? "", baseUrl: previewUrl }));
  }

  let level = settled(await Promise.all(roots));
  while (level.length > 0) {
    const next: Array<Promise<{ source: string; baseUrl: string } | null>> = [];
    for (const { source, baseUrl } of level) {
      for (const { value } of collectJavaScriptModuleSpecifiers(source)) {
        if (!isBareModuleSpecifier(value)) {
          next.push(read(value, baseUrl));
          continue;
        }
        bare.add(value);
        const target = resolveBareSpecifierTarget(value, tables);
        // An import-map value resolves against the document, not the importer.
        if (target !== null) next.push(read(target, previewUrl));
      }
    }
    level = settled(await Promise.all(next));
  }
  return bare;
}

async function readModuleSourceForDiscovery(url: string, cfg: AssetInlineConfig): Promise<string | null> {
  try {
    return await fetchPreviewAssetText(url, cfg, "asset");
  } catch (error) {
    if (isOptionalAssetUnavailable(error)) return null;
    throw error;
  }
}

/**
 * An import-map entry the preview cannot deliver leaves the map rather than
 * pointing at a private URL. The specifiers it covered then fail to resolve at
 * runtime, which is how a browser treats an undeclared specifier.
 */
function dropImportMapEntry(entries: Record<string, unknown>, key: string, cfg: AssetInlineConfig): void {
  delete entries[key];
  cfg.budget.recordDegradation("script_unavailable");
}

export async function inlineModuleDependencies(
  source: string,
  baseUrl: string,
  cfg: AssetInlineConfig,
  ancestry: ReadonlySet<string> = new Set(),
): Promise<string> {
  const specifiers = collectJavaScriptModuleSpecifiers(source);
  const replacements = await Promise.all(
    specifiers.map(async (specifier) => {
      if (isBareModuleSpecifier(specifier.value)) return specifier.value;
      const privateUrl = resolvePreviewAssetUrl(specifier.value, baseUrl, cfg);
      if (privateUrl) return await moduleDataUrl(privateUrl, cfg, ancestry);
      if (isRequiredPrivateReference(specifier.value, baseUrl)) return degradedModuleSpecifier(cfg);
      const safe = sanitizeUrlValue(specifier.value, SAFE_EMBED_URL, baseUrl, false);
      if (safe === SAFE_EMBED_URL) return degradedModuleSpecifier(cfg);
      return safe;
    }),
  );
  let rewritten = source;
  for (let index = specifiers.length - 1; index >= 0; index -= 1) {
    const specifier = specifiers[index];
    if (!specifier) continue;
    rewritten = `${rewritten.slice(0, specifier.start)}${replacements[index]}${rewritten.slice(specifier.end)}`;
  }
  return rewritten;
}

/**
 * One import the preview cannot inline. `about:blank` is not a module, so the
 * import fails at runtime the way a missing file does — and, unlike the original
 * specifier, it carries no private URL into the iframe.
 */
function degradedModuleSpecifier(cfg: AssetInlineConfig): string {
  cfg.budget.recordDegradation("script_unavailable");
  return SAFE_EMBED_URL;
}

function isBareModuleSpecifier(value: string): boolean {
  return !value.startsWith(".") && !value.startsWith("/") && !/^[a-z][a-z\d+.-]*:/i.test(value);
}

async function moduleDataUrl(url: string, cfg: AssetInlineConfig, ancestry: ReadonlySet<string>): Promise<string> {
  const normalized = sanitizePreviewRequestUrl(url, url);
  // A module cycle is legal JavaScript that a data-URL graph cannot express, so
  // the cycle edge degrades rather than taking the document down with it.
  if (ancestry.has(normalized)) return degradedModuleSpecifier(cfg);
  const nextAncestry = new Set(ancestry);
  nextAncestry.add(normalized);
  const source = await fetchPreviewAssetText(normalized, cfg, "data-url");
  const rewritten = await inlineModuleDependencies(source, normalized, cfg, nextAncestry);
  return blobToDataUrl(new Blob([rewritten], { type: "text/javascript;charset=utf-8" }));
}
